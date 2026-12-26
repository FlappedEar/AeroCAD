# SPDX-License-Identifier: GPL-3.0-or-later
"""Open projects. Each has one worker, one lock and one revision counter."""

import asyncio
import contextlib
import hashlib
import json
import logging
import re
import secrets
import shutil
import sqlite3
import time
import unicodedata
from collections.abc import Awaitable, Callable
from contextlib import asynccontextmanager
from pathlib import Path

from .actions import (
    FIT_REPORT,
    CheckExport,
    Import,
    ImportFile,
    Remove,
    _Action,
    _Task,
    follow_up,
    to_command,
    to_task,
)
from .config import Settings
from .errors import ApiError, not_found
from .features import FEATURES
from .store import Store, copy_revision, file_digest
from .worker import PROTOCOL, Worker, WorkerFailed, WorkerLost

log = logging.getLogger("aerocad.sessions")

# Triangles of a scan sent for each level of detail; 0 is everything.
LEVELS = {0: 0, 1: 1_500_000, 2: 400_000}
IDLE_SECONDS = 1800
# What the browser may see of a mesh check.
CHECKS = (
    "triangles",
    "boundaryEdges",
    "holes",
    "largestBoundaryEdges",
    "loopedBoundaryEdges",
    "nonManifoldEdges",
    "inconsistentEdges",
    "duplicateTriangles",
    "degenerateTriangles",
    "components",
    "closed",
)


DIMENSION = ("id", "show", "value", "unit", "pointA", "pointB", "error")
PLACEMENT = ("translate", "axis", "angle", "scale")
FEATURE = ("id", "type", "name", "suppressed", "status")


def _public_part(part: dict) -> dict:
    """Without server paths: only the name of the file a part came from."""
    return {
        "id": part["id"],
        "name": part["name"],
        "kind": part["kind"],
        "visible": part["visible"],
        "color": part["color"],
        "vertices": part["vertices"],
        "triangles": part["triangles"],
        "exact": part["hasBrep"],
        "bounds": part["bounds"],
        "geometry": part["geometry"],
        "selection": part["selection"],
        "fit": part["fit"],
        "unlikelySize": part["unlikelySize"],
        # Features name a body by this number.
        "body": part["featureId"] if part["kind"] == "body" else None,
        "sketch": part["featureId"] if part["kind"] == "sketch" else None,
        "file": Path(part["source"]).name if part["source"].startswith("/") else "",
    }


def _identity(state: dict, modelled: bool = True) -> list:
    """What must survive a save. Bodies of the timeline are rebuilt on opening, so their
    triangles may differ; imported geometry must be bit for bit the same, with what is selected on it.
    `modelled`: with the parts that the timeline makes."""
    timeline = state["timeline"]
    return [
        [p["id"], p["name"], p["kind"], p["visible"], p["color"]]
        + ([p["triangles"], p["geometry"], p["selection"]] if p["kind"] == "imported" else [])
        for p in state["parts"]
        if modelled or p["kind"] == "imported"
    ] + [
        [[d["show"], d["a"], d.get("b")] for d in state["dimensions"]],
        [[f[k] for k in FEATURE[:4]] for f in timeline["features"]],
        [[p[k] for k in ("name", "expression", "comment")] for p in timeline["parameters"]],
        timeline["savedMarker"],
        state["variants"]["active"],
        state["variants"]["items"],
    ]


def file_stem(name: str, limit: int = 220) -> str:
    """A name that Windows, macOS and Linux all accept for a file, of at most `limit` bytes."""
    stem = re.sub(r'[\x00-\x1f\x7f/\\:*?"<>|]+', "-", name).strip(" .")
    return stem.encode()[:limit].decode(errors="ignore").rstrip(" .") or "part"


def export_name(state: dict, part: dict, format: str) -> str:
    """The name of an exported file. It names the part, and the variant when there are more. When another
    part or variant would get the same one, or a disk that ignores case or a limit of length would lose
    the difference, it starts with their numbers."""

    def folded(name: str) -> str:
        return unicodedata.normalize("NFC", file_stem(name)).casefold()

    variants = state["variants"]
    active = next(v for v in variants["items"] if v["id"] == variants["active"])
    many = len(variants["items"]) > 1
    same_part = any(
        p["id"] != part["id"] and p["kind"] in ("imported", "body") and folded(p["name"]) == folded(part["name"])
        for p in state["parts"]
    )
    same_variant = many and any(
        v["id"] != active["id"] and folded(v["name"]) == folded(active["name"]) for v in variants["items"]
    )
    name = f"{part['name']} - {active['name']}" if many else part["name"]
    too_long = len(file_stem(name, 10_000).encode()) > 220
    # The part can be named independently in each variant. "Lip - Road" in Track and
    # "Lip" in Road - Track have the same joined name. Reserve the numbered form too.
    # The space before the variant belongs to the separator: "- Track" can take part in one as well.
    ambiguous = many and " - " in " " + file_stem(active["name"])
    numbered = re.match(r"(?:v[0-9]+ )?p[0-9]+ - ", folded(name))
    if same_part or same_variant or too_long or ambiguous or numbered:
        # Shortening the part to 120 bytes can erase a difference still present at 220 bytes.
        numbers = (f"v{active['id']} " if many else "") + f"p{part['id']}"
        name = file_stem(part["name"], 120)
        if many:
            name += " - " + file_stem(active["name"], 60)
        name = f"{numbers} - {name}"
    return f"{file_stem(name)}.{format}"


class Session:
    def __init__(self, project: str):
        self.project = project
        self.lock = asyncio.Lock()
        self.worker: Worker | None = None
        self.state: dict = {}
        self.number = ""  # tells a browser that the project was opened again
        self.revision = 0
        self.clean = 0
        self.saved: dict = {"savedRevision": None, "savedAt": None}
        self.saving = False
        self.save_error = ""
        self.lost_changes = False
        self.recoveries: list[Path] = []  # unsaved changes of earlier sessions, oldest first
        self.restored: Path | None = None  # the one this session went on with, until it is safe elsewhere
        self.uncopied: float | None = None  # since when there are changes without a copy
        self.changed_at: dict[int, tuple[str, int]] = {}  # part -> geometry and its first revision
        self.export_checks: dict[str, tuple] = {}
        self.checks: dict[str, dict] = {}  # geometry -> what the mesh check found
        self.task: dict | None = None  # the one that is running, or how the last one ended
        self.finished: int | None = None  # the revision that the last one made
        self.following: asyncio.Task | None = None  # while one is running
        self.last_used = time.monotonic()
        self.listeners: set[asyncio.Queue] = set()
        self.watch: asyncio.Task | None = None  # referenced, or it could be collected

    @property
    def dirty(self) -> bool:
        return self.revision != self.clean

    def take_state(self, state: dict) -> None:
        self.export_checks.clear()
        self.state = state
        self.changed_at = {
            p["id"]: known
            if (known := self.changed_at.get(p["id"])) and known[0] == p["geometry"]
            else (p["geometry"], self.revision)
            for p in state["parts"]
        }

    @property
    def recovery(self) -> dict | None:
        if not self.recoveries:
            return None
        newest = self.recoveries[-1]
        return {"revision": copy_revision(newest), "copiedAt": newest.stat().st_mtime}

    def notify(self) -> None:
        event = {"type": "project", **self.status()}
        for queue in self.listeners:
            queue.put_nowait(event)

    def notify_lost(self) -> None:
        for queue in self.listeners:
            queue.put_nowait({"type": "session_lost"})

    def status(self) -> dict:
        return {
            "session": self.number,
            "revision": self.revision,
            "dirty": self.dirty,
            "saving": self.saving,
            "saveError": self.save_error,
            "lostChanges": self.lost_changes,
            "recovery": self.recovery,
            "task": self.task,
            **self.saved,
        }


class Sessions:
    def __init__(self, settings: Settings, store: Store):
        self.settings = settings
        self.store = store
        self.open: dict[str, Session] = {}
        # Sessions with a process, from before it starts until it has ended: at most max_workers.
        self._running: set[Session] = set()
        self._watches: set[asyncio.Task] = set()  # one for each worker, until it has ended
        roots = "|".join(re.escape(str(p)) for p in (settings.data, settings.jobs) if p)
        self._paths = re.compile(rf"(?:{roots})/(?:[^/\s]+/)*")
        self.scratch = settings.data / "scratch"
        shutil.rmtree(self.scratch, ignore_errors=True)
        self.scratch.mkdir()
        self._probe: tuple[float, dict] | None = None

    async def _start_worker(self, name: str, runs: Path | None = None) -> Worker:
        s = self.settings
        return await Worker.start(s.worker, self.scratch / name, s.worker_memory, s.command_timeout, runs)

    async def close(self) -> None:
        async def copy(s: Session) -> None:
            async with s.lock:
                if s.following:  # not in the middle of a request, because this holds the lock
                    s.following.cancel()
                await self._copy(s)

        copies = asyncio.gather(*(copy(s) for s in self.open.values()))
        with contextlib.suppress(TimeoutError):
            await asyncio.wait_for(copies, 15)  # the container is killed soon after
        await asyncio.gather(*(s.worker.stop() for s in self.open.values() if s.worker), *self._watches)
        self.open.clear()

    async def evict_idle(self) -> None:
        while True:
            await asyncio.sleep(60)
            for s in list(self.open.values()):
                if self._evictable(s) and time.monotonic() - s.last_used > IDLE_SECONDS:
                    await self._evict(s)

    async def autosave(self) -> None:
        """Copies unsaved changes, so that a crash costs a minute of work."""
        if not self.settings.autosave:
            return
        while True:
            await asyncio.sleep(min(5, self.settings.autosave))
            for s in list(self.open.values()):
                due = s.uncopied and time.monotonic() - s.uncopied >= self.settings.autosave
                if due and not s.lock.locked():
                    # Stopping the server cancels this loop. A request that is cut off ends the worker,
                    # and with it the changes, so the copy goes on; close() waits for its lock.
                    await asyncio.shield(asyncio.ensure_future(self._copy_when_free(s)))

    async def _copy_when_free(self, s: Session) -> None:
        async with s.lock:
            await self._copy(s)

    async def _copy(self, s: Session) -> None:
        """Never fails: the copy before stays until there is a newer one. Holds s.lock."""
        if not (s.uncopied and s.dirty and s.worker and s.worker.alive):
            return
        path = self.store.copy_path(s.project, s.revision)
        try:
            self.store.require_space(0, self.settings.min_free)
            await s.worker.execute("project.save", {"path": str(path), "copy": True})
        except (WorkerLost, WorkerFailed, ApiError, OSError) as e:
            log.error("Unsaved changes of project %s cannot be copied: %s", s.project, e)
            s.uncopied = time.monotonic()  # tried again after another interval
            return
        self.store.drop_copies(s.project, path)
        self._forget_restored(s)
        s.uncopied = None

    def _forget_restored(self, s: Session) -> None:
        if s.restored:
            self.store.discard(s.restored)
        s.restored = None

    async def recover(self, project: str, action: str, copy: int, expected: int) -> dict:
        async with self.locked(project) as s:
            worker = await self.ready(s)
            path = next((p for p in s.recoveries if copy_revision(p) == copy), None)
            if path is None:
                raise not_found("Copy")
            if action == "discard":
                self.store.discard(path)
            else:
                self.require_current(s, expected)
                if s.dirty:
                    raise ApiError(
                        409, "unsaved_changes", "Save or undo your changes first: the copy would replace them"
                    )
                try:
                    await worker.execute("project.open", {"path": str(path), "recover": True})
                    state = await worker.request("state")
                except WorkerFailed as e:
                    message = self.public(f"The copy cannot be opened and was kept: {e}")
                    raise ApiError(422, "command_failed", message) from e
                except WorkerLost as e:
                    raise self.lost(s, e) from e
                s.revision += 1
                self.store.set_revision(project, s.revision)
                s.lost_changes = False
                s.take_state(state)
                s.restored = path
                s.uncopied = time.monotonic()
            s.recoveries.remove(path)
            s.notify()
            return self.view(s)

    def _evictable(self, s: Session) -> bool:
        """Never a session with unsaved changes, in use, or shown in a browser."""
        return not (s.dirty or s.lock.locked() or s.listeners or s.following)

    async def _evict(self, s: Session) -> None:
        self.open.pop(s.project, None)
        if s.worker:
            await s.worker.stop()
        self._running.discard(s)

    def public(self, message: str) -> str:
        """The engine's message with file names instead of server paths."""
        return self._paths.sub("", message)

    def _session(self, project: str) -> Session:
        self.store.project(project)  # 404 for unknown projects
        session = self.open.get(project)
        if session is None:
            session = self.open[project] = Session(project)
        session.last_used = time.monotonic()
        return session

    @asynccontextmanager
    async def locked(self, project: str):
        """The project's session, held for one operation."""
        while True:
            s = self._session(project)
            async with s.lock:
                if self.open.get(project) is s:  # else put away while this one waited
                    yield s
                    return

    async def _reserve(self, s: Session) -> None:
        """A place for the process of `s`, taken before anything is awaited: projects opened at
        the same time must not all see the last free place."""
        if len(self._running) < self.settings.max_workers:
            self._running.add(s)
            return
        idle = [o for o in self._running if self._evictable(o)]
        if not idle:
            raise ApiError(503, "too_many_projects", "Too many projects are open. Save and close one first")
        oldest = min(idle, key=lambda o: o.last_used)
        self._running.remove(oldest)
        self._running.add(s)
        await self._evict(oldest)

    async def ready(self, s: Session) -> Worker:
        """The session's live worker; opens the saved revision when there is none. Holds s.lock."""
        if s.worker and s.worker.alive:
            return s.worker
        if s.watch:  # the previous process keeps its place until it has ended
            await asyncio.wait([s.watch])
        try:
            await self._reserve(s)
            return await self._open(s)
        except BaseException:
            self._running.discard(s)
            raise

    async def _open(self, s: Session) -> Worker:
        row = self.store.project(s.project)
        saved = self.store.revision(s.project, row["saved"]) if row["saved"] is not None else None
        try:
            runs = self.settings.jobs and self.settings.jobs / s.project
            worker = await self._start_worker(s.project, runs)
            try:
                if saved:
                    path = self.store.revision_path(s.project, saved["file"])
                    await worker.execute("project.open", {"path": str(path)})
                state = await worker.request("state")
                # A copy is unsaved work, also when the catalogue missed the change in it.
                last = max(row["revision"], s.revision, self.store.last_copy(s.project))
                lost = last != row["clean"]
                # Before the catalogue forgets the loss: cut off in between, the next start offers them too.
                recoveries = self.store.recoveries(s.project, row["saved"], lost)
                revision = self.store.start_after_loss(s.project, last) if lost else last
            except BaseException:
                worker.kill()
                await worker.stop()
                raise
        except (WorkerFailed, WorkerLost) as e:
            raise ApiError(500, "open_failed", self.public(f"The project cannot be opened: {e}")) from e
        s.saved = {"savedRevision": row["saved"], "savedAt": saved["saved_at"] if saved else None}
        s.lost_changes = lost
        s.recoveries = recoveries
        s.restored = s.uncopied = None
        s.revision = s.clean = revision
        s.worker = worker
        s.number = secrets.token_hex(8)
        s.save_error = ""
        s.changed_at = {}
        s.take_state(state)
        s.watch = asyncio.create_task(self._watch(s, worker))
        self._watches.add(s.watch)
        s.watch.add_done_callback(self._watches.discard)
        return worker

    async def _watch(self, s: Session, worker: Worker) -> None:
        await worker.ended()
        self._running.discard(s)
        if s.worker is worker and self.open.get(s.project) is s:
            log.warning("Worker of project %s ended", s.project)
            s.notify_lost()
        await worker.stop()  # closes its pipes

    def lost(self, s: Session, e: WorkerLost) -> ApiError:
        if s.worker:
            log.warning("Worker of project %s ended during a request", s.project)
            s.worker.kill()  # nobody refers to it any more, and `ready` and `close` wait for its end
            s.worker = None
            s.notify_lost()  # the tabs that did not ask; `_watch` keeps quiet without a worker
        return ApiError(503, "session_lost", f"{e}. Changes since the last save are lost")

    # --- operations ----------------------------------------------------------------------

    def view(self, s: Session) -> dict:
        row = self.store.project(s.project)
        history = s.state["history"]
        return {
            "id": s.project,
            "name": row["name"],
            **s.status(),
            "units": "mm",
            "upAxis": "Z",
            "bounds": s.state["bounds"],
            "parts": [_public_part(p) for p in s.state["parts"]],
            "dimensions": [
                {k: self.public(d[k]) if k == "error" else d[k] for k in DIMENSION if k in d}
                | {"parts": sorted({p["part"] for p in (d["a"], d.get("b")) if p and "part" in p})}
                for d in s.state["dimensions"]
            ],
            "timeline": self._public_timeline(s.state["timeline"]),
            "variants": s.state["variants"]
            | {"items": [{k: v[k] for k in ("id", "name")} for v in s.state["variants"]["items"]]},
            "isolated": s.state["isolation"] and s.state["isolation"]["id"],
            "history": history,
            "viewers": len(s.listeners),
        }

    def _public_timeline(self, timeline: dict) -> dict:
        return {
            "marker": timeline["marker"],
            "editing": timeline["editing"],
            "features": [
                {k: f[k] for k in FEATURE}
                | {
                    "error": self.public(f["error"]),
                    "warnings": [self.public(w) for w in f["warnings"]],
                    "params": f["params"] if f["type"] in FEATURES else None,
                    "over": f.get("over"),
                }
                for f in timeline["features"]
            ],
            "parameters": timeline["parameters"],
        }

    async def create(self, name: str) -> dict:
        project = self.store.create_project(name)
        try:
            return await self.get(project)
        except ApiError:  # such as too many open projects: it would stay in the list, empty
            self.open.pop(project, None)
            self.store.drop_project(project)
            raise

    async def get(self, project: str) -> dict:
        async with self.locked(project) as s:
            await self.ready(s)
            return self.view(s)

    async def run(self, project: str, action: _Action, expected: int, request: str) -> dict:
        payload = hashlib.sha256(
            json.dumps([expected, action.model_dump()], sort_keys=True).encode()
        ).hexdigest()
        async with self.locked(project) as s:
            worker = await self.ready(s)
            if (answer := self.store.answered(project, request, payload)) is not None:
                if "error" in answer:
                    raise ApiError(answer["status"], **answer["error"])
                return answer
            self.require_current(s, expected)
            command, params = to_command(action, project, self.store, s.state)
            if isinstance(action, Remove) and command == "part.remove" and not action.confirmed:
                await self._require_unused(s, worker, action.part)
            data, failure = await self._change(
                s, worker, "execute", name=command, params=params, then=follow_up(action)
            )
            result = {k: data[k] for k in action.reports if k in data}
            if isinstance(action, Import):
                result["warnings"] = [self.public(w) for w in data.get("warnings", [])]
            # A command can change the document and still fail. A lost response must replay that error.
            if failure:
                answer = {"status": failure.status, **failure.body}
            else:
                answer = {"revision": s.revision, "result": result, "project": self.view(s)}
            try:
                self.store.record_answer(project, request, payload, s.revision, answer)
            except sqlite3.Error as e:
                # The change is applied; a repeat fails the revision check, so it cannot run twice.
                log.error("Cannot record the answer for revision %s of %s: %s", s.revision, project, e)
            s.notify()
            if failure:
                raise failure
            return answer

    async def _require_unused(self, s: Session, worker: Worker, part: int) -> None:
        """Refuses to remove a part that steps need, also those of a variant that is not shown."""
        try:
            used = await worker.execute("part.uses", {"id": part})
        except WorkerFailed as e:
            raise ApiError(422, "command_failed", self.public(str(e))) from e
        except WorkerLost as e:
            raise self.lost(s, e) from e
        if used["variants"]:
            names = ", ".join(v["name"] for v in used["variants"])
            raise ApiError(
                409,
                "part_in_use",
                f"Steps of the timeline need “{used['name']}” (variants: {names}). Confirm to remove it",
                revision=s.revision,
                uses=used["variants"],
            )

    async def _change(self, s: Session, worker: Worker, op: str, **fields) -> tuple[dict, ApiError | None]:
        """Sends a request that changes the document and takes the new state. Raises when nothing was
        changed; returns the failure of one that did change something. Holds s.lock."""
        before = s.state
        try:
            try:
                data, failed = await worker.request(op, **fields), None
            except WorkerFailed as e:
                data, failed = {}, e
            try:
                state = await worker.request("state")
            except WorkerFailed as e:
                # The document may have changed, and without its state nobody can go on with it.
                worker.kill()
                raise WorkerLost(f"The state of the project cannot be read: {self.public(str(e))}") from e
        except WorkerLost as e:
            raise self.lost(s, e) from e
        message = self.public(str(failed))
        # state["project"] is left out: a refused import marks the document as modified.
        if failed and all(
            state[k] == before[k]
            for k in ("parts", "history", "bounds", "dimensions", "timeline", "variants")
        ):
            raise ApiError(422, "command_failed", message)
        # A command can fail after changing the document (the timeline could not follow a
        # source change). That is a new revision too, or other tabs would miss it.
        s.revision += 1
        s.lost_changes = False
        s.uncopied = s.uncopied or time.monotonic()
        s.take_state(state)
        try:
            # Here and not with the answer, because a finished fit answers no request. After a restart
            # the catalogue tells whether there were unsaved changes to recover.
            self.store.set_revision(s.project, s.revision)
        except sqlite3.Error as e:
            log.error("Cannot record revision %s of %s: %s", s.revision, s.project, e)
        return data, ApiError(422, "command_failed", message, revision=s.revision) if failed else None

    async def begin(self, project: str, task: _Task, expected: int, request: str) -> dict:
        """Starts a task. The project stays usable; it changes when the task is done."""
        async with self.locked(project) as s:
            worker = await self.ready(s)
            if s.task and s.task["id"] == request:  # the answer to the first request was lost
                return s.task
            if s.following:
                raise ApiError(409, "task_running", "Another task is running. Wait for it, or cancel it")
            self.require_current(s, expected)
            if isinstance(task, CheckExport):
                self._exported(s, task.part)
            command, params, about = to_task(task, project, self.store)
            try:
                started = await worker.request("begin", name=command, params=params)
            except WorkerFailed as e:
                raise ApiError(422, "command_failed", self.public(str(e))) from e
            except WorkerLost as e:
                raise self.lost(s, e) from e
            s.task = {
                "id": request,
                "kind": task.kind,
                "state": "running",
                **about,
                **started,
                "done": 0,
                "total": 0,
                "text": "",
                "message": "",
                "result": None,
            }
            s.following = asyncio.create_task(self._follow(s, worker, task, expected))
            s.notify()
            return s.task

    async def cancel(self, project: str) -> dict | None:
        async with self.locked(project) as s:
            if s.following and s.task["state"] == "running":
                s.task = {**s.task, "state": "stopping"}
                # A process that has ended took the task with it, which _follow is about to notice.
                if s.worker and s.worker.alive:
                    try:
                        await s.worker.request("cancel")
                    except WorkerLost as e:
                        raise self.lost(s, e) from e
                s.notify()
            return s.task

    async def _follow(self, s: Session, worker: Worker, task: _Task, expected: int) -> None:
        """Reports the progress of a task and applies its result, also when no browser is open any
        more. The worker refuses a surface that no longer belongs to the scan."""
        end = {"state": "failed", "message": "The operation failed"}
        try:
            wait = 0.05
            outdated = False
            while True:
                await asyncio.sleep(wait)
                wait = min(0.5, wait * 1.5)
                async with s.lock:
                    now = await worker.request("poll")
                    now["text"] = self.public(now["text"])
                    if isinstance(task, CheckExport) and s.revision != expected and not outdated:
                        # Nobody can use the report: it is about a project that has changed.
                        outdated = True
                        await worker.request("cancel")
                    if not now.pop("running"):
                        if outdated:
                            raise WorkerFailed("The project was changed during the check. Check again")
                        if isinstance(task, CheckExport):
                            report = await worker.request("finish")
                            end = {"state": "finished", "result": self._approval(s, task, report)}
                            return
                        data, failure = await self._change(s, worker, "finish", then=follow_up(task))
                        if failure:
                            raise failure
                        s.finished = s.revision
                        fit = {k: v for k, v in data.get("fit", {}).items() if k in FIT_REPORT}
                        warnings = [self.public(w) for w in data.get("warnings", [])]
                        result = {"id": data["id"], "name": data["name"], "warnings": warnings, **fit}
                        end = {"state": "finished", "result": result}
                        return
                    if s.task != (seen := {**s.task, **now}):
                        s.task = seen
                        s.notify()
        except (ApiError, WorkerFailed, WorkerLost) as e:
            message = e.body["error"]["message"] if isinstance(e, ApiError) else self.public(str(e))
            stopped = s.task["state"] == "stopping"
            end = {"state": "cancelled" if stopped else "failed", "message": message}
        except Exception:
            log.exception("A task of project %s failed", s.project)
        finally:
            s.following = None
            s.task = {**s.task, **end}
            if isinstance(task, ImportFile) and end["state"] != "finished":
                self.store.drop_asset(task.asset)
            s.notify()

    def require_current(self, s: Session, expected: int) -> None:
        if expected != s.revision:
            by = "by a task that just ended" if s.finished == s.revision else "in another window"
            raise ApiError(
                409,
                "stale_revision",
                f"The project was changed {by}. The current state was loaded",
                revision=s.revision,
            )

    async def save(self, project: str, expected: int) -> dict:
        async with self.locked(project) as s:
            worker = await self.ready(s)
            self.require_current(s, expected)
            row = self.store.project(project)
            if not s.dirty and row["saved"] is not None:
                return self.view(s)
            s.saving, s.save_error = True, ""
            s.notify()
            path = self.store.new_revision_path(project, s.revision)
            try:
                last = self.store.revision(project, row["saved"]) if row["saved"] is not None else None
                self.store.require_space(2 * last["bytes"] if last else 0, self.settings.min_free)
                await worker.execute("project.save", {"path": str(path)})
                summary = await self._verify(path, s.state)
                digest = await asyncio.to_thread(file_digest, path)
                saved_at = self.store.commit_save(
                    project, s.revision, path, digest, summary, self.settings.keep_revisions
                )
                s.clean = s.revision
                s.saved = {"savedRevision": s.revision, "savedAt": saved_at}
                self.store.drop_copies(project)
                self._forget_restored(s)
                s.uncopied = None
            except (WorkerLost, WorkerFailed, ApiError, OSError, sqlite3.Error) as e:
                self.store.discard(path)
                s.save_error = self.public(str(e))
                if isinstance(e, WorkerLost):  # the project's own; the checker's is an ApiError
                    raise self.lost(s, e) from e
                if isinstance(e, ApiError):
                    raise
                log.error("Saving project %s failed: %s", project, e)
                raise ApiError(
                    500, "save_failed", f"Not saved: {s.save_error}. The previous save is unchanged"
                ) from e
            finally:
                s.saving = False
                s.notify()
            return self.view(s)

    async def _verify(self, path: Path, state: dict) -> dict[str, int]:
        """Opens the new file in a fresh worker before it replaces the previous save."""
        try:
            checker = await self._start_worker(f"verify-{path.stem}")
            try:
                await checker.execute("project.open", {"path": str(path)})
                reopened = await checker.request("state")
            finally:
                await checker.stop()
        except (WorkerFailed, WorkerLost) as e:
            raise ApiError(
                500, "save_failed", self.public(f"Not saved: the new file does not open ({e})")
            ) from e
        # While a sketch is edited the timeline is rolled back, and the file holds it rolled forward.
        timeline = state["timeline"]
        same_parts = timeline["marker"] == timeline["savedMarker"]
        if _identity(reopened, same_parts) != _identity(state, same_parts):
            raise ApiError(500, "save_failed", "Not saved: the new file does not match the project")
        # The catalogue describes the persisted timeline, even while the live sketch hides later bodies.
        parts = reopened["parts"]
        return {"parts": len(parts), "triangles": sum(p["triangles"] for p in parts)}

    async def mesh(
        self, project: str, part: int, revision: int | None, level: int, known: str, wanted: str = ""
    ) -> tuple[str, dict, bytes] | tuple[str, None, None]:
        """The mesh as ETag, layout and buffer; only the ETag when the browser has it (`known`). Asked for
        by a revision, or by its geometry (`wanted`): then its address stays the same, and a browser that
        comes back to a geometry, for example by undo, still has it."""
        async with self.locked(project) as s:
            worker = await self.ready(s)
            if part not in s.changed_at:
                raise not_found("Part")
            geometry, since = s.changed_at[part]
            if geometry != wanted if wanted else not since <= revision <= s.revision:
                raise ApiError(409, "stale_revision", "The part has changed", revision=s.revision)
            tag = f'"{geometry}-{level}-{PROTOCOL}"'  # a new format is a new answer
            if known == tag:
                return tag, None, None
            try:
                layout, payload = await worker.request_with_payload(
                    "mesh", part=part, maxTriangles=LEVELS[level]
                )
            except WorkerLost as e:
                raise self.lost(s, e) from e
            layout["level"] = level
            return tag, layout, payload

    async def check(self, project: str, part: int, revision: int) -> dict:
        """Holes, wrong triangles and shells of a mesh. Kept, because it reads every triangle."""
        async with self.locked(project) as s:
            await self.ready(s)
            self.require_current(s, revision)
            if part not in s.changed_at:
                raise not_found("Part")
            geometry = s.changed_at[part][0]
            known = s.checks.get(geometry)
        if known:
            return known
        stats = (await self._look(project, revision, "execute", name="mesh.stats", params={"id": part}))[0]
        s.checks[geometry] = {k: stats[k] for k in CHECKS}
        return s.checks[geometry]

    async def selection(self, project: str, part: int, revision: int) -> tuple[dict, bytes]:
        """The selected triangles of the original mesh as a mesh to draw over the part."""
        return await self._look(project, revision, "selection", part=part, maxTriangles=LEVELS[2])

    def _exported(self, s: Session, part: int) -> dict:
        """A part that can be written to a file."""
        if s.state["timeline"]["editing"] is not None:
            raise ApiError(409, "export_busy", "Finish the sketch first")
        for p in s.state["parts"]:
            if p["id"] == part and p["kind"] in ("imported", "body"):
                return p
        raise not_found("Part")

    def _approval(self, s: Session, task: CheckExport, report: dict) -> dict:
        """What a check has found, and the token that allows the download. Holds s.lock."""
        variant = s.state["variants"]["active"]
        findings = report["parts"][0]
        for kind in ("warnings", "errors"):
            findings[kind] = [self.public(m) for m in findings[kind]]
        token = None
        if report["canExport"]:
            token = secrets.token_hex(16)
            # Keep independent tabs usable, without retaining unbounded history.
            if len(s.export_checks) >= 16:
                del s.export_checks[next(iter(s.export_checks))]
            # Every change of the document clears them.
            selection = (s.revision, variant, task.part, task.format)
            s.export_checks[token] = (selection, report["warnings"])
        return {"check": token, "variant": variant, "summary": report["summary"], "part": findings}

    async def check_export(
        self, project: str, expected: int, part: int, format: str, gone: Callable[[], Awaitable[bool]]
    ) -> dict:
        """The task `export_check` as one request, for a program without events. `gone` tells whether it
        still waits for the answer; without it the check is cancelled."""
        if await gone():
            raise ApiError(499, "cancelled", "The browser went away")
        s = self._session(project)
        before, number = s.task, secrets.token_hex(16)
        await self.begin(project, CheckExport(kind="export_check", part=part, format=format), expected, number)
        s = self._session(project)
        while (task := s.task) and task["id"] == number and task["state"] in ("running", "stopping"):
            if task["state"] == "running" and await gone():
                await self.cancel(project)
            if s.following:
                await asyncio.wait([s.following], timeout=0.5)
        if not task or task["id"] != number:
            raise ApiError(503, "session_lost", "The project was closed during the check")
        s.task = before  # nobody else waits for the end of this one
        if task["state"] != "finished":
            raise ApiError(422, "command_failed", task["message"])
        return task["result"]

    async def export(
        self, project: str, expected: int, part: int, format: str, check: str, accept_warnings: bool, path: Path
    ) -> dict:
        """Writes a part that was checked. What the check computed is kept, so this takes seconds."""
        async with self.locked(project) as s:
            worker = await self.ready(s)
            self.require_current(s, expected)
            if s.following:
                raise ApiError(409, "export_busy", "Finish the current task first")
            chosen = self._exported(s, part)
            approval = s.export_checks.get(check)
            if not approval or approval[0] != (expected, s.state["variants"]["active"], part, format):
                raise ApiError(409, "export_changed", "Check this part and format again")
            if approval[1] and not accept_warnings:
                raise ApiError(422, "export_warnings", "Review and accept the export warnings first")
            try:
                params = {"ids": [part], "format": format, "path": str(path)}
                await worker.execute("document.export", params)
                return {"name": export_name(s.state, chosen, format)}
            except WorkerFailed as e:
                raise ApiError(422, "command_failed", self.public(str(e))) from e
            except WorkerLost as e:
                raise self.lost(s, e) from e

    async def compare_variants(self, project: str, a: int, b: int, expected: int) -> dict:
        if a == b:
            raise ApiError(422, "same_variant", "Choose two different variants")
        report, _ = await self._look(project, expected, "compareVariants", a=a, b=b)
        # Native patches can include internal model data. Only return the changed field
        # names and numeric values. Named parameters have their own expression table.
        features = []
        for feature in report["features"]:
            fields = []
            for item in feature.get("patch", []):
                # Notes by which the engine finds a picked face again. The point beside them says it all.
                if re.search(r"^/on(/|$)|/relative(/|$)", item["path"]):
                    continue
                field = {"path": item["path"], "op": item["op"]}
                if isinstance(item.get("value"), (int, float)):
                    field["value"] = item["value"]
                fields.append(field)
            features.append(
                {k: feature[k] for k in ("id", "name", "change", "suppressed", "names") if k in feature}
                | {"fields": fields}
            )
        return {"parameters": report["parameters"], "features": features, "timeline": report["timeline"]}

    async def measure(self, project: str, picks: list[dict], section: dict | None, expected: int) -> dict:
        return (await self._look(project, expected, "measure", picks=picks, section=section))[0]

    async def heat(self, project: str, name: str, params: dict, expected: int) -> tuple[dict, bytes]:
        """A part with a value at every vertex, to draw instead of the part."""
        return await self._look(project, expected, "heat", name=name, params=params, maxTriangles=LEVELS[2])

    async def preview(self, project: str, action: _Action, expected: int) -> tuple[dict, bytes]:
        """What adding or editing a feature would show. Nothing of it stays in the project."""
        async with self.locked(project) as s:
            await self.ready(s)
            self.require_current(s, expected)
            name, params = to_command(action, project, self.store, s.state)
        layout, payload = await self._look(project, expected, "preview", name=name, params=params)
        return layout | {"warnings": [self.public(w) for w in layout["warnings"]]}, payload

    async def pick(self, project: str, fields: dict, expected: int) -> dict:
        return (await self._look(project, expected, "pick", **fields))[0]

    async def sketch(self, project: str, sketch: int, expected: int) -> tuple[dict, bytes]:
        """The plane, the curves, the constraints and the profiles; these are meshes."""
        return await self._look(project, expected, "sketch", sketch=sketch)

    async def try_sketch(self, project: str, action: _Action, expected: int) -> dict:
        """The curves and the constraints that a change would leave. Nothing of it stays."""
        name, params = to_command(action, project, self.store, {})
        return (await self._look(project, expected, "trySketch", name=name, params=params))[0]

    async def sketch_piece(self, project: str, tool: str, params: dict, expected: int) -> dict:
        name = f"sketch.{tool}_preview"
        return (await self._look(project, expected, "execute", name=name, params=params))[0]

    async def evaluate(self, project: str, expression: float | str, expected: int) -> dict:
        params = {"expression": expression}
        return (await self._look(project, expected, "execute", name="parameter.evaluate", params=params))[0]

    async def face(self, project: str, part: int, fields: dict, expected: int) -> dict:
        """The placement that lays the clicked face on the ground, or turns it to the front."""
        found = (await self._look(project, expected, "face", part=part, **fields))[0]
        return {k: found[k] for k in PLACEMENT}

    async def section(self, project: str, origin: list, normal: list, expected: int) -> tuple[dict, bytes]:
        return await self._look(project, expected, "section", origin=origin, normal=normal)

    async def _look(self, project: str, expected: int, op: str, **fields) -> tuple[dict, bytes]:
        """Reads only: no new revision and nothing for other tabs."""
        async with self.locked(project) as s:
            worker = await self.ready(s)
            self.require_current(s, expected)
            try:
                return await worker.request_with_payload(op, **fields)
            except WorkerFailed as e:
                raise ApiError(422, "command_failed", self.public(str(e))) from e
            except WorkerLost as e:
                raise self.lost(s, e) from e

    async def probe(self) -> dict:
        """Starts a worker and asks for its versions, at most once a minute."""
        now = time.monotonic()
        if self._probe is None or now - self._probe[0] > 60:
            worker = await self._start_worker("probe")
            await worker.stop()
            self._probe = (now, worker.identity)
        return self._probe[1]

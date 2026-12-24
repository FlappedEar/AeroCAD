# SPDX-License-Identifier: GPL-3.0-or-later
"""Wind tunnel runs. The engine writes the case and reads the results; a separate service
(deploy/web/solver.sh) solves it. Both sides meet only in the job folder, so neither a closed
browser nor a restart of this server touches a run. docs/web/solver.md describes the files."""

import hashlib
import json
import logging
import os
import re
import shutil
import time
from pathlib import Path
from typing import Annotated, Literal

from pydantic import BaseModel, ConfigDict, Field, StringConstraints

from .actions import PartId
from .config import Settings
from .errors import ApiError, not_found
from .sessions import Sessions
from .store import Store, fsync_dir
from .worker import WorkerFailed, WorkerLost

log = logging.getLogger("aerocad.simulations")

MAX_QUEUED = 5
LOG_BYTES = 64 * 1024
_RUN = re.compile(r"[A-Za-z0-9_-]{1,120}")


class RunSettings(BaseModel):
    """What the user chooses. Everything else keeps the defaults of the engine."""

    model_config = ConfigDict(extra="forbid", strict=True)
    speed: Annotated[float, Field(gt=0, le=150)] = 20.0
    flowDirection: Literal["+X", "-X", "+Y", "-Y"] = "+Y"
    mesh: Literal["coarse", "medium", "fine"] = "coarse"
    ground: bool = False
    iterations: Annotated[int, Field(ge=0, le=5000)] = 0
    label: Annotated[str, StringConstraints(max_length=80, pattern=r"^[^\x00-\x1f\x7f]*$")] = ""


class NewRun(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    expectedRevision: Annotated[int, Field(ge=0)]
    requestId: Annotated[str, StringConstraints(pattern=r"^[A-Za-z0-9-]{8,64}$")]
    part: PartId
    settings: RunSettings


def _read(path: Path) -> dict | None:
    try:
        return json.loads(path.read_text())
    except (OSError, ValueError):
        return None


class Simulations:
    def __init__(self, settings: Settings, store: Store, sessions: Sessions):
        self.settings, self.store, self.sessions = settings, store, sessions
        self.jobs = settings.jobs
        self._preparing = 0  # runs of all projects that have a place in the queue but no entry yet
        if self.jobs:
            (self.jobs / "queue").mkdir(parents=True, exist_ok=True)
            self._reconcile()

    def _reconcile(self) -> None:
        """After a crash: a case that was never handed over goes away, one that was is in the queue."""
        for folder in self.jobs.glob("*/*/"):
            if folder.parent.name == "queue" or folder.is_symlink():
                continue
            request = _read(folder / "request.json")
            if request:
                self._enqueue(folder, request)
            elif not (folder / "solver.json").exists():
                log.warning("Unfinished case %s removed", folder.name)
                shutil.rmtree(folder, ignore_errors=True)

    # --- the files shared with the solver --------------------------------------------------

    def _enqueue(self, folder: Path, request: dict) -> None:
        """Safe to repeat. The solver reports a run before it removes the entry, so without an
        entry and without a report the run was never handed over."""
        entry = self.jobs / "queue" / f"{request['submitted']:020d}.{folder.parent.name}.{folder.name}"
        if entry.exists() or (folder / "solver.json").exists() or self._stopped(folder):
            return
        entry.touch()
        fsync_dir(entry.parent)

    def _waiting(self) -> int:
        """Runs that wait for the solver. It removes the entry of a cancelled one only when it gets
        there, but that one takes no time and no place."""
        entries = (entry.name.split(".")[1:] for entry in (self.jobs / "queue").iterdir())
        return sum(not self._stopped(self.jobs.joinpath(*run)) for run in entries)

    @staticmethod
    def _stopped(folder: Path) -> bool:
        return (folder / "aerocad.cancelled").exists()

    def service(self) -> dict:
        """Whether the solver works, from the file it rewrites every few seconds."""
        file = self.jobs and self.jobs / "solver.json"
        state = _read(file) if file else None
        if state is None or time.time() - file.stat().st_mtime > 30:
            return {"available": False, "openfoam": None, "processes": self.settings.solver_processes}
        return {
            "available": True,
            "openfoam": state["openfoam"],
            "processes": self.settings.solver_processes,
        }

    def _state(self, folder: Path) -> dict:
        """What happened to a run, in the words of the solver."""
        report = _read(folder / "solver.json")
        stopped = self._stopped(folder)
        if report is None:
            return {"state": "cancelled" if stopped else "queued"}
        if report["state"] == "running" and stopped:
            report["state"] = "stopping"
        return report

    def _folder(self, project: str, run: str) -> Path:
        self.store.project(project)
        if not self.jobs or not _RUN.fullmatch(run):
            raise not_found("Simulation")
        folder = self.jobs / project / run
        if not (folder / "request.json").is_file():
            raise not_found("Simulation")
        return folder

    # --- operations ------------------------------------------------------------------------

    def _view(self, folder: Path, native: dict) -> dict:
        request, report = _read(folder / "request.json"), self._state(folder)
        state = report["state"]
        # Which step failed and what its log says, unless the solver itself ended the run.
        explained = state == "failed" and native["state"] == "failed"
        message = self.sessions.public(native["message"]) if explained else ""
        return {
            "id": folder.name,
            "state": state,
            "message": message or report.get("reason", ""),
            "label": request["settings"]["label"],
            "part": {"id": request["part"], "name": request["partName"]},
            "revision": request["revision"],
            "sourceInDocument": native["sourceInDocument"],
            "submitted": request["submitted"] / 1e9,
            "settings": native["settings"],
            "stage": native["stage"] if state != "queued" else "",
            # The files of a run that was stopped half way must not look like progress.
            "progress": native["progress"] if state in ("running", "stopping", "finished") else 0,
            "iteration": native["iteration"],
            "maxIterations": native["maxIterations"],
            "remainingSeconds": native["remainingSeconds"] if state == "running" else None,
            "latest": native["latest"],
            "final": native["final"] if state == "finished" else None,
            "openfoam": report.get("openfoam"),
            "processes": request["settings"]["processes"],
            "started": report.get("started"),
            "ended": report.get("ended"),
            "peakMemoryBytes": report.get("peakMemoryBytes"),
            "diskBytes": report.get("diskBytes"),
        }

    async def _ask(self, s, op: str, **fields) -> dict:
        worker = await self.sessions.ready(s)
        try:
            return await worker.request(op, **fields)
        except WorkerLost as e:
            raise self.sessions.lost(s, e) from e
        except WorkerFailed as e:
            raise ApiError(422, "command_failed", self.sessions.public(str(e))) from e

    async def _native(self, s, folder: Path) -> dict:
        return await self._ask(s, "execute", name="simulation.status", params={"run": folder.name})

    async def list(self, project: str) -> dict:
        async with self.sessions.locked(project) as s:
            runs = []
            if self.jobs and (self.jobs / project).is_dir():
                found = await self._ask(s, "execute", name="simulation.list", params={})
                for native in found["runs"]:
                    folder = self.jobs / project / native["id"]
                    if (folder / "request.json").is_file():
                        runs.append(self._view(folder, native))
            return {"solver": self.service(), "runs": sorted(runs, key=lambda r: -r["submitted"])}

    async def start(self, project: str, body: NewRun) -> dict:
        chosen = body.settings.model_dump()
        payload = hashlib.sha256(
            json.dumps([body.expectedRevision, body.part, chosen], sort_keys=True).encode()
        ).hexdigest()
        async with self.sessions.locked(project) as s:
            await self.sessions.ready(s)
            # The case folder is the record of the request, so also a repeat after a crash finds it.
            for file in (self.jobs / project).glob("*/request.json") if self.jobs else ():
                known = _read(file)
                if known and known["request"] == body.requestId:
                    if known["payload"] != payload:
                        raise ApiError(
                            422, "request_reused", "This request ID was already used for something else"
                        )
                    self._enqueue(file.parent, known)
                    return self._view(file.parent, await self._native(s, file.parent))
            if not self.service()["available"]:
                raise ApiError(503, "solver_unavailable", "The solver is not running")
            self.sessions.require_current(s, body.expectedRevision)
            part = next((p for p in s.state["parts"] if p["id"] == body.part), None)
            if part is None:
                raise not_found("Part")
            if self._waiting() + self._preparing >= MAX_QUEUED:
                raise ApiError(503, "queue_full", "Too many simulations are waiting. Try again later")
            self.store.require_space(0, self.settings.min_free)
            self._preparing += 1
            try:
                return await self._prepare(s, project, body, chosen, payload, part)
            finally:
                self._preparing -= 1

    async def _prepare(self, s, project: str, body: NewRun, chosen: dict, payload: str, part: dict) -> dict:
        """Lets the engine write the case, then hands it over."""
        given = {**chosen, "processes": self.settings.solver_processes}
        native = await self._ask(s, "prepareRun", params={"id": body.part, **given})
        folder = self.jobs / project / native["id"]
        request = {
            "request": body.requestId,
            "payload": payload,
            "project": project,
            "revision": s.revision,
            "part": body.part,
            "partName": part["name"],
            "geometry": part["geometry"],
            "settings": given,
            "submitted": time.time_ns(),
            "app": self.settings.build,
        }
        draft = folder / "request.json.new"
        with draft.open("w") as f:
            json.dump(request, f)
            f.flush()
            os.fsync(f.fileno())
        draft.rename(folder / "request.json")
        fsync_dir(folder)
        self._enqueue(folder, request)
        warnings = [self.sessions.public(w) for w in native.get("warnings", [])]
        return {**self._view(folder, native), "warnings": warnings}

    async def cancel(self, project: str, run: str) -> dict:
        folder = self._folder(project, run)
        if self._state(folder)["state"] in ("queued", "running"):
            (folder / "aerocad.cancelled").touch()
        async with self.sessions.locked(project) as s:
            return self._view(folder, await self._native(s, folder))

    async def results(self, project: str, run: str) -> dict:
        folder = self._folder(project, run)
        async with self.sessions.locked(project) as s:
            view = self._view(folder, await self._native(s, folder))
            params = {"run": run, "maxPoints": 200}
            results = await self._ask(s, "execute", name="simulation.results", params=params)
        if view["state"] != "finished":
            # The solver decides whether a run is complete, not the files it left.
            results["summary"] = None
            results["finalResults"] = {"available": False, "reasons": [view["message"] or view["state"]]}
        return {"run": view, "results": json.loads(self.sessions.public(json.dumps(results)))}

    def log(self, project: str, run: str) -> str:
        """The end of the newest log. The solver's files are data: no links are followed."""
        folder = self._folder(project, run)
        logs = [p for p in folder.glob("log.*") if p.is_file() and not p.is_symlink()]
        if not logs:
            return ""
        newest = max(logs, key=lambda p: p.stat().st_mtime_ns)
        with os.fdopen(os.open(newest, os.O_RDONLY | os.O_NOFOLLOW), "rb") as f:
            f.seek(max(0, os.fstat(f.fileno()).st_size - LOG_BYTES))
            text = f.read().decode(errors="replace")
        return f"{newest.name}\n\n{self.sessions.public(text)}"

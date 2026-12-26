# SPDX-License-Identifier: GPL-3.0-or-later
"""Wind tunnel runs. The engine writes the case and reads the results; a separate service
(deploy/web/solver.sh) solves it. Both sides meet only in the job folder, so neither a closed
browser nor a restart of this server touches a run. docs/web/solver.md describes the files."""

from __future__ import annotations

import hashlib
import json
import logging
import math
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
ENDED = ("finished", "failed", "cancelled", "interrupted")  # a run in one of these is never written again
_RUN = re.compile(r"[A-Za-z0-9_-]{1,120}")


class RunSettings(BaseModel):
    """What the user chooses. Everything else keeps the defaults of the engine."""

    model_config = ConfigDict(extra="forbid", strict=True)
    # Match the SI limits of the Web form. The intensity arrives as a fraction.
    speed: Annotated[float, Field(ge=0.1, le=150)] = 20.0
    flowDirection: Literal["+X", "-X", "+Y", "-Y"] = "+Y"
    mesh: Literal["coarse", "medium", "surface", "fine"] = "coarse"
    yaw: Annotated[float, Field(ge=-30, le=30)] = 0.0
    incidence: Annotated[float, Field(ge=-30, le=30)] = 0.0
    domainScale: Annotated[float, Field(ge=1, le=2)] = 1.0
    density: Annotated[float, Field(ge=0.1, le=5)] = 1.205
    kinematicViscosity: Annotated[float, Field(ge=1e-7, le=0.001)] = 1.5e-5
    turbulenceModel: Literal["kOmegaSST", "kOmega"] = "kOmegaSST"
    turbulenceIntensity: Annotated[float, Field(ge=1e-6, le=0.5)] = 0.01
    viscosityRatio: Annotated[float, Field(ge=1e-4, le=1000)] = 10.0
    referenceArea: Annotated[float, Field(ge=1e-10, le=10000)] | None = None
    referenceLength: Annotated[float, Field(ge=1e-8, le=1000)] | None = None
    ground: bool = False
    groundMoving: bool = True
    groundHeight: Annotated[float, Field(ge=-1e6, le=1e6)] | None = None
    rotatingWheels: bool = False
    include: Annotated[list[PartId], Field(max_length=32)] = []
    match: Annotated[str, StringConstraints(pattern=r"^[A-Za-z0-9_-]{1,120}$")] | None = None
    iterations: Annotated[int, Field(ge=0, le=5000)] = 0
    fixedIterations: bool = False
    label: Annotated[str, StringConstraints(max_length=80, pattern=r"^[^\x00-\x1f\x7f]*$")] = ""


class PlanRun(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    expectedRevision: Annotated[int, Field(ge=0)]
    part: PartId
    settings: RunSettings


class NewRun(PlanRun):
    requestId: Annotated[str, StringConstraints(pattern=r"^[A-Za-z0-9-]{8,64}$")]


def _read(path: Path) -> dict | None:
    try:
        return json.loads(path.read_text())
    except (OSError, ValueError):
        return None


def wall_resolution(folder: Path, step: int | None) -> dict:
    """OpenFOAM yPlus writes one row per wall patch, possibly repeated on a SIMPLE stop."""
    if not step:
        return {}
    try:
        path = folder / "postProcessing/yPlus/0/yPlus.dat"
        with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW), "rb") as file:
            data = file.read(LOG_BYTES + 1)
        if len(data) > LOG_BYTES or not data.endswith(b"\n"):
            return {}
        patches = {}
        for line in data.decode("ascii").splitlines():
            if not line.strip() or line.lstrip().startswith("#"):
                continue
            time_value, patch, lo, hi, mean = line.split()
            if float(time_value) != step or not re.fullmatch(r"part|ground|wheels[0-9]+", patch):
                continue
            minimum, maximum, average = map(float, (lo, hi, mean))
            if not (0 <= minimum <= average <= maximum < math.inf):
                return {}
            patches[patch] = {"min": minimum, "max": maximum, "mean": average}
        return patches
    except (OSError, ValueError):
        return {}


def prism_layers(folder: Path) -> dict:
    """Read the final v2506 layer summary, never the requested thickness table."""
    try:
        path = folder / "log.snappyHexMesh"
        with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW), "rb") as file:
            file.seek(max(0, os.fstat(file.fileno()).st_size - LOG_BYTES))
            log = file.read(LOG_BYTES).decode(errors="replace")
        table = re.split(r"(?m)^\s*patch\s+faces\s+layers\s+overall thickness\s*\n"
                         r"\s*target\s+mesh\s+\[m\]\s+\[%\]\s*$", log)
        if len(table) < 2 or not re.search(r"(?m)^End[ \t]*$", table[-1]):
            return {}
        patches = {}
        for line in table[-1].splitlines():
            row = line.split()
            if len(row) != 6 or not re.fullmatch(r"part|wheels[0-9]+", row[0]):
                continue
            # The last two columns concern thickness. Neither is the fraction
            # of the wall area on which all requested layers survived.
            faces, requested = map(int, row[1:3])
            mean, thickness, fraction = map(float, row[3:])
            if (faces <= 0 or requested < 1 or not 0 <= mean <= requested or
                    not 0 <= thickness < math.inf or not 0 <= fraction < math.inf):
                return {}
            patches[row[0]] = {"faces": faces, "requested": requested, "mean": mean}
        return patches
    except (OSError, ValueError):
        return {}


def indicators(results: dict, view: dict) -> list[str]:
    """Screen for runaway traces even when a process returned success."""
    alerts = list(view["warnings"])
    # The native quality report checks the original trace. The plotted samples
    # are not a time series suitable for numerical decisions.
    quality = results["quality"]
    if quality.get("forcesSettled") and view["state"] == "finished":
        # The force-stop route screens all fields against 1e-3. Identify
        # the stricter residualControl targets that remain unmet (CAD-449).
        missed = [field for field, value in quality.get("finalResiduals", {}).items()
                  if value is not None and value >= (1e-4 if field == "p" else 1e-5)]
        if missed:
            alerts.append("Forces settled before residual targets were met for " + ", ".join(sorted(missed)) +
                          ". Repeat with Use all iterations and check the load history.")
    wall = quality.get("yPlus")
    if wall is not None and view["state"] == "finished":
        conditions = results.get("conditions") or {}
        if conditions.get("settings", {}).get("turbulenceModel") == "kOmega":
            alerts.append("Standard k–ω can be sensitive to free-stream turbulence. Compare with SST and a refined mesh.")
        expected = {"part"} | {"wheels" + str(w["axle"]) for w in conditions.get("wheels", [])}
        if conditions.get("settings", {}).get("mesh") in {"medium", "surface", "fine"}:
            layers = results["quality"].get("prismLayers", {})
            for patch in sorted(expected):
                if patch not in layers:
                    alerts.append(f"Missing final prism layer count for {patch}. Inspect the meshing log.")
                elif layers[patch]["mean"] < 1:
                    alerts.append(f"{patch} has fewer than one prism layer on average. Inspect wall resolution.")
        if conditions.get("settings", {}).get("ground"):
            expected.add("ground")
        missing = expected.difference(wall)
        if missing:
            alerts.append("Missing final y+ for " + ", ".join(sorted(missing)) + ". Check wall resolution.")
        for patch, stats in sorted(wall.items()):
            if not 30 <= stats["mean"] <= 300 or stats["max"] > 300:
                alerts.append(f"{patch} y+ mean {stats['mean']:.3g}, range {stats['min']:.3g}–{stats['max']:.3g}. "
                              "Review wall resolution against the approximate 30–300 log-layer range.")
    if (results["quality"].get("cdFluctuation") or 0) > 0.1:
        alerts.append("Drag band exceeds 10% of the mean. Inspect oscillation and repeatability.")
    summary, c = results.get("summary"), results.get("conditions")
    if summary and c:
        q_area = 0.5 * c["settings"]["density"] * c["settings"]["speed"] ** 2 * c["referenceArea"]
        for coef, load in (("cd", "dragN"), ("cl", "liftN"), ("cs", "sideN")):
            if summary.get(coef) is not None and summary.get(load) is not None and not math.isclose(
                summary[coef] * q_area, summary[load], rel_tol=5e-4, abs_tol=1e-6
            ):
                alerts.append(f"{coef} is inconsistent with {load}, density, speed and reference area.")
    return alerts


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

    def _view(self, folder: Path, native: dict, session) -> dict:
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
            "geometry": request["geometry"],
            "variant": request.get("variant"),
            "members": request.get("members", []),
            "match": request["settings"].get("match"),
            "warnings": request.get("warnings", []),
            "build": request.get("app"),
            "sourceInDocument": native["sourceInDocument"] and all(
                session.changed_at.get(m["id"], (None,))[0] == m["geometry"] for m in request.get("members", [])
            ),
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
                        runs.append(self._view(folder, native, s))
            return {"solver": self.service(), "runs": sorted(runs, key=lambda r: -r["submitted"])}

    def _inputs(self, s, project: str, body: PlanRun) -> tuple[dict, list]:
        ids = [body.part, *body.settings.include]
        if len(set(ids)) != len(ids):
            raise ApiError(422, "duplicate_part", "Include each physical part only once")
        parts = {p["id"]: p for p in s.state["parts"]}
        if not all(i in parts for i in ids):
            raise not_found("Part")
        members = [{k: parts[i][k] for k in ("id", "name", "geometry")} for i in ids]
        given = body.settings.model_dump(exclude_none=True)
        if body.settings.match:
            base = self._folder(project, body.settings.match)
            if self._state(base)["state"] != "finished":
                raise ApiError(422, "unfinished", "Choose a finished reference run")
            saved = _read(base / "request.json")
            if saved["settings"]["processes"] != self.settings.solver_processes:
                raise ApiError(422, "resources", "The reference uses a different process count")
            # The worker obtains the effective settings from the immutable reference case.
            given = {k: given[k] for k in ("match", "include", "label")}
        given["processes"] = self.settings.solver_processes
        return given, members

    async def topology(self, project: str, part: int, revision: int) -> dict:
        # Scan tools need the raw edge loops. CFD needs coincidence across CAD face seams.
        async with self.sessions.locked(project) as s:
            await self.sessions.ready(s)
            self.sessions.require_current(s, revision)
            if part not in s.changed_at:
                raise not_found("Part")
            return await self._ask(s, "execute", name="part.check", params={"id": part})

    async def plan(self, project: str, body: PlanRun) -> dict:
        async with self.sessions.locked(project) as s:
            await self.sessions.ready(s)
            self.sessions.require_current(s, body.expectedRevision)
            given, members = self._inputs(s, project, body)
            plan = await self._ask(s, "planRun", params={"id": body.part, **given})
            plan["members"] = members
            plan["backgroundCells"] = math.prod(round(x / plan["baseCellSize"]) for x in plan["domainSize"])
            return plan

    async def start(self, project: str, body: NewRun) -> dict:
        # Keep the pre-M6 payload digest for replay of requests across an upgrade.
        chosen = body.settings.model_dump(exclude_defaults=True)
        for key in ("speed", "flowDirection", "mesh", "ground", "iterations", "label"):
            chosen[key] = getattr(body.settings, key)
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
                    return self._view(file.parent, await self._native(s, file.parent), s)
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
                return await self._prepare(s, project, body, payload, part)
            finally:
                self._preparing -= 1

    async def _prepare(self, s, project: str, body: NewRun, payload: str, part: dict) -> dict:
        """Lets the engine write the case, then hands it over."""
        given, members = self._inputs(s, project, body)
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
            "variant": next((v for v in s.state["variants"]["items"]
                             if v["id"] == s.state["variants"]["active"]), None),
            "members": members,
            "warnings": [self.sessions.public(w) for w in native.get("warnings", [])],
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
        return self._view(folder, native, s)

    async def cancel(self, project: str, run: str) -> dict:
        folder = self._folder(project, run)
        if self._state(folder)["state"] in ("queued", "running"):
            (folder / "aerocad.cancelled").touch()
        async with self.sessions.locked(project) as s:
            return self._view(folder, await self._native(s, folder), s)

    async def results(self, project: str, run: str) -> dict:
        folder = self._folder(project, run)
        async with self.sessions.locked(project) as s:
            view = self._view(folder, await self._native(s, folder), s)
            params = {"run": run, "maxPoints": 200}
            results = await self._ask(s, "execute", name="simulation.results", params=params)
        if view["state"] != "finished":
            # The solver decides whether a run is complete, not the files it left.
            results["summary"] = None
            results["finalResults"] = {"available": False, "reasons": [view["message"] or view["state"]]}
        if not results["finalResults"]["available"]:
            results["summary"] = None
        results["quality"]["yPlus"] = wall_resolution(folder, results["quality"].get("iterations"))
        if view["state"] == "finished":
            results["quality"]["prismLayers"] = prism_layers(folder)
        results["quality"]["alerts"] = indicators(results, view)
        results["quality"]["meshLog"] = self._mesh_log(folder)
        return {"run": view, "results": json.loads(self.sessions.public(json.dumps(results)))}

    @staticmethod
    def _mesh_log(folder: Path) -> list[str]:
        try:
            with os.fdopen(os.open(folder / "log.checkMesh", os.O_RDONLY | os.O_NOFOLLOW), "rb") as f:
                f.seek(max(0, os.fstat(f.fileno()).st_size - LOG_BYTES))
                lines = f.read().decode(errors="replace").splitlines()
            return [line.strip()[:240] for line in lines if re.search(
                r"\*\*\*|Failed \d+ mesh|Mesh OK|non-orthogonality|skewness|aspect ratio|volume =", line, re.I
            )][-20:]
        except OSError:
            return []

    async def field(self, project: str, run: str, kind: str) -> bytes:
        folder = self._folder(project, run)
        if not re.fullmatch(r"surface|streamlines|section(?:Vertical|Horizontal|[XYZ]_\d{1,2})", kind):
            raise not_found("Field")
        if self._state(folder)["state"] != "finished":
            raise ApiError(409, "unfinished", "Fields need a completed solver run")
        async with self.sessions.locked(project) as s:
            worker = await self.sessions.ready(s)
            try:
                return (await worker.request_with_payload("flowField", run=run, kind=kind))[1]
            except WorkerLost as e:
                raise self.sessions.lost(s, e) from e
            except WorkerFailed as e:
                raise ApiError(422, "no_field", self.sessions.public(str(e))) from e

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

# SPDX-License-Identifier: GPL-3.0-or-later
"""HTTP and WebSocket interface (docs/web/api.md). The contract is served at /api/openapi.json."""

import asyncio
import hashlib
import json
import logging
import os
import sqlite3
import struct
import tempfile
from pathlib import Path
from contextlib import asynccontextmanager
from typing import Annotated, Literal
from urllib.parse import urlsplit

from fastapi import FastAPI, Query, Request, Response, WebSocket, WebSocketDisconnect
from fastapi.exceptions import RequestValidationError
from fastapi.responses import FileResponse, JSONResponse, PlainTextResponse
from pydantic import BaseModel, ConfigDict, Field, StringConstraints

from .actions import (
    Action,
    AddFeature,
    EditFeature,
    Name,
    PartId,
    Pick,
    Placement,
    Plane,
    SketchChange,
    Task,
    Vector,
    asset_name,
    check_upload,
)
from .auth import COOKIE, LIFETIME, Auth
from .config import Settings
from .errors import ApiError
from .features import FeatureId, Number, References
from .sessions import LEVELS, Sessions
from .simulations import NewRun, PlanRun, Simulations
from .sketches import CurveIndex, Point
from .store import FORMAT, MARKER, Store, new_id
from .worker import WorkerFailed, WorkerLost

log = logging.getLogger("aerocad")

MAX_JSON = 1024 * 1024
OPEN_PATHS = {"/api/health", "/api/ready", "/api/v1/login"}
HEADERS = {
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    "X-Frame-Options": "DENY",
    # wasm-unsafe-eval: the decoder of the mesh buffers is WebAssembly. It does not allow eval().
    "Content-Security-Policy": "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; "
    "img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
}


class _Body(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)


class Login(_Body):
    password: Annotated[str, StringConstraints(max_length=1000)]


class NewProject(_Body):
    name: Name


class Command(_Body):
    expectedRevision: Annotated[int, Field(ge=0)]
    requestId: Annotated[str, StringConstraints(pattern=r"^[A-Za-z0-9-]{8,64}$")]
    command: Action


class NewTask(_Body):
    expectedRevision: Annotated[int, Field(ge=0)]
    requestId: Annotated[str, StringConstraints(pattern=r"^[A-Za-z0-9-]{8,64}$")]
    task: Task


class Save(_Body):
    expectedRevision: Annotated[int, Field(ge=0)]


class ExportSelection(Save):
    part: PartId
    format: Literal["stl", "step"]


class Download(ExportSelection):
    check: Annotated[str, StringConstraints(pattern="^[a-f0-9]{32}$")]
    acceptWarnings: bool = False


class ExportFile(FileResponse):
    """Own the private output until transfer ends, even if the client disconnects."""

    def __init__(self, folder: tempfile.TemporaryDirectory, path: Path, name: str, media_type: str):
        self.folder = folder
        super().__init__(
            path, filename=name, media_type=media_type,
            headers={"Cache-Control": "private, no-store"},
        )

    async def __call__(self, scope, receive, send):
        try:
            await super().__call__(scope, receive, send)
        finally:
            self.folder.cleanup()


class CompareVariants(_Body):
    expectedRevision: Annotated[int, Field(ge=0)]
    a: PartId
    b: PartId


class Section(Plane):
    expectedRevision: Annotated[int, Field(ge=0)]


class Measure(_Body):
    expectedRevision: Annotated[int, Field(ge=0)]
    section: Plane | None = None
    picks: Annotated[list[Pick], Field(min_length=1, max_length=2)]


class TurnByFace(_Body):
    """A click on a face of a part, in the part's saved position, and the placement that waits."""

    expectedRevision: Annotated[int, Field(ge=0)]
    origin: Vector
    direction: Vector
    section: Plane | None = None
    mode: Literal["down", "front"]
    placement: Placement = Placement()


class Preview(_Body):
    expectedRevision: Annotated[int, Field(ge=0)]
    command: Annotated[AddFeature | EditFeature, Field(discriminator="action")]


class TrySketch(_Body):
    expectedRevision: Annotated[int, Field(ge=0)]
    command: Annotated[SketchChange, Field(discriminator="action")]


class SketchPiece(_Body):
    """What a tool would take off, split off or add at a point of a curve."""

    expectedRevision: Annotated[int, Field(ge=0)]
    tool: Literal["break", "extend"]
    curve: CurveIndex
    at: Point


class PickReference(_Body):
    """A click on a body, for a feature. When one is edited, `before` is its number."""

    expectedRevision: Annotated[int, Field(ge=0)]
    origin: Vector
    direction: Vector
    section: Plane | None = None
    #: `plane`: a flat face or a construction plane. `target`: any face, part or construction plane.
    #: `axis`: an edge, a round face or a construction axis, at most `tolerance` mm away.
    #: `sketch`: like `target`, and the nearest surface when the click goes through a hole of a scan.
    kind: Literal["body", "face", "edge", "plane", "target", "axis", "sketch"]
    tolerance: Annotated[float, Field(gt=0, le=1e6, allow_inf_nan=False)] | None = None
    before: FeatureId | None = None
    #: What is chosen already: a second click on the same thing removes it.
    among: Annotated[References, Field(max_length=1000)] = []


class Evaluate(_Body):
    expectedRevision: Annotated[int, Field(ge=0)]
    expression: Number


class Thickness(_Body):
    expectedRevision: Annotated[int, Field(ge=0)]


class Deviation(Thickness):
    """From another part. `tolerance` in mm: the share of points within it is reported."""

    reference: PartId
    tolerance: Annotated[float, Field(gt=0, le=1e6, allow_inf_nan=False)]


class Recover(_Body):
    action: Literal["restore", "discard"]
    copy_: Annotated[int, Field(ge=0, alias="copy")]
    expectedRevision: Annotated[int, Field(ge=0)]


def _error(status: int, code: str, message: str) -> JSONResponse:
    return JSONResponse(ApiError(status, code, message).body, status)


class Guard:
    """Runs before every route: address, origin and login."""

    def __init__(self, app, settings: Settings, auth: Auth):
        self.app, self.auth = app, auth
        self.origins = set(settings.origins)
        self.hosts = {urlsplit(o).netloc for o in settings.origins}

    def refusal(self, scope) -> JSONResponse | None:
        request = Request(scope) if scope["type"] == "http" else WebSocket(scope, None, None)
        path = scope["path"]
        if request.headers.get("host") not in self.hosts:
            return _error(421, "wrong_host", "Unknown address")
        changes = scope["type"] == "websocket" or scope["method"] not in ("GET", "HEAD")
        if changes and request.headers.get("origin") not in self.origins:
            return _error(403, "wrong_origin", "Request from another site")
        private = path.startswith("/api/") and path not in OPEN_PATHS
        if private and not self.auth.valid(request.cookies.get(COOKIE)):
            return _error(401, "login_required", "Log in first")
        return None

    async def __call__(self, scope, receive, send):
        if scope["type"] not in ("http", "websocket"):
            return await self.app(scope, receive, send)
        refused = self.refusal(scope)
        if scope["type"] == "websocket":
            if refused:
                await receive()
                return await send({"type": "websocket.close", "code": 1008})
            return await self.app(scope, receive, send)
        if refused:
            return await refused(scope, receive, send)

        async def with_headers(message):
            if message["type"] == "http.response.start":
                message["headers"] = [
                    *message["headers"],
                    *((k.lower().encode(), v.encode()) for k, v in HEADERS.items()),
                ]
            await send(message)

        await self.app(scope, receive, with_headers)


def mesh_answer(layout: dict, payload: bytes, headers: dict | None = None) -> Response:
    """uint32 layout size, layout (JSON padded with spaces to 4 bytes), mesh buffer."""
    head = json.dumps(layout).encode()
    head += b" " * (-len(head) % 4)
    content = struct.pack("<I", len(head)) + head + payload
    return Response(content, media_type="application/octet-stream", headers=headers)


async def finish(operation):
    """Runs an operation to its end even when the browser goes away in the middle: the change is
    then applied and recorded, and a repeated request gets its answer."""
    return await asyncio.shield(asyncio.ensure_future(operation))


def create_app(settings: Settings) -> FastAPI:
    store = Store(settings.data, settings.require_marker)
    auth = Auth(settings.password_file, store, settings.login)
    sessions = Sessions(settings, store)
    simulations = Simulations(settings, store, sessions)

    @asynccontextmanager
    async def lifespan(_):
        tasks = [asyncio.create_task(sessions.evict_idle()), asyncio.create_task(sessions.autosave())]
        yield
        for task in tasks:
            task.cancel()
        await sessions.close()
        store.close()

    app = FastAPI(
        title="AeroCAD Web",
        version="1",
        lifespan=lifespan,
        openapi_url="/api/openapi.json",
        docs_url=None,
        redoc_url=None,
        max_body_size=MAX_JSON,
    )
    app.state.sessions, app.state.store = sessions, store
    app.add_middleware(Guard, settings=settings, auth=auth)

    @app.exception_handler(ApiError)
    async def api_error(_, e: ApiError):
        return JSONResponse(e.body, e.status)

    @app.exception_handler(RequestValidationError)
    async def invalid(_, e: RequestValidationError):
        where = "; ".join(f"{'.'.join(str(x) for x in i['loc'][1:])}: {i['msg']}" for i in e.errors()[:5])
        return _error(422, "invalid_request", where)

    # --- service -------------------------------------------------------------------------

    @app.get("/api/health")
    async def health():
        return {"status": "ok"}

    @app.get("/api/ready")
    async def ready(request: Request):
        """Details only for the operator: anyone on the network may ask."""
        problems, versions = [], {}
        try:
            if settings.require_marker and not (settings.data / MARKER).is_file():
                raise OSError("the data disk is missing")
            check = settings.data / "uploads" / f"ready-{new_id()}"
            check.write_bytes(b"ok")
            check.unlink()
            store.db.execute("SELECT count(*) FROM projects").fetchone()
        except (OSError, sqlite3.Error) as e:
            problems.append(f"storage: {e}")
        else:
            if store.free() < settings.min_free:
                problems.append("storage: little free space")
        try:
            versions = await sessions.probe()
        except (WorkerFailed, WorkerLost, OSError) as e:
            problems.append(f"worker: {e}")
        body: dict = {"status": "unavailable" if problems else "ready"}
        if auth.valid(request.cookies.get(COOKIE)):
            body |= {
                "problems": problems,
                "build": settings.build,
                "worker": versions,
                "catalogueFormat": FORMAT,
                "openProjects": sum(1 for s in sessions.open.values() if s.worker),
                "unsavedProjects": sum(1 for s in sessions.open.values() if s.dirty),
                "freeBytes": store.free(),
                "solver": simulations.service(),
            }
        return JSONResponse(body, 503 if problems else 200)

    @app.post("/api/v1/login")
    async def login(body: Login):
        token = auth.login(body.password)
        response = JSONResponse({"ok": True})
        response.set_cookie(
            COOKIE, token, max_age=LIFETIME, httponly=True, samesite="strict", secure=settings.secure_cookie
        )
        return response

    @app.post("/api/v1/logout")
    async def logout(request: Request):
        auth.logout(request.cookies.get(COOKIE))
        response = JSONResponse({"ok": True})
        response.delete_cookie(COOKIE)
        return response

    # --- projects ------------------------------------------------------------------------

    @app.get("/api/v1/projects")
    async def list_projects():
        return {"projects": store.projects(), "login": auth.required}

    @app.post("/api/v1/projects", status_code=201)
    async def create_project(body: NewProject):
        store.require_space(0, settings.min_free)
        return await finish(sessions.create(body.name))

    @app.get("/api/v1/projects/{project}")
    async def get_project(project: str):
        return await finish(sessions.get(project))

    # Counts the size itself, to answer with the limit and to watch the free space.
    @app.post("/api/v1/projects/{project}/assets", status_code=201, max_body_size=2**62)
    async def upload(project: str, request: Request, name: Annotated[str, Query(max_length=1000)]):
        store.project(project)
        name = asset_name(name)
        declared = int(request.headers.get("content-length") or 0)
        too_large = ApiError(
            413, "too_large", f"Files up to {settings.max_upload // 1024**2} MB are accepted"
        )
        if declared > settings.max_upload:
            raise too_large
        store.require_space(declared, settings.min_free)
        path = settings.data / "uploads" / new_id()
        digest, size = hashlib.sha256(), 0
        try:
            with path.open("xb") as f:
                async for chunk in request.stream():
                    size += len(chunk)
                    if size > settings.max_upload:
                        raise too_large
                    digest.update(chunk)
                    f.write(chunk)
                    if size % (64 * 1024 * 1024) < len(chunk):
                        store.require_space(0, settings.min_free)
                f.flush()
                await asyncio.to_thread(os.fsync, f.fileno())
            if size == 0:
                raise ApiError(422, "invalid_file", "The file is empty")
            if declared and size != declared:
                raise ApiError(400, "incomplete_upload", "The upload was interrupted")
            check_upload(path, name, settings)
            return store.add_asset(project, path, name, size, digest.hexdigest())
        except OSError as e:
            log.error("Upload failed: %s", e)
            raise ApiError(507, "storage_full", "The server could not store the file") from e
        finally:
            path.unlink(missing_ok=True)

    @app.post("/api/v1/projects/{project}/commands")
    async def command(project: str, body: Command):
        return await finish(sessions.run(project, body.command, body.expectedRevision, body.requestId))

    @app.post("/api/v1/projects/{project}/tasks", status_code=202)
    async def begin(project: str, body: NewTask):
        return await finish(sessions.begin(project, body.task, body.expectedRevision, body.requestId))

    @app.post("/api/v1/projects/{project}/tasks/cancel")
    async def cancel_task(project: str):
        return await finish(sessions.cancel(project))

    @app.post("/api/v1/projects/{project}/save")
    async def save(project: str, body: Save):
        return await finish(sessions.save(project, body.expectedRevision))

    @app.post("/api/v1/projects/{project}/recovery")
    async def recover(project: str, body: Recover):
        return await finish(sessions.recover(project, body.action, body.copy_, body.expectedRevision))

    @app.get("/api/v1/projects/{project}/parts/{part}/mesh")
    async def mesh(
        project: str, part: int, request: Request, revision: int | None = None, geometry: str = "", lod: int = 0
    ):
        if lod not in LEVELS:
            raise ApiError(422, "invalid_request", f"lod is one of {sorted(LEVELS)}")
        if (revision is None) == (not geometry):
            raise ApiError(422, "invalid_request", "Name either the revision or the geometry")
        known = request.headers.get("if-none-match", "")
        tag, layout, payload = await finish(sessions.mesh(project, part, revision, lod, known, geometry))
        headers = {"ETag": tag, "Cache-Control": "private, no-cache"}
        if layout is None:
            return Response(status_code=304, headers=headers)
        return mesh_answer(layout, payload, headers)

    @app.get("/api/v1/projects/{project}/parts/{part}/check")
    async def check(project: str, part: int, revision: int):
        return await finish(sessions.check(project, part, revision))

    @app.get("/api/v1/projects/{project}/parts/{part}/selection")
    async def selection(project: str, part: int, revision: int):
        layout, payload = await finish(sessions.selection(project, part, revision))
        return mesh_answer(layout, payload)

    @app.post("/api/v1/projects/{project}/variants/compare")
    async def compare_variants(project: str, body: CompareVariants):
        return await finish(sessions.compare_variants(project, body.a, body.b, body.expectedRevision))

    @app.post("/api/v1/projects/{project}/export-check")
    async def check_export(project: str, body: ExportSelection, request: Request):
        return await finish(
            sessions.check_export(
                project, body.expectedRevision, body.part, body.format, request.is_disconnected
            )
        )

    async def write_export(project: str, body: Download):
        folder = tempfile.TemporaryDirectory(dir=sessions.scratch)
        path = Path(folder.name) / f"part-{body.part}.{body.format}"
        try:
            written = await sessions.export(
                project, body.expectedRevision, body.part, body.format,
                body.check, body.acceptWarnings, path,
            )
            return ExportFile(folder, path, written["name"], f"model/{body.format}")
        except BaseException:
            folder.cleanup()
            raise

    @app.post("/api/v1/projects/{project}/export", response_class=FileResponse)
    async def download(project: str, body: Download):
        return await finish(write_export(project, body))

    @app.post("/api/v1/projects/{project}/measure")
    async def measure(project: str, body: Measure):
        picks = [p.model_dump() for p in body.picks]
        section = body.section and body.section.model_dump()
        return await finish(sessions.measure(project, picks, section, body.expectedRevision))

    @app.post("/api/v1/projects/{project}/parts/{part}/deviation")
    async def deviation(project: str, part: int, body: Deviation):
        params = {"measured": part, "reference": body.reference, "tolerance": body.tolerance}
        heat = sessions.heat(project, "inspect.deviation", params, body.expectedRevision)
        return mesh_answer(*await finish(heat))

    @app.post("/api/v1/projects/{project}/parts/{part}/thickness")
    async def thickness(project: str, part: int, body: Thickness):
        heat = sessions.heat(project, "inspect.thickness", {"id": part}, body.expectedRevision)
        return mesh_answer(*await finish(heat))

    @app.post("/api/v1/projects/{project}/parts/{part}/face")
    async def face(project: str, part: int, body: TurnByFace):
        fields = (
            body.model_dump(include={"origin", "direction", "section", "mode"}) | body.placement.model_dump()
        )
        return await finish(sessions.face(project, part, fields, body.expectedRevision))

    @app.post("/api/v1/projects/{project}/preview")
    async def preview(project: str, body: Preview):
        return mesh_answer(*await finish(sessions.preview(project, body.command, body.expectedRevision)))

    @app.post("/api/v1/projects/{project}/pick")
    async def pick(project: str, body: PickReference):
        fields = body.model_dump(exclude={"expectedRevision"}, exclude_none=True)
        return await finish(sessions.pick(project, fields, body.expectedRevision))

    @app.get("/api/v1/projects/{project}/sketches/{sketch}")
    async def sketch(project: str, sketch: int, revision: int):
        return mesh_answer(*await finish(sessions.sketch(project, sketch, revision)))

    @app.post("/api/v1/projects/{project}/sketches/try")
    async def try_sketch(project: str, body: TrySketch):
        return await finish(sessions.try_sketch(project, body.command, body.expectedRevision))

    @app.post("/api/v1/projects/{project}/sketches/{sketch}/piece")
    async def sketch_piece(project: str, sketch: int, body: SketchPiece):
        fields = {"sketch": sketch, "curve": body.curve, "at": body.at}
        return await finish(sessions.sketch_piece(project, body.tool, fields, body.expectedRevision))

    @app.post("/api/v1/projects/{project}/evaluate")
    async def evaluate(project: str, body: Evaluate):
        return await finish(sessions.evaluate(project, body.expression, body.expectedRevision))

    @app.post("/api/v1/projects/{project}/section")
    async def section(project: str, body: Section):
        layout, payload = await finish(
            sessions.section(project, body.origin, body.normal, body.expectedRevision)
        )
        return mesh_answer(layout, payload)

    # --- simulations -----------------------------------------------------------------------

    @app.get("/api/v1/projects/{project}/simulations")
    async def list_simulations(project: str):
        return await finish(simulations.list(project))

    @app.post("/api/v1/projects/{project}/simulations", status_code=202)
    async def start_simulation(project: str, body: NewRun):
        return await finish(simulations.start(project, body))

    @app.get("/api/v1/projects/{project}/simulations/geometry/{part}")
    async def tunnel_geometry(project: str, part: int, revision: int):
        return await finish(simulations.topology(project, part, revision))

    @app.post("/api/v1/projects/{project}/simulations/plan")
    async def plan_simulation(project: str, body: PlanRun):
        return await finish(simulations.plan(project, body))

    @app.get("/api/v1/projects/{project}/simulations/{run}/fields/{kind}")
    async def flow_field(project: str, run: str, kind: str):
        data = await finish(simulations.field(project, run, kind))
        return Response(data, media_type="application/octet-stream", headers={"Cache-Control": "private, no-store"})

    @app.get("/api/v1/projects/{project}/simulations/{run}")
    async def simulation_results(project: str, run: str):
        return await finish(simulations.results(project, run))

    @app.post("/api/v1/projects/{project}/simulations/{run}/cancel")
    async def cancel_simulation(project: str, run: str):
        return await finish(simulations.cancel(project, run))

    @app.get("/api/v1/projects/{project}/simulations/{run}/log")
    async def simulation_log(project: str, run: str):
        return PlainTextResponse(simulations.log(project, run))

    @app.websocket("/api/v1/events")
    async def events(socket: WebSocket, project: str):
        """Tells that something changed; the browser then fetches the project. The first message
        is the state at the time of connecting, so nothing is missed in between."""
        await socket.accept()
        try:
            await sessions.get(project)
        except ApiError as e:
            return await socket.close(1008, e.body["error"]["code"])
        session, queue = sessions.open[project], asyncio.Queue()
        session.listeners.add(queue)
        queue.put_nowait({"type": "project", **session.status()})

        async def push():
            while True:
                await socket.send_json(await queue.get())

        sender = asyncio.create_task(push())
        try:
            while True:
                await socket.receive_text()
        except WebSocketDisconnect:
            pass
        finally:
            sender.cancel()
            session.listeners.discard(queue)

    # --- the web client ------------------------------------------------------------------

    if settings.web:
        web = settings.web.resolve()

        @app.get("/{path:path}", include_in_schema=False)
        async def client(path: str):
            if path.startswith("api/"):
                raise ApiError(404, "not_found", "Not found")
            file = (web / path).resolve()
            if not file.is_relative_to(web) or not file.is_file():
                file = web / "index.html"
            hashed = file.parent.name == "assets"  # Vite puts a content hash in these names
            cache = "public, max-age=31536000, immutable" if hashed else "no-cache"
            return FileResponse(file, headers={"Cache-Control": cache})

    return app

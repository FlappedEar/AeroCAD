# SPDX-License-Identifier: GPL-3.0-or-later
"""Settings, read once from the environment (docs/web/deployment.md lists them)."""

import json
import os
from dataclasses import dataclass, field
from pathlib import Path

GIB = 1024**3


def _origins(text: str) -> tuple[str, ...]:
    return tuple(o.strip().rstrip("/") for o in text.split(",") if o.strip())


@dataclass(frozen=True)
class Settings:
    data: Path
    worker: Path
    web: Path | None = None
    build: dict = field(default_factory=dict)
    # Addresses the browser may use. Other Host and Origin headers are refused, which also
    # stops DNS rebinding and requests made by other sites.
    origins: tuple[str, ...] = ("http://localhost:8796", "http://127.0.0.1:8796")
    password_file: Path | None = None
    # Off means that everybody who reaches the address works on all projects.
    login: bool = True
    max_upload: int = 2 * GIB
    max_expanded: int = 8 * GIB
    min_free: int = 2 * GIB
    max_workers: int = 4
    worker_memory: int = 6 * GIB
    command_timeout: float = 600.0
    keep_revisions: int = 20
    # Seconds until unsaved changes are copied; 0: only when the server stops.
    autosave: float = 50.0
    # The folder shared with the solver service (docs/web/solver.md); None: no simulations.
    jobs: Path | None = None
    solver_processes: int = 4
    # Refuse to start on a data folder without the marker the installer writes: an unmounted
    # disk would otherwise look like an empty catalogue.
    require_marker: bool = False

    @property
    def secure_cookie(self) -> bool:
        return all(o.startswith("https://") for o in self.origins)

    @staticmethod
    def from_env() -> "Settings":
        env = os.environ.get
        build_file = Path(env("AEROCAD_BUILD_FILE", "/app/build.json"))
        web = Path(env("AEROCAD_WEB", "/app/web"))
        password = env("AEROCAD_PASSWORD_FILE")
        return Settings(
            data=Path(env("AEROCAD_DATA", "/data")),
            worker=Path(env("AEROCAD_WORKER", "/app/bin/aerocad-worker")),
            web=web if web.is_dir() else None,
            build=json.loads(build_file.read_text()) if build_file.is_file() else {},
            origins=_origins(env("AEROCAD_ORIGINS", "http://localhost:8796,http://127.0.0.1:8796")),
            password_file=Path(password) if password else None,
            login=env("AEROCAD_LOGIN", "1") != "0",
            max_upload=int(env("AEROCAD_MAX_UPLOAD", 2 * GIB)),
            min_free=int(env("AEROCAD_MIN_FREE", 2 * GIB)),
            max_workers=int(env("AEROCAD_MAX_WORKERS", 4)),
            worker_memory=int(env("AEROCAD_WORKER_MEMORY", 6 * GIB)),
            command_timeout=float(env("AEROCAD_COMMAND_TIMEOUT", 600)),
            keep_revisions=int(env("AEROCAD_KEEP_REVISIONS", 20)),
            autosave=float(env("AEROCAD_AUTOSAVE", 50)),
            jobs=Path(env("AEROCAD_JOBS")) if env("AEROCAD_JOBS") else None,
            solver_processes=int(env("AEROCAD_SOLVER_PROCESSES", 4)),
            require_marker=env("AEROCAD_REQUIRE_MARKER", "1") == "1",
        )

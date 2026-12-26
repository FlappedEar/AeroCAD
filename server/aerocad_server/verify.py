# SPDX-License-Identifier: GPL-3.0-or-later
"""Checks a data folder, such as a restored backup, without starting the server:

    python -m aerocad_server.verify <data folder>

Every revision and upload must be there with its checksum, and the last save of every project must
be in the catalogue and open in the engine with the number of parts and triangles recorded there.
Parts made in the project, such as a fitted surface, get new triangles when it is opened, so with such
parts only their number counts. Where a step fails in this engine its parts are missing: that is told, but
it is no damage. A project that was never saved has nothing to open and is no problem.

With simulations in `jobs`, each must have ended and belong to a project, and the engine must read what
the finished ones found. Copies of unsaved work are opened too. One that does not open is told, because
the saved projects do not depend on it.
"""

import asyncio
import json
import sqlite3
import sys
import tempfile
from pathlib import Path

from .config import Settings
from .simulations import ENDED
from .store import FORMAT, file_digest
from .worker import Worker, WorkerFailed, WorkerLost


async def verify(settings: Settings, root: Path) -> dict:
    # Immutable: a check never writes next to the data it checks.
    db = sqlite3.connect(f"{(root / 'catalogue.sqlite').as_uri()}?mode=ro&immutable=1", uri=True)
    db.row_factory = sqlite3.Row
    problems = [r[0] for r in db.execute("PRAGMA integrity_check") if r[0] != "ok"]
    version = db.execute("PRAGMA user_version").fetchone()[0]
    if version > FORMAT:
        problems.append(f"catalogue format {version} is newer than {FORMAT}")

    files = [
        (root / "projects" / r["project"] / r["file"], r["sha256"])
        for r in db.execute("SELECT * FROM revisions")
    ] + [(root / "assets" / r["id"] / r["name"], r["sha256"]) for r in db.execute("SELECT * FROM assets")]
    for path, digest in files:
        if not path.is_file():
            problems.append(f"missing: {path.relative_to(root)}")
        elif file_digest(path) != digest:
            problems.append(f"changed: {path.relative_to(root)}")

    saved, failing = [], []
    for row in db.execute(
        "SELECT p.id, p.saved, r.* FROM projects p "
        "LEFT JOIN revisions r ON r.project = p.id AND r.revision = p.saved WHERE p.saved IS NOT NULL"
    ):
        if row["file"] is None:
            problems.append(
                f"project {row['id']}: its last save, revision {row['saved']}, is not in the catalogue"
            )
        else:
            saved.append(row)
    finished: dict[str, list[str]] = {}
    known = {r["id"] for r in db.execute("SELECT id FROM projects")}
    runs = [f for f in sorted((root / "jobs").glob("*/*")) if f.is_dir()]
    for run in runs:
        name = run.relative_to(root)
        try:
            request, report = (json.loads((run / f).read_text()) for f in ("request.json", "solver.json"))
            if run.parent.name not in known or request["project"] != run.parent.name:
                problems.append(f"{name} belongs to no project")
            elif report["state"] not in ENDED:
                problems.append(f"{name} has not ended")
            elif report["state"] == "finished":
                finished.setdefault(run.parent.name, []).append(run.name)
        except (OSError, ValueError, LookupError, TypeError) as e:
            problems.append(f"{name} is incomplete: {e}")

    async def start(project: str, scratch: str) -> Worker:
        return await Worker.start(
            settings.worker,
            Path(scratch) / project,
            settings.worker_memory,
            settings.command_timeout,
            root / "jobs" / project,
        )

    copies = [c for c in sorted((root / "autosave").glob("*.aerocad")) if ".tmp-" not in c.name]
    with tempfile.TemporaryDirectory() as scratch:
        for project, names in finished.items():
            worker = None
            try:
                worker = await start(project, scratch)
                for name in names:
                    params = {"run": name, "maxPoints": 2}
                    found = await worker.request("execute", name="simulation.results", params=params)
                    if not found["finalResults"]["available"]:
                        failing.append(f"simulation {name} has no final results: {found['finalResults']['reasons']}")
            except (WorkerFailed, WorkerLost) as e:
                problems.append(f"simulations of project {project} cannot be read: {e}")
            finally:
                if worker:
                    await worker.stop()
        for copy in copies:
            worker = None
            try:
                worker = await start(copy.name.split(".")[0], scratch)
                await worker.execute("project.open", {"path": str(copy), "recover": True})
            except (WorkerFailed, WorkerLost) as e:
                failing.append(f"the copy of unsaved work {copy.name} does not open: {e}")
            finally:
                if worker:
                    await worker.stop()
        for row in saved:
            worker = None
            try:
                worker = await start(row["project"], scratch)
                path = root / "projects" / row["project"] / row["file"]
                await worker.execute("project.open", {"path": str(path)})
                state = await worker.request("state")
                parts = state["parts"]
                errors = [f for f in state["timeline"]["features"] if f["status"] == "error"]
                failing += [f"project {row['project']}: {f['name']}: {f['error']}" for f in errors]
                found = {"parts": len(parts), "triangles": sum(p["triangles"] for p in parts)}
                expected = json.loads(row["summary"])
                if any(p["kind"] != "imported" for p in parts):
                    expected["triangles"] = found["triangles"]
                if errors and found["parts"] < expected["parts"]:
                    failing.append(
                        f"project {row['project']}: {found['parts']} of {expected['parts']} saved parts are there"
                    )
                elif found != expected:
                    problems.append(f"project {row['project']}: {found}, expected {row['summary']}")
            except (WorkerFailed, WorkerLost) as e:
                problems.append(f"project {row['project']} does not open: {e}")
            finally:
                if worker:
                    await worker.stop()
    projects = db.execute("SELECT count(*) FROM projects").fetchone()[0]
    db.close()
    # No problem of the data: a project may be saved with a step that fails. After a change of the engine
    # it is worth a look all the same.
    return ({"failing": failing} if failing else {}) | {
        "ok": not problems,
        "projects": projects,
        "opened": len(saved),
        "files": len(files),
        "runs": len(runs),
        "copies": len(copies),
        "problems": problems,
    }


def main() -> int:
    if len(sys.argv) != 2:
        print("usage: python -m aerocad_server.verify <data folder>", file=sys.stderr)
        return 2
    result = asyncio.run(verify(Settings.from_env(), Path(sys.argv[1]).resolve()))
    print(json.dumps(result))
    return 0 if result["ok"] else 1


if __name__ == "__main__":
    sys.exit(main())

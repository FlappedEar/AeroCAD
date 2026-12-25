# SPDX-License-Identifier: GPL-3.0-or-later
"""Checks a data folder, such as a restored backup, without starting the server:

    python -m aerocad_server.verify <data folder>

Every revision and upload must be there with its checksum, and the last save of every project must
be in the catalogue and open in the engine with the number of parts and triangles recorded there.
Parts made in the project, such as a fitted surface, get new triangles when it is opened, so with such
parts only their number counts. Where a step fails in this engine its parts are missing: that is told, but
it is no damage. A project that was never saved has nothing to open and is no problem.
"""

import asyncio
import json
import sqlite3
import sys
import tempfile
from pathlib import Path

from .config import Settings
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
    with tempfile.TemporaryDirectory() as scratch:
        for row in saved:
            worker = None
            try:
                worker = await Worker.start(
                    settings.worker,
                    Path(scratch) / row["project"],
                    settings.worker_memory,
                    settings.command_timeout,
                )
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

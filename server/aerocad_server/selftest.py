# SPDX-License-Identifier: GPL-3.0-or-later
"""Checks an installed image end to end with a disposable project:

    python -m aerocad_server.selftest <scan.stl>

Import, rename, save, reopen in a fresh worker and compare, through the same code the browser
uses. Works in a temporary folder and never touches the data folder.
"""

import asyncio
import hashlib
import json
import shutil
import sys
import tempfile
from dataclasses import replace
from pathlib import Path

from .actions import Import, Rename
from .config import Settings
from .sessions import Sessions
from .store import Store, new_id


async def run(settings: Settings, scan: Path) -> dict:
    store = Store(settings.data)
    sessions = Sessions(settings, store)
    try:
        project = store.create_project("Self-test")
        upload = settings.data / "uploads" / new_id()
        shutil.copyfile(scan, upload)
        digest = hashlib.sha256(scan.read_bytes()).hexdigest()
        asset = store.add_asset(project, upload, scan.name, scan.stat().st_size, digest)
        await sessions.run(project, Import(action="import", asset=asset["id"]), 0, new_id())
        part = (await sessions.get(project))["parts"][0]
        await sessions.run(project, Rename(action="rename", part=part["id"], name="Checked"), 1, new_id())
        before = await sessions.save(project, 2)
        await sessions.close()

        after = await sessions.get(project)
        for key in ("revision", "parts", "bounds"):
            if after[key] != before[key]:
                raise RuntimeError(f"{key} changed after reopening: {before[key]} -> {after[key]}")
        _, layout, payload = await sessions.mesh(project, part["id"], after["revision"], 0, "")
        if layout["triangleCount"] != part["triangles"] or not payload:
            raise RuntimeError("the mesh does not match the part")
        return {
            "ok": True,
            "triangles": part["triangles"],
            "bounds": after["bounds"],
            "build": settings.build,
        }
    finally:
        await sessions.close()
        store.close()


def main() -> int:
    if len(sys.argv) != 2:
        print("usage: python -m aerocad_server.selftest <scan.stl>", file=sys.stderr)
        return 2
    with tempfile.TemporaryDirectory(prefix="aerocad-selftest-") as folder:
        settings = replace(Settings.from_env(), data=Path(folder), require_marker=False, min_free=0)
        print(json.dumps(asyncio.run(run(settings, Path(sys.argv[1])))))
    return 0


if __name__ == "__main__":
    sys.exit(main())

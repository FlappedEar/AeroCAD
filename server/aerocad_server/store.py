# SPDX-License-Identifier: GPL-3.0-or-later
"""The data folder: a SQLite catalogue plus immutable project revisions and uploaded files.

    catalogue.sqlite                      projects, revisions, assets, requests, logins
    projects/<id>/<revision>-<tag>.aerocad   saved revisions, never changed after the save
    assets/<id>/<file name>               uploaded originals
    uploads/                              unfinished uploads, emptied at start
    orphans/                              revision files a crash left without a catalogue entry

A file is written and flushed before the catalogue points to it, so the catalogue never refers
to something incomplete. SQLite calls are short and run on the event loop.
"""

import hashlib
import json
import logging
import os
import re
import secrets
import shutil
import sqlite3
import time
from contextlib import contextmanager
from pathlib import Path

from .errors import ApiError, not_found

log = logging.getLogger("aerocad.store")

FORMAT = 1
MARKER = ".aerocad-data"
_ID = re.compile(r"[a-z0-9]{20}")

# projects.revision is the latest revision handed out, projects.saved the revision the user saved
# last. projects.clean is the revision whose content is the saved file: revision != clean means
# changes that existed only in a session.
_SCHEMA = """
CREATE TABLE projects(
  id TEXT PRIMARY KEY, name TEXT NOT NULL, created REAL NOT NULL, modified REAL NOT NULL,
  revision INTEGER NOT NULL DEFAULT 0, saved INTEGER, clean INTEGER NOT NULL DEFAULT 0);
CREATE TABLE revisions(
  project TEXT NOT NULL REFERENCES projects(id), revision INTEGER NOT NULL, file TEXT NOT NULL,
  bytes INTEGER NOT NULL, sha256 TEXT NOT NULL, saved_at REAL NOT NULL, summary TEXT NOT NULL,
  PRIMARY KEY(project, revision));
CREATE TABLE assets(
  id TEXT PRIMARY KEY, project TEXT NOT NULL REFERENCES projects(id), name TEXT NOT NULL,
  bytes INTEGER NOT NULL, sha256 TEXT NOT NULL, created REAL NOT NULL);
CREATE TABLE requests(
  project TEXT NOT NULL REFERENCES projects(id), request TEXT NOT NULL, payload TEXT NOT NULL,
  revision INTEGER NOT NULL, answer TEXT NOT NULL, created REAL NOT NULL,
  PRIMARY KEY(project, request));
CREATE TABLE logins(token TEXT PRIMARY KEY, expires REAL NOT NULL);
"""


def new_id() -> str:
    return secrets.token_hex(10)


def fsync_dir(path: Path) -> None:
    fd = os.open(path, os.O_RDONLY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def file_digest(path: Path) -> str:
    with path.open("rb") as f:
        return hashlib.file_digest(f, "sha256").hexdigest()


def copy_revision(path: Path) -> int:
    return int(path.name.split(".")[1])


class Store:
    def __init__(self, root: Path, require_marker: bool = False):
        self.root = root
        if require_marker and not (root / MARKER).is_file():
            raise RuntimeError(f"{root} has no {MARKER}: the data disk is not mounted or not installed")
        for name in ("projects", "assets", "uploads", "orphans", "autosave"):
            (root / name).mkdir(parents=True, exist_ok=True)
        # Used only on the event loop, which may run in another thread than this constructor.
        self.db = sqlite3.connect(root / "catalogue.sqlite", isolation_level=None, check_same_thread=False)
        self.db.row_factory = sqlite3.Row
        for pragma in ("journal_mode=WAL", "synchronous=FULL", "foreign_keys=ON", "busy_timeout=5000"):
            self.db.execute(f"PRAGMA {pragma}")
        version = self.db.execute("PRAGMA user_version").fetchone()[0]
        if version > FORMAT:
            raise RuntimeError(f"The catalogue has format {version}; this server reads up to {FORMAT}")
        if version == 0:
            self.db.executescript(f"BEGIN; {_SCHEMA} PRAGMA user_version={FORMAT}; COMMIT;")
        self._reconcile()

    def close(self) -> None:
        self.db.close()

    @contextmanager
    def transaction(self):
        self.db.execute("BEGIN IMMEDIATE")
        try:
            yield self.db
            self.db.execute("COMMIT")
        except BaseException:
            if self.db.in_transaction:
                self.db.execute("ROLLBACK")
            raise

    def _reconcile(self) -> None:
        unfinished = (self.root / "autosave").glob("*.tmp-*")
        for leftover in [*(self.root / "uploads").iterdir(), *unfinished]:
            self.discard(leftover)
        known = {(r["project"], r["file"]) for r in self.db.execute("SELECT project, file FROM revisions")}
        for path in (self.root / "projects").glob("*/*"):
            if (path.parent.name, path.name) in known:
                continue
            if ".tmp-" in path.name:
                self.discard(path)  # an interrupted atomic write of the engine
                continue
            try:
                path.rename(self.root / "orphans" / f"{path.parent.name}-{path.name}")
                log.warning("Revision file without a catalogue entry moved to orphans: %s", path.name)
            except OSError as e:
                log.warning("Cannot move %s, which has no catalogue entry, to orphans: %s", path.name, e)
        for project, file in known:
            if not (self.root / "projects" / project / file).is_file():
                log.error("Missing revision file %s of project %s", file, project)
        # A backup may have left out the empty folder of a project without a save.
        for r in self.db.execute("SELECT id FROM projects"):
            (self.root / "projects" / r["id"]).mkdir(exist_ok=True)
        assets = {r["id"] for r in self.db.execute("SELECT id FROM assets")}
        for path in (self.root / "assets").iterdir():
            if path.name in assets:
                continue
            # An upload that was never acknowledged, or the original of one that the catalogue lost.
            try:
                if path.is_dir() and not any(path.iterdir()):
                    path.rmdir()
                else:
                    path.rename(self.root / "orphans" / f"asset-{path.name}")
                    log.warning("Upload without a catalogue entry moved to orphans: %s", path.name)
            except OSError as e:
                log.warning("Cannot move the upload %s, which has no catalogue entry: %s", path.name, e)

    # --- space ---------------------------------------------------------------------------

    def free(self) -> int:
        return shutil.disk_usage(self.root).free

    def require_space(self, extra: int, floor: int) -> None:
        if self.free() - extra < floor:
            raise ApiError(507, "storage_full", "Not enough free space on the server for this operation")

    # --- projects ------------------------------------------------------------------------

    def create_project(self, name: str) -> str:
        project = new_id()
        now = time.time()
        (self.root / "projects" / project).mkdir()
        fsync_dir(self.root / "projects")
        self.db.execute(
            "INSERT INTO projects(id, name, created, modified) VALUES(?,?,?,?)", (project, name, now, now)
        )
        return project

    def drop_project(self, project: str) -> None:
        """One that could not be opened after it was created, so nothing was ever stored in it."""
        self.db.execute("DELETE FROM projects WHERE id = ?", (project,))
        try:
            (self.root / "projects" / project).rmdir()
        except OSError as e:
            log.warning("Cannot delete the folder of project %s: %s", project, e)

    def projects(self) -> list[dict]:
        rows = self.db.execute(
            "SELECT p.id, p.name, p.modified, p.revision, p.saved, r.saved_at, r.summary FROM projects p "
            "LEFT JOIN revisions r ON r.project = p.id AND r.revision = p.saved ORDER BY p.modified DESC"
        )
        return [
            {
                "id": r["id"],
                "name": r["name"],
                "modified": r["modified"],
                "savedRevision": r["saved"],
                "savedAt": r["saved_at"],
                **(json.loads(r["summary"]) if r["summary"] else {"parts": 0, "triangles": 0}),
            }
            for r in rows
        ]

    def project(self, project: str) -> sqlite3.Row:
        row = None
        if _ID.fullmatch(project):
            row = self.db.execute("SELECT * FROM projects WHERE id = ?", (project,)).fetchone()
        if row is None:
            raise not_found("Project")
        return row

    def revision(self, project: str, revision: int) -> sqlite3.Row:
        return self.db.execute(
            "SELECT * FROM revisions WHERE project = ? AND revision = ?", (project, revision)
        ).fetchone()

    def revision_path(self, project: str, file: str) -> Path:
        return self.root / "projects" / project / file

    def new_revision_path(self, project: str, revision: int) -> Path:
        return self.revision_path(project, f"{revision:08d}-{secrets.token_hex(4)}.aerocad")

    def commit_save(
        self, project: str, revision: int, path: Path, digest: str, summary: dict, keep: int
    ) -> float:
        """Makes `path` the saved state and drops old revisions beyond `keep`. An error means that
        the previous save still counts; once the catalogue has `path`, nothing here fails.
        Returns the time of the save."""
        now = time.time()
        with self.transaction() as db:
            # Saving again without a change replaces the entry; the old file is dropped below.
            old = [
                r["file"]
                for r in db.execute(
                    "SELECT file FROM revisions WHERE project = ? AND revision = ?", (project, revision)
                )
            ]
            db.execute(
                "INSERT OR REPLACE INTO revisions VALUES(?,?,?,?,?,?,?)",
                (project, revision, path.name, path.stat().st_size, digest, now, json.dumps(summary)),
            )
            db.execute(
                "UPDATE projects SET revision = ?, saved = ?, clean = ?, modified = ? WHERE id = ?",
                (revision, revision, revision, now, project),
            )
            for r in db.execute(
                "SELECT revision, file FROM revisions WHERE project = ? ORDER BY revision DESC LIMIT -1 OFFSET ?",
                (project, keep),
            ).fetchall():
                db.execute(
                    "DELETE FROM revisions WHERE project = ? AND revision = ?", (project, r["revision"])
                )
                old.append(r["file"])
        for file in old:
            self.discard(self.revision_path(project, file))
        return now

    def discard(self, path: Path) -> None:
        """Deletes a file the catalogue does not know. A failure costs space, never a save: the next
        start moves the file to orphans."""
        try:
            path.unlink(missing_ok=True)
        except OSError as e:
            log.warning("Cannot delete %s, which is no longer needed: %s", path.name, e)

    # --- copies of unsaved changes ---------------------------------------------------------
    # Only files: `<project>.<revision>.copy.aerocad` belongs to the open session, and becomes
    # `….recovery.aerocad` when that ended without a save. The catalogue does not know them.

    def copy_path(self, project: str, revision: int) -> Path:
        return self.root / "autosave" / f"{project}.{revision:08d}.copy.aerocad"

    def last_copy(self, project: str) -> int:
        copies = (self.root / "autosave").glob(f"{project}.*.copy.aerocad")
        return max(map(copy_revision, copies), default=0)

    def drop_copies(self, project: str, *but: Path) -> None:
        for path in (self.root / "autosave").glob(f"{project}.*.copy.aerocad"):
            if path not in but:
                self.discard(path)

    def recoveries(self, project: str, saved: int | None, lost: bool) -> list[Path]:
        """What can be recovered, oldest first, at the start of a session. `lost`: the one before
        ended with unsaved changes. A copy that a later save already contains is dropped."""
        for path in (self.root / "autosave").glob(f"{project}.*.copy.aerocad"):
            if lost and copy_revision(path) > (saved or 0):
                path.rename(path.with_name(path.name.replace(".copy.", ".recovery.")))
        self.drop_copies(project)
        fsync_dir(self.root / "autosave")
        return sorted((self.root / "autosave").glob(f"{project}.*.recovery.aerocad"))

    def set_revision(self, project: str, revision: int) -> None:
        self.db.execute(
            "UPDATE projects SET revision = ?, modified = ? WHERE id = ?", (revision, time.time(), project)
        )

    def start_after_loss(self, project: str, last: int) -> int:
        """The session holding unsaved changes is gone. The saved content continues under a new
        revision, so a tab that still shows the lost changes gets a conflict, and a repeated
        request is not answered as if its change existed. `last` is the highest revision seen."""
        with self.transaction() as db:
            row = db.execute("SELECT clean FROM projects WHERE id = ?", (project,)).fetchone()
            revision = last + 1
            db.execute("DELETE FROM requests WHERE project = ? AND revision > ?", (project, row["clean"]))
            db.execute(
                "UPDATE projects SET revision = ?, clean = ? WHERE id = ?", (revision, revision, project)
            )
        return revision

    # --- repeated requests ---------------------------------------------------------------

    def answered(self, project: str, request: str, payload: str) -> dict | None:
        row = self.db.execute(
            "SELECT payload, answer FROM requests WHERE project = ? AND request = ?", (project, request)
        ).fetchone()
        if row is None:
            return None
        if row["payload"] != payload:
            raise ApiError(422, "request_reused", "This request ID was already used for something else")
        return json.loads(row["answer"])

    def record_answer(self, project: str, request: str, payload: str, revision: int, answer: dict) -> None:
        with self.transaction() as db:
            db.execute(
                "INSERT INTO requests VALUES(?,?,?,?,?,?)",
                (project, request, payload, revision, json.dumps(answer), time.time()),
            )
            db.execute(
                "DELETE FROM requests WHERE project = ? AND rowid NOT IN "
                "(SELECT rowid FROM requests WHERE project = ? ORDER BY rowid DESC LIMIT 200)",
                (project, project),
            )

    # --- assets --------------------------------------------------------------------------

    def add_asset(self, project: str, upload: Path, name: str, size: int, digest: str) -> dict:
        asset = new_id()
        folder = self.root / "assets" / asset
        folder.mkdir()
        upload.rename(folder / name)
        fsync_dir(folder)
        fsync_dir(folder.parent)
        self.db.execute(
            "INSERT INTO assets VALUES(?,?,?,?,?,?)", (asset, project, name, size, digest, time.time())
        )
        return {"id": asset, "name": name, "bytes": size, "sha256": digest}

    def drop_asset(self, asset: str) -> None:
        """An upload that became no part of its project."""
        self.db.execute("DELETE FROM assets WHERE id = ?", (asset,))
        shutil.rmtree(self.root / "assets" / asset, ignore_errors=True)

    def asset_path(self, project: str, asset: str) -> Path:
        row = self.db.execute(
            "SELECT name FROM assets WHERE id = ? AND project = ?", (asset, project)
        ).fetchone()
        if row is None:
            raise not_found("Uploaded file")
        return self.root / "assets" / asset / row["name"]

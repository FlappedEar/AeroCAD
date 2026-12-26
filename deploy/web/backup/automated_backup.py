# SPDX-License-Identifier: GPL-3.0-or-later
"""Scheduled backups of the configured staging repository. See docs/web/automated-backup.md."""

import argparse
import contextlib
import copy
import errno
import io
import json
import os
import re
import shutil
import sqlite3
import stat
import subprocess
import sys
import tempfile
import time
from datetime import UTC, datetime
from pathlib import Path

if __name__ == "__main__":
    # Python -I excludes the script directory. Only the installed, root-owned copy is used.
    sys.path.insert(0, str(Path(__file__).parent))

from aerocad_release import MARKER, PROJECT, UID, Problem, Staging, need, write
from aerocad_release import RESERVE as BESIDE_A_RESTORE

ROOT = Path("/srv/apps") / PROJECT
STATE = Path("/var/lib/aerocad-backup")
RESERVE = 2 * 1024**3
LIMITS = {"backup": 36 * 3600, "restore-check": 8 * 86400}
SCOPE = ("--host", PROJECT, "--tag", PROJECT)
POLICY = ("--group-by", "host", "--keep-daily", "7", "--keep-weekly", "4", "--keep-monthly", "12")


def now():
    return datetime.now(UTC).isoformat(timespec="seconds")


def trusted(path: Path):
    """Privileged inputs (including rclone's executable options) must be controlled by root."""
    need(path.is_absolute() and ".." not in path.parts, "Unsafe path")
    for item in (*reversed(path.parents), path):
        info = item.lstat()
        safe = info.st_uid == 0 and not info.st_mode & 0o022 and not stat.S_ISLNK(info.st_mode)
        need(safe, f"Unsafe path: only root may be able to change {item}")


def configured(staging):
    """Fail closed before entering Staging.restic, which can otherwise initialise a repository."""
    settings = staging.config / "backup.json"
    key = staging.config / "restic.key"
    trusted(settings)
    trusted(key)
    need(key.is_file() and key.stat().st_size and not key.stat().st_mode & 0o077, "Invalid key")
    config = json.loads(settings.read_text())
    need(re.fullmatch("[0-9a-f]{64}", config["id"] or ""), "Uninitialised repository")
    need(isinstance(config["repository"], str) and config["repository"], "Missing repository")
    if config["rclone"]:
        rclone = Path(config["rclone"])
        trusted(rclone)
        need(rclone.is_file(), "Missing rclone configuration")
    elif config["repository"].startswith("rclone:"):
        raise Problem("Missing rclone configuration")
    return config["id"]


def read_record(path):
    if not path.exists():
        return {"lastSuccess": None}
    return json.loads(path.read_text())


def status(directory, repository, at):
    """Local receipts stay readable even while the NAS is offline."""
    report = {"ok": True, "at": at}
    for action, limit in LIMITS.items():
        record = read_record(directory / f"{action}.json")
        success = record["lastSuccess"]
        age = None
        health = "missing"
        if success:
            stamp = success["snapshotTime" if action == "backup" else "finished"]
            age = int((datetime.fromisoformat(at) - datetime.fromisoformat(stamp)).total_seconds())
            health = "fresh" if 0 <= age <= limit else "stale"
            if success["repositoryId"] != repository:
                health = "repository_changed"
        report[action] = record | {"ageSeconds": age, "limitSeconds": limit, "health": health}
        if health != "fresh" or record.get("result") != "ok":
            report["ok"] = False
    return report


def space(folder, size, reserve=RESERVE):
    if shutil.disk_usage(folder).free < size + reserve:
        raise OSError(errno.ENOSPC, "Insufficient free space")


def failure(exc, phase):
    # The release tool embeds stderr in Problem. Never log paths, credentials or remote output.
    if isinstance(exc, subprocess.TimeoutExpired):
        return "timeout"
    if getattr(exc, "errno", None) in (errno.ENOSPC, errno.EDQUOT) or any(
        text in str(exc).lower() for text in ("no space left", "disk full", "quota exceeded")
    ):
        return "insufficient_space"
    if phase == "lock" and isinstance(exc, Problem):
        return "release_busy"
    return phase + "_failed"


class Run:
    def __init__(self, root, directory):
        self.root = root
        self.directory = directory

    def backup(self, staging, restic):
        self.phase = "snapshot"
        snapshots = staging.root / "snapshots"
        trusted(snapshots)
        space(snapshots, (staging.data / "catalogue.sqlite").stat().st_size)
        # snapshot() also rotates local rollback copies under root/snapshots. Give it a private
        # destination on the same filesystem while retaining the original data and state_file.
        with tempfile.TemporaryDirectory(prefix=".backup-", dir=snapshots) as scratch:
            source = copy.copy(staging)
            source.root = Path(scratch)
            (source.root / "snapshots").mkdir()
            folder = source.snapshot()
            self.phase = "upload"
            output = restic("backup", "--json", *SCOPE, ".", cwd=folder)
        summary = json.loads(output.splitlines()[-1])
        need(summary["message_type"] == "summary", "No backup summary")
        snapshot = summary["snapshot_id"]
        need(re.fullmatch("[0-9a-f]{64}", snapshot), "Missing snapshot ID")
        self.attempt["attemptedSnapshotId"] = snapshot
        self.phase = "repository_check"
        restic("check", "--read-data-subset", "10%")
        [stored] = json.loads(restic("snapshots", "--json", snapshot))
        need(stored["id"] == snapshot, "Snapshot not found")
        return {
            "snapshotId": snapshot,
            "snapshotTime": stored["time"],
            "bytes": summary["total_bytes_processed"],
        }

    def restore(self, staging, restic):
        self.phase = "snapshot_lookup"
        snapshots = json.loads(restic("snapshots", "--json", *SCOPE))
        need(snapshots, "No staging snapshot")
        latest = max(snapshots, key=lambda s: datetime.fromisoformat(s["time"]))
        snapshot = latest["id"]
        need(re.fullmatch("[0-9a-f]{64}", snapshot), "Invalid snapshot ID")
        self.attempt["attemptedSnapshotId"] = snapshot
        size = json.loads(restic("stats", "--json", "--mode", "restore-size", snapshot))["total_size"]
        checks = staging.root / "checks"
        trusted(checks)
        space(checks, size, BESIDE_A_RESTORE)
        self.phase = "image"
        release = staging.release(staging.state["current"])
        staging.check_image(release)
        self.phase = "restore"
        folder = Path(tempfile.mkdtemp(prefix="weekly-", dir=checks))
        self.attempt["checkFolder"] = folder.name
        restic("restore", snapshot, "--target", folder, "--verify")
        self.phase = "verification"
        for path in [folder, *folder.rglob("*")]:
            need(not path.is_symlink(), "Unexpected link in backup")
            os.chown(path, UID, UID, follow_symlinks=False)
        need((folder / MARKER).is_file(), "Missing data marker")
        staging.need_opened_by(release, folder)
        self.phase = "cleanup"
        shutil.rmtree(folder)
        del self.attempt["checkFolder"]
        return {"snapshotId": snapshot, "snapshotTime": latest["time"], "bytes": size}

    def run(self, action):
        with contextlib.ExitStack() as locks:
            return self.execute(action, locks)

    def execute(self, action, locks):
        self.attempt = {"action": action, "started": now()}
        record = None
        try:
            self.phase = "configuration"
            trusted(self.root)
            need(action in (*LIMITS, "status", "retention-dry-run"), "Unknown action")
            staging = Staging(self.root)
            if action == "status":
                return status(self.directory, configured(staging), now())

            self.phase = "lock"
            locks.enter_context(staging.lock())
            if action in LIMITS:
                self.phase = "state"
                record = self.directory / f"{action}.json"
                self.attempt["lastSuccess"] = read_record(record)["lastSuccess"]
                write(record, json.dumps(self.attempt | {"result": "incomplete"}))
            self.phase = "configuration"
            need(staging.state["current"] and (staging.data / MARKER).is_file(), "Missing staging data")
            repository = configured(staging)
            self.phase = "repository"
            with staging.restic() as restic:
                if action == "retention-dry-run":
                    self.phase = "retention"
                    groups = json.loads(restic("forget", "--dry-run", "--json", *SCOPE, *POLICY))
                    return {
                        "ok": True,
                        "dryRun": True,
                        "policy": POLICY,
                        "keep": sum(len(g["keep"] or []) for g in groups),
                        "wouldRemove": [s["id"] for g in groups for s in g["remove"] or []],
                    }
                details = (
                    self.backup(staging, restic) if action == "backup" else self.restore(staging, restic)
                )
            self.phase = "state"
            success = details | {
                "repositoryId": repository,
                "finished": now(),
                "commit": staging.known["current"],
            }
            del self.attempt["attemptedSnapshotId"]
            result = self.attempt | {"lastSuccess": success, "result": "ok"}
            write(record, json.dumps(result))
            return result | {"ok": True}
        except (
            OSError,
            sqlite3.Error,
            subprocess.TimeoutExpired,
            Problem,
            ValueError,
            LookupError,
            TypeError,
            AttributeError,
        ) as exc:
            result = self.attempt | {
                "result": "failed",
                "error": failure(exc, self.phase),
                "phase": self.phase,
            }
            if record and self.phase != "state":
                try:
                    write(record, json.dumps(result))
                except OSError:
                    result["stateWriteFailed"] = True
            return result | {"ok": False}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=[*LIMITS, "status", "retention-dry-run"])
    parser.add_argument("--scheduled", action="store_true", help="retry transient preflight failures")
    args = parser.parse_args()
    os.umask(0o077)
    attempts = 3 if args.scheduled and args.action in LIMITS else 1
    for attempt in range(attempts):
        if attempt:
            # Run.run has exited its lock context. A release can proceed during backoff.
            time.sleep(15 * 60)
        with contextlib.redirect_stdout(io.StringIO()):
            result = Run(ROOT, STATE).run(args.action)
        print(json.dumps(result, sort_keys=True), flush=True)
        if result["ok"]:
            return 0
        error = result.get("error")
        if args.action not in LIMITS or not (
            error in ("release_busy", "repository_failed")
            or (error == "timeout" and result["phase"] == "repository")
        ):
            return 1
    return 75


if __name__ == "__main__":
    sys.exit(main())

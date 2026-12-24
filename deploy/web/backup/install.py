# SPDX-License-Identifier: GPL-3.0-or-later
"""Run from a reviewed root-owned archive. See docs/web/automated-backup.md."""

import argparse
import os
import stat
import subprocess
import sys
import tempfile
from pathlib import Path

SOURCE = Path(__file__).absolute().parent
PROGRAM = Path("/usr/local/lib/aerocad-backup")
SYSTEM = Path("/etc/systemd/system")
TIMERS = ("aerocad-backup.timer", "aerocad-restore-check.timer", "aerocad-backup-status.timer")
UNITS = ("aerocad-backup@.service", *TIMERS)
SCRIPTS = ("aerocad_release.py", "automated_backup.py")
MARK = b"# Managed by AeroCAD backup\n"


def protected(path):
    info = path.lstat()
    if info.st_uid != 0 or info.st_mode & 0o022 or stat.S_ISLNK(info.st_mode):
        raise ValueError(f"Unsafe owner, permissions or link at {path}")


def directory(path, create=False):
    for part in (*reversed(path.parents), path):
        if create:
            part.mkdir(mode=0o755, exist_ok=True)
        if not part.exists() and not part.is_symlink() and not create:
            return
        protected(part)
        if not part.is_dir():
            raise ValueError(f"Not a directory at {part}")


def put(path, data):
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as draft:
        draft.write(data)
        os.fchmod(draft.fileno(), 0o644)
    os.replace(draft.name, path)


def control(*args):
    return subprocess.run(["/usr/bin/systemctl", *args], check=True, stdout=subprocess.PIPE, text=True).stdout


def setup(action):
    install = action == "install"
    directory(SYSTEM)
    directory(PROGRAM, create=install)
    targets = [PROGRAM / name for name in SCRIPTS] + [SYSTEM / name for name in UNITS]
    for path in targets:
        if path.exists() or path.is_symlink():
            protected(path)
            if not path.is_file() or MARK not in path.read_bytes().splitlines(keepends=True)[:3]:
                raise ValueError(f"Refusing to replace or remove an unmanaged file at {path}")

    if not install:
        timers = [name for name in TIMERS if (SYSTEM / name).exists()]
        if timers:
            control("disable", "--now", *timers)
    if (SYSTEM / UNITS[0]).exists():
        for job in ("backup", "restore-check", "status"):
            state = control("show", "-p", "ActiveState", "--value", f"aerocad-backup@{job}.service")
            if state.strip() not in ("inactive", "failed"):
                raise ValueError(f"Wait for {job} to finish and try again")

    if install:
        directory(SOURCE)
        files = {}
        for path in targets:
            source = (SOURCE.parent if path.name == "aerocad_release.py" else SOURCE) / path.name
            protected(source)
            files[path] = (MARK if path.parent == PROGRAM else b"") + source.read_bytes()
        for path, data in files.items():
            put(path, data)
        control("daemon-reload")
        control("enable", "--now", *TIMERS)
    else:
        for path in targets:
            path.unlink(missing_ok=True)
        if PROGRAM.exists() and not any(PROGRAM.iterdir()):
            PROGRAM.rmdir()
        control("daemon-reload")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=("install", "uninstall"))
    args = parser.parse_args()
    if os.geteuid() != 0:
        sys.exit("Run as root")
    os.umask(0o022)
    try:
        setup(args.action)
    except (OSError, ValueError, subprocess.CalledProcessError) as exc:
        sys.exit(str(exc))

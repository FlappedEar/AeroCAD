# SPDX-License-Identifier: GPL-3.0-or-later
"""The script of a prepared package, with stand-ins for sudo and for the tools that it starts."""

import hashlib
import json
import os
import shutil
import subprocess
from pathlib import Path

import pytest

SCRIPT = Path(__file__).resolve().parents[2] / "deploy/web/install.sh"
OLD, NEW = "a" * 40, "b" * 40


@pytest.fixture
def package(tmp_path):
    folder, tools = tmp_path / "package", tmp_path / "bin"
    for path in (folder / "https", folder / "backup", tools, tmp_path / "staging"):
        path.mkdir(parents=True)
    (tmp_path / "staging/state.json").write_text(json.dumps({"current": OLD}))
    (folder / "manifest.json").write_text(json.dumps({"commit": NEW}))
    (folder / "receipt.json").write_text(json.dumps({"previous": OLD}))
    for name in ("aerocad_release.py", "https/aerocad_https.py", "backup/install.py"):
        (folder / name).write_text("raise SystemExit('only sudo starts this')\n")
    shutil.copy(SCRIPT, folder / "install")
    files = sorted(p for p in folder.rglob("*") if p.is_file())
    sums = (f"{hashlib.sha256(p.read_bytes()).hexdigest()}  {p.relative_to(folder)}\n" for p in files)
    (folder / "SHA256SUMS").write_text("".join(sums))
    (tools / "sudo").write_text(f"""#!/bin/sh
[ "$1" = sh ] && set -- "the script for the backups"
echo "$*" >> {tmp_path}/calls
case "$*" in *"$FAIL"*) exit 3 ;; esac
""")
    (tools / "sudo").chmod(0o755)

    def run(*args, fail="nothing"):
        env = {"PATH": f"{tools}:{os.environ['PATH']}", "AEROCAD_ROOT": str(tmp_path / "staging"), "FAIL": fail}
        (tmp_path / "calls").write_text("")
        done = subprocess.run(["sh", folder / "install", *args], env=env, capture_output=True, text=True)
        return done, (tmp_path / "calls").read_text().splitlines()

    run.folder, run.state = folder, tmp_path / "staging/state.json"
    return run


UPDATE = f"python3 -I ./aerocad_release.py update . --previous {OLD}"
HTTPS = "python3 -I ./https/aerocad_https.py install"
BACKUPS = "the script for the backups"


def test_everything_is_installed_in_order(package):
    done, calls = package("--all")
    assert done.returncode == 0, done.stderr
    assert calls == [UPDATE, HTTPS, BACKUPS]


def test_the_first_failure_ends_it(package):
    done, calls = package("--all", fail="aerocad_https.py")
    assert done.returncode != 0
    assert calls == [UPDATE, HTTPS]


def test_what_is_installed_is_not_updated_again(package):
    package.state.write_text(json.dumps({"current": NEW}))
    done, calls = package("--all")
    assert (done.returncode, calls) == (0, [HTTPS, BACKUPS])
    assert "is installed already" in done.stdout


@pytest.mark.parametrize("name", ["aerocad_release.py", "https/aerocad_https.py", "receipt.json", "install"])
def test_a_changed_package_installs_nothing(package, name):
    with (package.folder / name).open("a") as file:
        file.write("\n# changed\n")
    done, calls = package("--all")
    assert done.returncode != 0
    assert calls == []


def test_without_a_step_it_explains_itself(package):
    done, calls = package()
    assert (done.returncode, calls) == (2, [])
    assert "install --backups" in done.stderr
    assert package("--verify")[1] == []

# SPDX-License-Identifier: GPL-3.0-or-later
"""The release tool on a folder of its own. Docker is a stand-in that knows one container; copies
of the data are checked by the real verify and the real engine."""

import contextlib
import importlib.util
import itertools
import json
import os
import shutil
import sqlite3
import sys
import textwrap
from pathlib import Path

import pytest
from conftest import REPO

import aerocad_server

spec = importlib.util.spec_from_file_location("aerocad_release", REPO / "deploy/web/aerocad_release.py")
tool = importlib.util.module_from_spec(spec)
spec.loader.exec_module(tool)

ONE, TWO = "1" * 40, "2" * 40
SERVER = str(Path(aerocad_server.__file__).parents[1])

DOCKER = """\
#!{python}
import json, os, subprocess, sys
from pathlib import Path

here = Path(__file__).parent
container, args = here / "container.json", sys.argv[1:]
with (here / "calls").open("a") as f:
    f.write(json.dumps(args) + "\\n")
if args[0] == "compose":
    commit = os.environ["AEROCAD_IMAGE"].split(":")[1]
    settings = {{k: os.environ["AEROCAD_" + k] for k in ("ADDRESS", "PORT", "LOGIN")}}
    if "down" in args:
        container.unlink(missing_ok=True)
    elif "up" in args:
        broken = json.loads((here / "broken").read_text()) if (here / "broken").exists() else []
        up = not ({{commit, *settings.values()}} & set(broken))
        container.write_text(json.dumps({{"commit": commit, "up": up, **settings}}))
        if not up:
            sys.exit("the container is unhealthy")
        sys.path.insert(0, {server!r})
        from aerocad_server.store import Store
        Store(Path(os.environ["AEROCAD_ROOT"]) / "data").close()
elif args[:2] == ["container", "inspect"]:
    if not container.exists():
        sys.exit(1)
    c = json.loads(container.read_text())
    print(json.dumps([{{
        "Id": "ours", "Name": "/ours", "Image": "id-" + c["commit"], "RestartCount": 0,
        "State": {{"Status": "running", "Health": {{"Status": "healthy" if c["up"] else "unhealthy"}}}},
        "Config": {{"Labels": {{"com.docker.compose.project": "aerocad-staging",
                              "org.opencontainers.image.revision": c["commit"]}}}},
        "HostConfig": {{"PortBindings": {{"8796/tcp": [{{"HostIp": c["ADDRESS"], "HostPort": c["PORT"]}}]}}}},
    }}]))
elif args[:2] == ["image", "inspect"]:
    commit = args[2].split(":")[1]
    print(json.dumps([{{"Id": "id-" + commit, "Architecture": "amd64", "RootFS": {{"Layers": [commit]}}}}]))
elif args[0] == "run" and "aerocad_server.selftest" in args:
    print(json.dumps({{"ok": True}}))
elif args[0] == "run" and "aerocad_server.verify" in args:
    source = next(a for a in args if a.startswith("type=bind")).split("source=")[1].split(",")[0]
    sys.exit(subprocess.call([sys.executable, "-m", "aerocad_server.verify", source]))
"""


@pytest.fixture
def docker(tmp_path, monkeypatch, settings):
    folder = tmp_path / "bin"
    folder.mkdir()
    script = folder / "docker"
    script.write_text(textwrap.dedent(DOCKER).format(python=sys.executable, server=SERVER))
    script.chmod(0o755)
    monkeypatch.setenv("PATH", f"{folder}:{os.environ['PATH']}")
    monkeypatch.setenv("AEROCAD_WORKER", str(settings.worker))
    monkeypatch.setenv("AEROCAD_LOGIN", "0")
    monkeypatch.setenv("PYTHONPATH", SERVER)
    # What needs root or a server; rehearsed in a virtual machine (docs/web/deployment.md).
    monkeypatch.setattr(tool.os, "chown", lambda *args: None)
    # Snapshots are named after the second they are made in; the tests are faster than that.
    clock = itertools.count(1)
    monkeypatch.setattr(tool.time, "strftime", lambda _: f"2{next(clock):014}")
    monkeypatch.setattr(tool.Staging, "preflight", lambda self, release: None)
    monkeypatch.setattr(
        tool.Staging, "answers", lambda self: json.loads((folder / "container.json").read_text())["up"]
    )
    return folder


@pytest.fixture
def root(tmp_path):
    return (tmp_path / "staging").resolve()


@pytest.fixture
def deploy(tmp_path, root, docker):
    def _deploy(commit, layers=None, **choices):
        bundle = tmp_path / f"bundle-{commit[:1]}"
        bundle.mkdir(exist_ok=True)
        manifest = {"commit": commit, "layers": layers or [commit], "catalogueFormat": 1, "projectFormat": 1}
        (bundle / "manifest.json").write_text(json.dumps(manifest))
        (bundle / "compose.yaml").write_text("")
        staging = tool.Staging(root)
        for name, value in {"login": False, **choices}.items():
            setattr(staging, name, value)
        staging.deploy(bundle, [])
        return staging

    return _deploy


def running(docker):
    c = json.loads((docker / "container.json").read_text())
    return c["commit"], c["ADDRESS"], c["PORT"], c["LOGIN"], c["up"]


@pytest.mark.parametrize("change", [{"address": "10.0.0.2"}, {"port": 8797}, {"login": True}])
def test_settings_that_do_not_start_leave_the_former_ones_running(docker, deploy, root, change, monkeypatch):
    monkeypatch.setattr(tool.Staging, "ensure_password", lambda *args, **kwargs: None)
    deploy(ONE, address="10.0.0.1")
    before, state = running(docker), (root / "state.json").read_text()
    assert before == (ONE, "10.0.0.1", "8796", "0", True)
    [value] = change.values()
    (docker / "broken").write_text(json.dumps(["1" if value is True else str(value)]))
    with pytest.raises(tool.Problem, match=r"1111111 runs again at http://10\.0\.0\.1:8796"):
        deploy(ONE, **{"address": "10.0.0.1", **change})
    assert running(docker) == before
    assert (root / "state.json").read_text() == state
    assert not any("down" in json.loads(call) for call in (docker / "calls").read_text().splitlines())
    # The choices of the last success still hold for the next run, and a working change is kept.
    (docker / "broken").unlink()
    deploy(ONE, **change)
    staging = tool.Staging(root)
    assert {name: getattr(staging, name) for name in change} == change


def test_a_new_version_that_does_not_start_leaves_the_old_one_running(docker, deploy, root):
    deploy(ONE, address="10.0.0.1")
    before = running(docker)
    (docker / "broken").write_text(json.dumps([TWO]))
    with pytest.raises(tool.Problem, match="1111111 runs again"):
        deploy(TWO, address="10.0.0.2")
    assert running(docker) == before
    (docker / "broken").unlink()
    deploy(TWO)
    assert running(docker) == (TWO, "10.0.0.1", "8796", "0", True)
    tool.Staging(root).rollback()
    assert running(docker) == before


def test_a_way_back_that_fails_too_is_reported_and_nothing_is_removed(docker, deploy):
    deploy(ONE)
    (docker / "broken").write_text(json.dumps([ONE, TWO]))
    with pytest.raises(tool.Problem, match="Going back to 1111111 failed too"):
        deploy(TWO)
    assert (docker / "container.json").exists()


def test_a_first_installation_that_does_not_start_is_taken_down(docker, deploy, root):
    (docker / "broken").write_text(json.dumps([ONE]))
    with pytest.raises(tool.Problem, match="Nothing is running"):
        deploy(ONE)
    assert not (docker / "container.json").exists()
    assert (root / "data" / tool.MARKER).exists()


def test_a_run_that_was_overtaken_changes_nothing(docker, deploy, root, monkeypatch):
    """Another run finishes while this one is still in its preflight."""
    three = "3" * 40
    deploy(ONE, address="10.0.0.1")

    def overtaken(self, release):
        monkeypatch.setattr(tool.Staging, "preflight", lambda self, release: None)
        deploy(TWO, address="10.0.0.2")

    monkeypatch.setattr(tool.Staging, "preflight", overtaken)
    with pytest.raises(tool.Problem, match="Another run changed the installation"):
        deploy(three)
    assert running(docker) == (TWO, "10.0.0.2", "8796", "0", True)
    state = tool.Staging(root).state
    assert (state["current"], state["previous"], state["address"]) == (TWO, ONE, "10.0.0.2")

    rollback = tool.Staging(root)
    deploy(three)
    with pytest.raises(tool.Problem, match="Another run changed the installation"):
        rollback.rollback()
    assert running(docker)[0] == three
    tool.Staging(root).rollback()
    assert running(docker) == (TWO, "10.0.0.2", "8796", "0", True)


def test_another_build_of_the_installed_commit_is_refused(docker, deploy):
    deploy(ONE)
    calls = (docker / "calls").read_text()
    with pytest.raises(tool.Problem, match="another build of the same commit"):
        deploy(ONE, layers=["other"])
    assert (docker / "calls").read_text() == calls


def test_a_restored_copy_works_also_for_projects_without_a_save(docker, deploy, root, start):
    """From the snapshot that every backup is made of to the first save on a restored copy."""
    deploy(ONE)
    api = start(data=root / "data")
    saved = api.with_scan("Saved")
    api.ok(api.save(saved["id"], 1))
    unsaved = api.create("Never saved")["id"]
    staging = tool.Staging(root)
    folder = staging.snapshot()  # while the server runs
    staging.need_opened_by(staging.release(ONE), folder)
    assert (folder / "projects" / unsaved).is_dir()

    def first_save(copy):
        there = start(data=copy)
        assert there.get(saved["id"])["parts"] == saved["parts"]
        asset = there.ok(there.upload(unsaved))["id"]
        revision = there.get(unsaved)["revision"]
        there.ok(there.command(unsaved, revision, action="import", asset=asset))
        there.ok(there.save(unsaved, revision + 1))
        start.stop(there)
        assert start(data=copy).get(unsaved)["parts"]

    first_save(shutil.copytree(folder, root / "restored"))
    # Backups made before this was fixed lack the folder.
    older = shutil.copytree(folder, root / "restored-older")
    (older / "projects" / unsaved).rmdir()
    first_save(older)
    # The live data was not touched.
    assert api.get(unsaved)["parts"] == []


def test_a_damaged_copy_stops_an_update(docker, deploy, root, start):
    deploy(ONE)
    api = start(data=root / "data")
    id = api.with_scan()["id"]
    api.ok(api.save(id, 1))
    start.stop(api)
    before = running(docker)
    with contextlib.closing(sqlite3.connect(root / "data/catalogue.sqlite")) as db, db:
        db.execute("DELETE FROM revisions")
    with pytest.raises(tool.Problem, match="is not in the catalogue"):
        deploy(TWO)
    assert running(docker) == before


def test_the_first_backup_makes_its_key_only_while_it_is_alone(docker, deploy, root, tmp_path, monkeypatch):
    deploy(ONE)
    restic = docker / "restic"
    restic.write_text(
        '#!/bin/sh\n[ "$1" = cat ] && echo \'{"id": "one"}\'; [ "$1" = snapshots ] && exit 1; exit 0\n'
    )
    restic.chmod(0o755)
    monkeypatch.setattr(tool.os, "geteuid", lambda: 0)
    arguments = ["tool", "--root", str(root), "backup", "--repository", str(tmp_path / "backups")]
    monkeypatch.setattr(tool.sys, "argv", arguments)
    key, settings = root / "config/restic.key", root / "config/backup.json"
    with tool.Staging(root).lock():
        assert tool.main() == 1
        assert not key.exists() and not settings.exists()
    assert tool.main() == 1, "this restic lists no backup"
    made = key.read_text()
    assert json.loads(settings.read_text())["id"] == "one" and len(made) > 30
    tool.main()
    assert key.read_text() == made


# A repository is a folder with the key that opens it. `broken` holds the command that fails next.
RESTIC = """#!/bin/sh
cd "$(dirname "$0")" && echo "$1" >> restic.log
[ "$(cat broken 2> /dev/null)" = "$1" ] && { rm broken; echo "no connection" >&2; exit 1; }
opens() { cmp -s "$RESTIC_PASSWORD_FILE" "$RESTIC_REPOSITORY/key" || { echo "wrong password or no key found" >&2; exit 1; }; }
case $1 in
init) [ ! -e "$RESTIC_REPOSITORY/key" ] || { echo "config already initialized" >&2; exit 1; }
  mkdir -p "$RESTIC_REPOSITORY" && cp "$RESTIC_PASSWORD_FILE" "$RESTIC_REPOSITORY/key"
  [ ! -e lost ] || { rm lost; echo "no connection" >&2; exit 1; } ;;
cat) opens; cat "$RESTIC_REPOSITORY/config" 2> /dev/null || echo '{"id": "one"}' ;;
snapshots) opens; echo '[{"short_id": "1", "time": "2026-12-24T08:00:00"}]' ;;
*) opens ;;
esac
"""


@pytest.fixture
def restic(docker, deploy):
    deploy(ONE)
    (docker / "restic").write_text(RESTIC)
    (docker / "restic").chmod(0o755)
    return docker


@pytest.mark.parametrize("interrupted", ["reading the new repository", "the answer to init"])
def test_an_interrupted_first_backup_goes_on(restic, root, tmp_path, interrupted):
    staging, target = tool.Staging(root), str(tmp_path / "backups")
    (restic / "broken").write_text("cat")
    if interrupted == "the answer to init":
        (restic / "lost").touch()
    with pytest.raises(tool.Problem):
        staging.backup(target)
    key = (root / "config/restic.key").read_text()
    assert json.loads((root / "config/backup.json").read_text())["id"] is None

    staging.backup(target)
    assert json.loads((root / "config/backup.json").read_text())["id"] == "one"
    assert (root / "config/restic.key").read_text() == key
    staging.backup()
    assert (restic / "restic.log").read_text().count("init") == 2, (
        "an established one is not initialised again"
    )


def test_backups_never_go_to_a_repository_of_somebody_else(restic, root, tmp_path):
    staging, target = tool.Staging(root), tmp_path / "backups"
    target.mkdir()
    (target / "key").write_text("another key")
    for _ in range(2):
        with pytest.raises(tool.Problem, match="already initialized"):
            staging.backup(str(target))
    assert json.loads((root / "config/backup.json").read_text())["id"] is None
    assert "backup" not in (restic / "restic.log").read_text().split()

    # Its key fits, but it does not say who it is.
    (target / "key").write_text((root / "config/restic.key").read_text())
    (target / "config").write_text('{"version": 2}')
    with pytest.raises(tool.Problem, match="no identity"):
        staging.backup()
    (target / "config").unlink()
    staging.backup()
    # Once it is known, neither another address nor another repository at this one is taken.
    with pytest.raises(tool.Problem, match="Backups already go to"):
        staging.backup(str(tmp_path / "elsewhere"))
    (target / "config").write_text('{"id": "two"}')
    with pytest.raises(tool.Problem, match="another backup repository"):
        staging.backup()

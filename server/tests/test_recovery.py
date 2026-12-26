# SPDX-License-Identifier: GPL-3.0-or-later
"""A whole installation from its backup: projects, simulations and unsaved work. The release fixtures
substitute Docker and chown; restic, the engine and the server are real."""

import contextlib
import json
import os
import shutil

import pytest
from test_automated_backup import configure
from test_release import ONE, TWO, deploy, docker, root, running, tool  # noqa: F401
from test_simulations import runs, simulate, solver_answers


def ended(folder, state="finished"):
    (folder / "solver.json").write_text(json.dumps({"state": state, "openfoam": "v2506", "processes": 2}))


@pytest.fixture
def work(deploy, root, start):  # noqa: F811
    """A saved project with a run in every situation, and a change that was only copied."""
    staging = deploy(ONE)
    api = start(data=root / "data", jobs=root / "jobs", solver_processes=2, autosave=0)
    solver_answers(root / "jobs")
    state = api.with_scan()
    names = {}
    for name in ("finished", "cancelled", "running", "queued"):
        run = api.ok(simulate(api, state, label=name))["id"]
        names[name] = run
        folder = root / "jobs" / state["id"] / run
        (folder / "postProcessing").mkdir(exist_ok=True)
        (folder / "postProcessing/force.dat").write_text(name)
        (folder / "processor0/1").mkdir(parents=True)
        (folder / "processor0/1/U").write_text("part of the mesh")
        if name != "queued":
            ended(folder, name)
            next((root / "jobs/queue").glob(f"*.{run}")).unlink()
    os.symlink("/etc/passwd", root / "jobs" / state["id"] / names["finished"] / "link")
    api.ok(api.save(state["id"], state["revision"]))
    api.ok(api.command(state["id"], state["revision"], action="rename", part=state["parts"][0]["id"], name="Only copied"))
    start.stop(api)  # copies what is not saved
    assert list((root / "data/autosave").glob("*.copy.aerocad"))
    return staging, state["id"], names


def test_a_snapshot_holds_ended_simulations_and_unsaved_work(work, root):  # noqa: F811
    staging, project, names = work
    folder = staging.snapshot()
    assert {p.name for p in (folder / "jobs" / project).iterdir()} == {names["finished"], names["cancelled"]}
    run = folder / "jobs" / project / names["finished"]
    live = root / "jobs" / project / names["finished"]
    assert (run / "postProcessing/force.dat").samefile(live / "postProcessing/force.dat"), "takes no space"
    assert not (run / "processor0").exists() and not (run / "link").is_symlink()
    assert list((folder / "autosave").glob("*.copy.aerocad"))
    about = json.loads((folder / "release.json").read_text())
    assert (about["runs"], about["copies"]) == (2, 1)
    assert set(about["unfinished"]) == {names["running"], names["queued"]}
    assert about["settings"]["port"] == 8796
    # As the check of every backup, update and rollback does.
    staging.need_opened_by(staging.release(ONE), folder)
    (run / "solver.json").unlink()
    with pytest.raises(tool.Problem, match="is incomplete"):
        staging.need_opened_by(staging.release(ONE), folder)


def test_a_copy_that_vanishes_does_not_stop_a_snapshot(work, monkeypatch):
    staging, _, _ = work
    link = os.link

    def gone(source, target, **kwargs):
        if "autosave" in str(source):
            raise FileNotFoundError(source)
        link(source, target, **kwargs)

    monkeypatch.setattr(tool.os, "link", gone)
    assert json.loads((staging.snapshot() / "release.json").read_text())["copies"] == 0


@pytest.fixture
def stored(work, tmp_path, monkeypatch):
    staging, project, names = work
    monkeypatch.setattr(tool.os, "chown", lambda *args, **kwargs: None)
    configure(staging, str(tmp_path / "repository"))
    return staging.backup(), project, names


def test_a_restore_brings_back_projects_simulations_and_unsaved_work(stored, root, start):  # noqa: F811
    snapshot, project, names = stored
    # Everything is lost, and somebody has started again.
    (root / "data").rename(root / "lost")
    (root / "jobs").rename(root / "lost-jobs")
    (root / "data").mkdir()
    (root / "data" / tool.MARKER).touch()
    (root / "jobs").mkdir()
    api = start(data=root / "data", jobs=root / "jobs")
    api.create("Started again")
    start.stop(api)

    with pytest.raises(tool.Problem, match="full snapshot ID"):
        tool.Staging(root).restore("latest")
    tool.Staging(root).restore(snapshot)
    [kept] = (root / "replaced").iterdir()
    assert (kept / "data/catalogue.sqlite").is_file(), "what was replaced is kept"
    assert "restoring" not in tool.Staging(root).state
    assert list((root / "checks").iterdir()) == []

    api = start(data=root / "data", jobs=root / "jobs", solver_processes=2)
    [listed] = api.ok(api.http.get("/api/v1/projects"))["projects"]
    assert listed["id"] == project
    state = api.get(project)
    assert {r["id"]: r["state"] for r in runs(api, state)} == {
        names["finished"]: "finished",
        names["cancelled"]: "cancelled",
    }
    assert not list((root / "jobs/queue").iterdir()), "a restore starts no simulation"
    copy = state["recovery"]
    assert copy, "the unsaved change is offered"
    body = {"action": "restore", "copy": copy["revision"], "expectedRevision": state["revision"]}
    api.ok(api.http.post(f"/api/v1/projects/{project}/recovery", json=body))
    assert api.get(project)["parts"][0]["name"] == "Only copied"


def test_a_restore_that_does_not_start_puts_everything_back(stored, docker, root):  # noqa: F811
    snapshot, project, _ = stored
    (root / "data/present").touch()
    (docker / "broken").write_text(json.dumps([ONE]))
    with pytest.raises(tool.Problem):
        tool.Staging(root).restore(snapshot)
    assert (root / "data/present").is_file() and (root / "jobs" / project).is_dir()
    assert "restoring" not in tool.Staging(root).state


def test_a_restore_that_was_cut_off_is_repeated(stored, root, monkeypatch, deploy):  # noqa: F811
    snapshot, _, _ = stored
    (root / "data/present").touch()

    def cut_off(self, release):
        raise KeyboardInterrupt

    with monkeypatch.context() as patch:
        patch.setattr(tool.Staging, "start", cut_off)
        with pytest.raises(KeyboardInterrupt):
            tool.Staging(root).restore(snapshot)
    assert not (root / "data/present").exists()
    with pytest.raises(tool.Problem, match="A restore was cut off"):
        deploy(TWO)
    tool.Staging(root).restore(snapshot)
    first, second = sorted((root / "replaced").iterdir())
    assert (second / "data/present").is_file(), "the data from before the first attempt"
    assert (first / "data-restored").is_dir()


def test_a_restore_needs_room(stored, root, monkeypatch):  # noqa: F811
    usage = shutil.disk_usage(root)._replace(free=10**6)
    monkeypatch.setattr(tool.shutil, "disk_usage", lambda path: usage)
    with pytest.raises(tool.Problem, match="Not enough space"):
        tool.Staging(root).restore_check()


def calls(docker):  # noqa: F811
    return [json.loads(line) for line in (docker / "calls").read_text().splitlines()]


def test_a_repeated_restore_that_fails_early_leaves_the_page_running(stored, docker, root, monkeypatch):  # noqa: F811
    snapshot, _, _ = stored
    (root / "data/present").touch()

    def cut_off(self, release):
        raise KeyboardInterrupt

    with monkeypatch.context() as patch:
        patch.setattr(tool.Staging, "start", cut_off)
        with pytest.raises(KeyboardInterrupt):
            tool.Staging(root).restore(snapshot)
    with pytest.raises(tool.Problem, match="holds no backup 0000"):
        tool.Staging(root).restore("0" * 64)
    assert (root / "data/present").is_file()
    composed = [c for c in calls(docker) if c[0] == "compose"]
    last = {word: max(i for i, c in enumerate(composed) if word in c) for word in ("stop", "up")}
    assert last["up"] > last["stop"], "nothing works until somebody starts it by hand"
    assert "restoring" not in tool.Staging(root).state


def test_a_restore_that_cannot_begin_leaves_the_page_running(stored, docker, root, monkeypatch):  # noqa: F811
    snapshot, _, _ = stored
    (root / "data/present").touch()
    real = tool.Staging.compose

    def no_stop(self, release, *command, **kwargs):
        if "stop" in command:
            raise tool.Problem("the solver does not stop")
        return real(self, release, *command, **kwargs)

    monkeypatch.setattr(tool.Staging, "compose", no_stop)
    with pytest.raises(tool.Problem, match="1111111 runs again"):
        tool.Staging(root).restore(snapshot)
    assert (root / "data/present").is_file()
    assert list((root / "checks").iterdir()) == [], "no copy of the backup stays behind"


def test_a_restore_beside_a_simulation_does_not_even_fetch(stored, root, monkeypatch):  # noqa: F811
    snapshot, _, _ = stored

    @contextlib.contextmanager
    def busy(self):
        yield "abc"

    monkeypatch.setattr(tool.Staging, "no_new_run", busy)
    monkeypatch.setattr(tool.Staging, "fetch", lambda *args: pytest.fail("fetched"))
    with pytest.raises(tool.Problem, match="abc is running"):
        tool.Staging(root).restore(snapshot)


def test_restored_simulations_are_not_open_to_other_users(stored, root):  # noqa: F811
    snapshot, _, _ = stored
    (root / "jobs").chmod(0o755)
    tool.Staging(root).restore(snapshot)
    assert (root / "jobs").stat().st_mode & 0o777 == 0o700


def test_a_backup_from_before_simulations_were_part_of_it_leaves_them_alone(work, root, tmp_path, monkeypatch):  # noqa: F811
    staging, project, names = work
    monkeypatch.setattr(tool.os, "chown", lambda *args, **kwargs: None)
    configure(staging, str(tmp_path / "repository"))
    real = tool.Staging.snapshot

    def older(self):
        folder = real(self)
        shutil.rmtree(folder / "jobs")
        shutil.rmtree(folder / "autosave")
        (folder / "release.json").write_text(json.dumps({"commit": ONE}))
        return folder

    with monkeypatch.context() as patch:
        patch.setattr(tool.Staging, "snapshot", older)
        snapshot = staging.backup()
    (root / "data/present").touch()
    tool.Staging(root).restore(snapshot)
    assert not (root / "data/present").exists()
    assert (root / "jobs" / project / names["finished"] / "solver.json").is_file()
    [kept] = (root / "replaced").iterdir()
    assert [p.name for p in kept.iterdir()] == ["data"]


def test_a_restore_on_a_new_server_makes_no_repository(stored, deploy, root, tmp_path, monkeypatch):  # noqa: F811
    snapshot, project, _ = stored
    config = root / "config"
    (config / "backup.json").unlink()
    wrong, right = str(tmp_path / "mistyped"), str(tmp_path / "repository")
    with pytest.raises(tool.Problem):
        tool.Staging(root).restore(snapshot, wrong)
    assert not (config / "backup.json").exists() and not (tmp_path / "mistyped").exists()
    key = (config / "restic.key").read_text()
    (config / "restic.key").unlink()
    with pytest.raises(tool.Problem, match="Put the key"):
        tool.Staging(root).restore(snapshot, right)
    assert not (config / "restic.key").exists()
    (config / "restic.key").write_text(key)
    tool.Staging(root).restore(snapshot, right)
    assert json.loads((config / "backup.json").read_text())["id"]
    assert (root / "jobs" / project).is_dir()

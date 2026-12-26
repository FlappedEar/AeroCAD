# SPDX-License-Identifier: GPL-3.0-or-later
"""A whole installation from its backup: projects, simulations and unsaved work. The release fixtures
substitute Docker and chown; restic, the engine and the server are real."""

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

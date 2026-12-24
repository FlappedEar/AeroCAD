# SPDX-License-Identifier: GPL-3.0-or-later
"""Only disposable staging trees. The release fixtures substitute Docker and chown, not the worker."""

import importlib.util
import json
import shutil
import stat
import sys
from datetime import datetime, timedelta

import pytest
from conftest import REPO
from test_release import ONE, deploy, docker, root, tool  # noqa: F401

SCRIPTS = REPO / "deploy/web/backup"


def load(name):
    spec = importlib.util.spec_from_file_location(name, SCRIPTS / f"{name}.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


@pytest.fixture
def auto(monkeypatch):
    monkeypatch.setitem(sys.modules, "aerocad_release", tool)
    return load("automated_backup")


@pytest.fixture
def scheduled(auto, tmp_path, deploy, monkeypatch):  # noqa: F811
    staging = deploy(ONE)
    monkeypatch.setattr(tool.os, "chown", lambda *args, **kwargs: None)
    directory = tmp_path / "records"
    directory.mkdir()
    monkeypatch.setattr(auto, "trusted", lambda path: None)
    monkeypatch.setattr(auto, "ROOT", staging.root)
    monkeypatch.setattr(auto, "STATE", directory)
    return auto.Run(staging.root, directory)


def configure(staging, repo, rclone=None):
    if not shutil.which("restic"):
        pytest.skip("install restic for the local repository integration")
    with staging.lock():
        staging.configure_backup(repo, rclone)
        with staging.restic():
            pass


def test_local_restore_checks_saved_geometry_keeps_live_edits_and_preserves_receipts(
    scheduled, auto, tmp_path, start, monkeypatch, capsys
):
    staging = tool.Staging(scheduled.root)
    repo = tmp_path / "local"
    configure(staging, str(repo))
    api = start(data=staging.data)
    project = api.with_scan()
    api.ok(api.save(project["id"], 1))
    api.create("Never saved")
    assert scheduled.run("status")["backup"]["health"] == "missing"
    snapshots = staging.root / "snapshots"
    for i in range(tool.KEEP_SNAPSHOTS):
        (snapshots / f"20000101-00000{i}").mkdir()
    original = set(snapshots.iterdir())
    backup = scheduled.run("backup")
    assert set(snapshots.iterdir()) == original
    assert backup["ok"], backup
    receipt = backup["lastSuccess"]
    api.create("Made later")
    # A newer snapshot from another host or another service on this host must never win.
    with staging.restic() as restic:
        for host, tag in [("unrelated", tool.PROJECT), (tool.PROJECT, "unrelated")]:
            restic("backup", "--host", host, "--tag", tag, ".", cwd=scheduled.directory)
    restored = scheduled.run("restore-check")
    assert restored["ok"], restored
    assert "1 saved projects of 2" in capsys.readouterr().out
    assert restored["lastSuccess"]["snapshotId"] == receipt["snapshotId"]
    assert restored["lastSuccess"]["bytes"] > 0
    assert list((staging.root / "checks").iterdir()) == []
    assert len(api.ok(api.http.get("/api/v1/projects"))["projects"]) == 3
    assert scheduled.run("status")["ok"]
    assert auto.status(scheduled.directory, "a" * 64, auto.now())["backup"]["health"] == "repository_changed"

    # A real outage cannot hide the previous success, refresh its time or initialise a repository.
    repo.rename(tmp_path / "offline")
    monkeypatch.setattr(sys, "argv", ["automated_backup.py", "backup"])
    assert auto.main() == 75
    output = capsys.readouterr().out
    assert json.loads(output)["error"] == "repository_failed"
    assert str(repo) not in output and not repo.exists()
    status = scheduled.run("status")
    assert not status["ok"] and status["backup"]["lastSuccess"] == receipt
    assert status["backup"]["result"] == "failed"
    later = (datetime.fromisoformat(receipt["snapshotTime"]) + timedelta(days=9)).isoformat()
    old = auto.status(scheduled.directory, receipt["repositoryId"], later)
    assert old["backup"]["ageSeconds"] == 9 * 86400
    assert old["backup"]["health"] == old["restore-check"]["health"] == "stale"


def test_rclone_local_remote_and_retention_only_preview(scheduled, tmp_path):
    if not shutil.which("rclone"):
        pytest.skip("install rclone for the disposable local remote")
    config = tmp_path / "local.conf"
    config.write_text("[fixture]\ntype = local\n")
    staging = tool.Staging(scheduled.root)
    configure(staging, f"rclone:fixture:{tmp_path}/repo", config)
    current = scheduled.run("backup")
    assert current["ok"], current
    with staging.restic() as restic:
        # Even with several snapshots on one day, restic may keep the very oldest.
        # The middle one must still be a candidate despite the distinct paths.
        for hour in (10, 11, 12):
            folder = tmp_path / f"snapshot-{hour}"
            folder.mkdir()
            (folder / "test").write_text("disposable")
            restic(
                "backup",
                "--host",
                tool.PROJECT,
                "--tag",
                tool.PROJECT,
                "--time",
                f"2025-01-03 {hour}:00:00",
                ".",
                cwd=folder,
            )
        restic("backup", "--tag", "different", "--host", tool.PROJECT, ".", cwd=scheduled.directory)
        before = json.loads(restic("snapshots", "--json"))
    result = scheduled.run("retention-dry-run")
    assert result["ok"] and result["dryRun"], result
    assert result["keep"] + len(result["wouldRemove"]) == 4
    [middle] = [s for s in before if s["paths"][0].endswith("snapshot-11")]
    assert middle["id"] in result["wouldRemove"]
    assert current["lastSuccess"]["snapshotId"] not in result["wouldRemove"]
    with staging.restic() as restic:
        assert json.loads(restic("snapshots", "--json")) == before
    assert config.read_text() == "[fixture]\ntype = local\n"


def test_restore_refuses_too_little_space_then_rejects_bad_checksum(scheduled, start, tmp_path, monkeypatch):
    staging = tool.Staging(scheduled.root)
    configure(staging, str(tmp_path / "repo"))
    api = start(data=staging.data)
    project = api.with_scan()
    api.ok(api.save(project["id"], 1))
    start.stop(api)
    asset = next(file for file in (staging.data / "assets").rglob("*") if file.is_file())
    asset.write_bytes(b"damaged")
    backup = scheduled.run("backup")
    assert backup["ok"]
    with monkeypatch.context() as patch:
        patch.setattr(shutil, "disk_usage", lambda _: type("Usage", (), {"free": 2 * 1024**3}))
        assert scheduled.run("restore-check")["error"] == "insufficient_space"
        assert not list((staging.root / "checks").iterdir())
    failed = scheduled.run("restore-check")
    assert failed["attemptedSnapshotId"] == backup["lastSuccess"]["snapshotId"]
    assert failed["error"] == "verification_failed" and failed["lastSuccess"] is None
    assert (staging.root / "checks" / failed["checkFolder"] / "catalogue.sqlite").exists()
    assert asset.read_bytes() == b"damaged"


@pytest.mark.parametrize("action", ["backup", "restore-check", "retention-dry-run"])
def test_busy_release_and_unfinished_configuration_never_create_a_key_or_repository(
    scheduled, action, tmp_path
):
    staging = tool.Staging(scheduled.root)
    with staging.lock():
        assert scheduled.run(action)["error"] == "release_busy"
    assert scheduled.run(action)["error"] == "configuration_failed"
    key = staging.config / "restic.key"
    assert not key.exists()
    repo = tmp_path / "must-not-exist"
    with staging.lock():
        staging.configure_backup(str(repo), None)
    before = key.read_bytes()
    assert scheduled.run(action)["error"] == "configuration_failed"
    assert key.read_bytes() == before and not repo.exists()


def test_upload_without_check_and_low_space_cannot_replace_success(scheduled, auto, monkeypatch):
    staging = tool.Staging(scheduled.root)
    with staging.lock():
        staging.configure_backup("local", None)
    settings = staging.config / "backup.json"
    settings.write_text(json.dumps(json.loads(settings.read_text()) | {"id": "a" * 64}))
    snapshot = "b" * 64
    calls = []

    def restic(*args, **kwargs):
        calls.append(args[1])
        with pytest.raises(tool.Problem, match="active"), tool.Staging(staging.root).lock():
            pass
        if args[1] == "cat":
            return json.dumps({"id": "a" * 64})
        if args[1] == "backup":
            return json.dumps({"message_type": "summary", "snapshot_id": snapshot})
        raise tool.Problem("SECRET: quota exceeded")

    monkeypatch.setattr(tool, "run", restic)
    failure = scheduled.run("backup")
    assert calls == ["cat", "backup", "check"]
    assert failure["attemptedSnapshotId"] == snapshot
    assert failure["lastSuccess"] is None and failure["error"] == "insufficient_space"
    assert "SECRET" not in json.dumps(failure)
    assert scheduled.run("status")["backup"]["health"] == "missing"
    monkeypatch.setattr(shutil, "disk_usage", lambda _: type("Usage", (), {"free": 0}))
    assert scheduled.run("backup")["error"] == "insufficient_space"
    assert calls[-1] == "cat"


def test_installer_is_repeatable_and_refuses_foreign_files(tmp_path, monkeypatch):
    installer = load("install")
    system = tmp_path / "units"
    system.mkdir()
    program = tmp_path / "lib"
    calls = []

    def control(*args):
        calls.append(args)
        return "inactive\n"

    monkeypatch.setattr(installer, "control", control)
    monkeypatch.setattr(installer, "PROGRAM", program)
    monkeypatch.setattr(installer, "SYSTEM", system)
    # The test tree is under a user-owned temporary directory.
    monkeypatch.setattr(installer, "protected", lambda path: None)
    for _ in range(2):
        installer.setup("install")
        assert (
            (program / "aerocad_release.py")
            .read_bytes()
            .endswith((SCRIPTS.parent / "aerocad_release.py").read_bytes())
        )
        assert calls[-1] == ("enable", "--now", *installer.TIMERS)
        assert not any(p.stat().st_mode & 0o022 for p in program.iterdir())
        unit = (system / installer.UNITS[0]).read_text()
        assert "ExecStart=/usr/bin/python3 -I -S -B /usr/local/lib/aerocad-backup/" in unit
        assert all("Persistent=true" in (system / timer).read_text() for timer in installer.TIMERS)
    for _ in range(2):
        installer.setup("uninstall")
        assert not program.exists() and not list(system.iterdir())
    assert ("disable", "--now", *installer.TIMERS) in calls
    path = system / installer.TIMERS[0]
    path.write_text("someone else's timer")
    for action in ("install", "uninstall"):
        with pytest.raises(ValueError, match="unmanaged"):
            installer.setup(action)
        assert path.read_text() == "someone else's timer"


def test_untrusted_files_are_rejected(auto, tmp_path):
    installer = load("install")
    file = tmp_path / "file"
    file.touch(mode=0o666)
    file.chmod(stat.S_IRWXU | stat.S_IWGRP)
    link = tmp_path / "link"
    link.symlink_to(file)
    for item in (file, link):
        with pytest.raises(ValueError, match="Unsafe"):
            installer.protected(item)
        with pytest.raises(tool.Problem, match="Unsafe"):
            auto.trusted(item)


def test_wrong_repository_missing_marker_key_and_timeout_never_start_upload(
    scheduled, auto, monkeypatch, capsys
):
    staging = tool.Staging(scheduled.root)
    with staging.lock():
        staging.configure_backup("local", None)
    settings = staging.config / "backup.json"
    settings.write_text(json.dumps(json.loads(settings.read_text()) | {"id": "a" * 64}))
    calls = []

    def mismatch(*args, **kwargs):
        calls.append(args[1])
        return json.dumps({"id": "b" * 64})

    monkeypatch.setattr(tool, "run", mismatch)
    assert scheduled.run("backup")["error"] == "repository_failed"
    assert calls == ["cat"]

    def timeout(*args, **kwargs):
        raise tool.subprocess.TimeoutExpired("private hostname", 3600)

    capsys.readouterr()
    monkeypatch.setattr(tool, "run", timeout)
    monkeypatch.setattr(sys, "argv", ["automated_backup.py", "backup"])
    assert auto.main() == 75
    output = capsys.readouterr().out
    assert "private hostname" not in output and json.loads(output)["error"] == "timeout"
    (staging.data / tool.MARKER).unlink()
    assert scheduled.run("backup")["error"] == "configuration_failed"
    (staging.data / tool.MARKER).touch()
    key = staging.config / "restic.key"
    key.unlink()
    assert scheduled.run("backup")["error"] == "configuration_failed"
    assert not key.exists()


def test_interrupted_attempt_remains_visible_and_lock_is_released(scheduled, monkeypatch):
    staging = tool.Staging(scheduled.root)
    with staging.lock():
        staging.configure_backup("local", None)
    settings = staging.config / "backup.json"
    settings.write_text(json.dumps(json.loads(settings.read_text()) | {"id": "a" * 64}))

    def interrupt(*args, **kwargs):
        raise KeyboardInterrupt

    monkeypatch.setattr(tool, "run", interrupt)
    with pytest.raises(KeyboardInterrupt):
        scheduled.run("backup")
    with staging.lock():
        assert scheduled.run("status")["backup"]["result"] == "incomplete"


def test_scheduled_policy():
    # Hourly starts can fall in the same 3h window through timer jitter or manual starts.
    # A slow repository instead pushes the fourth attempt outside that window.
    from configparser import ConfigParser

    unit = ConfigParser(interpolation=None)
    unit.read(SCRIPTS / "aerocad-backup@.service")
    assert unit["Unit"]["StartLimitIntervalSec"] == "0"
    assert unit["Service"]["Restart"] == "no"
    assert unit["Service"]["ExecStart"].endswith(" --scheduled %i")


@pytest.mark.parametrize(
    "action,error,phase,count",
    [
        ("backup", "timeout", "repository", 3),
        ("restore-check", "repository_failed", "repository", 3),
        ("backup", "release_busy", "lock", 3),
        ("backup", "timeout", "upload", 1),
        ("restore-check", "timeout", "restore", 1),
        ("status", "repository_failed", "repository", 1),
        ("status", "stale", "status", 1),
    ],
)
def test_scheduled_attempts(auto, action, error, phase, count, monkeypatch, capsys):
    import time

    clock = 0
    starts = []

    def advance(seconds):
        nonlocal clock
        clock += seconds

    def attempt(self, requested):
        assert requested == action
        starts.append(clock)
        advance(3600)
        return {"ok": False, "error": error, "phase": phase}

    monkeypatch.setattr(auto.Run, "run", attempt)
    monkeypatch.setattr(time, "sleep", advance)
    monkeypatch.setattr(sys, "argv", ["automated_backup.py", "--scheduled", action])
    assert auto.main() == (75 if count == 3 else 1)
    assert starts == [0, 4500, 9000][:count]
    assert clock == starts[-1] + 3600
    assert len(capsys.readouterr().out.splitlines()) == count

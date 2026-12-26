# SPDX-License-Identifier: GPL-3.0-or-later
import asyncio
import contextlib
import errno
import json
import math
import os
import re
import sqlite3
import struct
import subprocess
import sys
import threading
import time
from dataclasses import replace
from pathlib import Path
from urllib.parse import unquote

import pytest
from conftest import REPO, SCAN
from pydantic import TypeAdapter

from aerocad_server import selftest, verify
from aerocad_server.actions import Action, to_command
from aerocad_server.errors import ApiError
from aerocad_server.sessions import Sessions
from aerocad_server.store import Store
from aerocad_server.worker import PROTOCOL, WorkerFailed, WorkerLost


def read_mesh(response):
    size = struct.unpack_from("<I", response.content)[0]
    return json.loads(response.content[4 : 4 + size]), response.content[4 + size :]


def error(response):
    return response.status_code, response.json()["error"]["code"]


def test_import_rename_undo_redo_save_and_reopen_after_restart(start):
    api = start()
    state = api.with_scan()
    id, part = state["id"], state["parts"][0]
    assert part["name"] == "dome_scan" and part["file"] == "dome_scan.stl"
    assert part["triangles"] == struct.unpack_from("<I", SCAN.read_bytes(), 80)[0]
    assert state["units"] == "mm" and state["upAxis"] == "Z"
    assert state["dirty"] and state["savedRevision"] is None

    renamed = api.ok(api.command(id, 1, action="rename", part=part["id"], name="Front bumper"))["project"]
    undone = api.ok(api.command(id, 2, action="undo"))["project"]
    redone = api.ok(api.command(id, 3, action="redo"))["project"]
    names = [s["parts"][0]["name"] for s in (renamed, undone, redone)]
    assert names == ["Front bumper", "dome_scan", "Front bumper"]

    saved = api.ok(api.save(id, 4))
    assert not saved["dirty"] and saved["savedRevision"] == 4
    start.stop(api)

    reopened = start().get(id)
    for key in ("revision", "parts", "bounds", "savedRevision", "savedAt", "lostChanges"):
        assert reopened[key] == saved[key], key


def test_saved_file_opens_in_the_engine_without_the_server(start, settings):
    api = start()
    state = api.with_scan()
    api.ok(api.save(state["id"], 1))
    file = next((settings.data / "projects" / state["id"]).iterdir())
    requests = b""
    for i, r in enumerate(
        [{"op": "execute", "name": "project.open", "params": {"path": str(file)}}, {"op": "state"}], 1
    ):
        body = json.dumps({"id": i, **r}).encode()
        requests += struct.pack("<IQ", len(body), 0) + body
    out = subprocess.run([settings.worker], input=requests, capture_output=True, check=True).stdout
    size = struct.unpack_from("<IQ", out)[0]
    size2 = struct.unpack_from("<IQ", out, 12 + size)[0]
    native = json.loads(out[24 + size : 24 + size + size2])["data"]
    assert native["parts"][0]["geometry"] == state["parts"][0]["geometry"]
    assert native["bounds"] == state["bounds"]


def test_no_server_path_reaches_the_browser(api, settings):
    state = api.with_scan()
    api.ok(api.save(state["id"], 1))
    broken = api.ok(api.upload(state["id"], "broken.step", b"not a step file"))
    failed = api.command(state["id"], 1, action="import", asset=broken["id"])
    for text in (json.dumps(api.get(state["id"])), failed.text, api.http.get("/api/v1/projects").text):
        assert str(settings.data) not in text


def test_conflicting_edits_from_two_tabs(api):
    state = api.with_scan()
    id, part = state["id"], state["parts"][0]["id"]
    api.ok(api.command(id, 1, action="rename", part=part, name="From tab A"))
    assert error(api.command(id, 1, action="rename", part=part, name="From tab B")) == (409, "stale_revision")
    assert error(api.save(id, 1)) == (409, "stale_revision")
    assert api.get(id)["parts"][0]["name"] == "From tab A"


def test_simultaneous_edits_apply_exactly_one(api):
    state = api.with_scan()
    id, part = state["id"], state["parts"][0]["id"]
    answers = []
    threads = [
        threading.Thread(
            target=lambda n=n: answers.append(
                api.command(id, 1, action="rename", part=part, name=f"Tab {n}").status_code
            )
        )
        for n in range(6)
    ]
    [t.start() for t in threads]
    [t.join() for t in threads]
    assert sorted(answers) == [200] + [409] * 5
    assert api.get(id)["revision"] == 2


def test_repeated_request_is_applied_once(api):
    state = api.with_scan()
    id, part = state["id"], state["parts"][0]["id"]
    first = api.command(id, 1, "request-0001", action="rename", part=part, name="Once")
    again = api.command(id, 1, "request-0001", action="rename", part=part, name="Once")
    assert api.ok(first) == api.ok(again)
    assert api.get(id)["revision"] == 2
    other = api.command(id, 1, "request-0001", action="rename", part=part, name="Twice")
    assert error(other) == (422, "request_reused")


@pytest.mark.parametrize("saved", [True, False])
def test_repeated_request_preserves_an_error_after_a_change(start, monkeypatch, saved):
    api = start()
    state = api.with_scan()
    id, part = state["id"], state["parts"][0]["id"]
    api.ok(api.save(id, 1))
    worker = api.http.app.state.sessions.open[id].worker
    request = worker.request

    async def fail_after_change(op, **fields):
        result = await request(op, **fields)
        if op == "execute":
            raise WorkerFailed("Dependent feature failed")
        return result

    def rename(name="Changed"):
        return api.command(id, 1, "request-partial", action="rename", part=part, name=name)

    with monkeypatch.context() as patch:
        patch.setattr(worker, "request", fail_after_change)
        first = rename()
    assert error(first) == (422, "command_failed")
    assert first.json()["error"]["revision"] == 2
    repeated = rename()
    assert repeated.status_code == first.status_code and repeated.json() == first.json()
    assert error(rename("Other")) == (422, "request_reused")
    assert api.get(id)["revision"] == 2
    assert names(api.get(id)) == ["Changed"]

    if saved:
        api.ok(api.save(id, 2))
    start.stop(api)
    api = start()
    repeated = rename()
    if saved:
        assert repeated.status_code == first.status_code and repeated.json() == first.json()
        assert api.get(id)["revision"] == 2
    else:
        # Recovery drops receipts for unsaved changes. The previous request is now stale.
        assert error(repeated) == (409, "stale_revision")
        assert names(api.get(id)) == names(state)


def test_projects_are_isolated(api):
    a, b = api.with_scan("A"), api.with_scan("B")
    foreign = api.ok(api.upload(a["id"]))["id"]
    assert error(api.command(b["id"], 1, action="import", asset=foreign)) == (404, "not_found")
    api.ok(api.command(a["id"], 1, action="rename", part=a["parts"][0]["id"], name="Only in A"))
    assert api.get(b["id"])["parts"][0]["name"] == "dome_scan"
    api.kill_worker(a["id"])
    assert api.get(b["id"])["dirty"], "the other project keeps its session"


@pytest.mark.parametrize(
    ("name", "data", "status"),
    [
        ("scan.exe", b"MZ", 415),
        ("scan", b"x", 415),
        (".stl", b"x", 415),
        ("empty.stl", b"", 422),
        ("broken.3mf", b"not a zip", 422),
    ],
)
def test_unusable_uploads_are_refused(api, settings, name, data, status):
    id = api.create()["id"]
    assert api.upload(id, name, data).status_code == status
    assert not list((settings.data / "uploads").iterdir())
    assert not list((settings.data / "assets").iterdir())


@pytest.mark.parametrize(
    ("name", "data"),
    [
        ("text.stl", b"this is not a mesh"),
        ("short.stl", b"\0" * 80 + struct.pack("<I", 1000) + b"\0" * 50),
        ("huge.stl", b"\0" * 80 + b"\xff\xff\xff\xff" + b"\0" * 50),
        ("broken.step", b"ISO-10303-21; nonsense"),
    ],
)
def test_corrupt_import_changes_nothing(api, name, data):
    state = api.with_scan()
    id = state["id"]
    asset = api.ok(api.upload(id, name, data))
    assert error(api.command(id, 1, action="import", asset=asset["id"])) == (422, "command_failed")
    after = api.get(id)
    assert after["revision"] == 1 and after["parts"] == state["parts"]


def test_upload_names_cannot_leave_the_folder(api, settings):
    id = api.create()["id"]
    asset = api.ok(api.upload(id, "../../..\\etc/évil\n name.STL"))
    assert asset["name"] == "évil name.stl"
    assert [p.name for p in (settings.data / "assets" / asset["id"]).iterdir()] == ["évil name.stl"]


def test_upload_limit(start):
    api = start(max_upload=1000)
    id = api.create()["id"]
    assert error(api.upload(id)) == (413, "too_large")
    chunks = (b"x" * 600 for _ in range(2))  # no Content-Length: counted while reading
    assert error(api.upload(id, data=chunks)) == (413, "too_large")


def test_worker_crash_keeps_the_last_save_and_reports_the_loss(api):
    state = api.with_scan()
    id, part = state["id"], state["parts"][0]["id"]
    api.ok(api.save(id, 1))
    api.ok(api.command(id, 1, "request-lost", action="rename", part=part, name="Unsaved"))
    api.kill_worker(id)
    after = api.get(id)
    assert after["parts"][0]["name"] == "dome_scan"
    assert after["lostChanges"] and not after["dirty"]
    assert after["revision"] == 3, "a tab still at revision 2 must get a conflict"
    assert error(api.command(id, 2, action="undo")) == (409, "stale_revision")
    # The browser repeats a request it got no answer for: its change is gone, so no old answer.
    lost = api.command(id, 1, "request-lost", action="rename", part=part, name="Unsaved")
    assert error(lost) == (409, "stale_revision")


def test_server_stop_with_unsaved_changes_reports_the_loss(start):
    api = start()
    state = api.with_scan()
    start.stop(api)
    after = start().get(state["id"])
    assert after["lostChanges"] and after["parts"] == [] and after["revision"] == 2


def recover(api, project, action, copy, revision=None):
    body = {"action": action, "copy": copy}
    body["expectedRevision"] = api.get(project)["revision"] if revision is None else revision
    return api.http.post(f"/api/v1/projects/{project}/recovery", json=body)


def names(state):
    return [p["name"] for p in state["parts"]]


def test_unsaved_changes_are_copied_and_can_be_restored(start, settings):
    api = start(autosave=0.2)
    state = api.with_scan()
    id, part = state["id"], state["parts"][0]["id"]
    folder = settings.data / "autosave"

    def rename(name):
        revision = api.get(id)["revision"]
        return api.ok(api.command(id, revision, action="rename", part=part, name=name))["revision"]

    def copied(revision):
        for _ in range(500):
            if [p.name for p in folder.glob("*.copy.aerocad")] == [f"{id}.{revision:08d}.copy.aerocad"]:
                return True
            time.sleep(0.01)

    assert copied(1)
    api.ok(api.save(id, 1))
    assert not list(folder.iterdir()), "a save contains everything"
    first = rename("First")
    assert copied(first) and api.get(id)["dirty"], "a copy is no save"
    api.kill_worker(id)

    after = api.get(id)
    assert names(after) == ["dome_scan"] and after["lostChanges"]
    assert after["recovery"]["revision"] == first
    assert abs(after["recovery"]["copiedAt"] - time.time()) < 60
    # Going on without a decision keeps it, also through a save and another crash.
    second = rename("Second")
    refused = recover(api, id, "restore", first)
    assert error(refused) == (409, "unsaved_changes")
    assert copied(second)
    api.kill_worker(id)
    assert api.get(id)["recovery"]["revision"] == second, "the newest first"
    api.ok(api.save(id, api.get(id)["revision"]))
    assert error(recover(api, id, "restore", 999)) == (404, "not_found")
    assert error(recover(api, id, "restore", second, revision=1)) == (409, "stale_revision")
    assert api.ok(recover(api, id, "discard", second))["recovery"]["revision"] == first

    before = api.get(id)["revision"]
    with api.events(id) as tab:
        tab.receive_json()
        restored = api.ok(recover(api, id, "restore", first))
        event = tab.receive_json()
    assert (event["revision"], event["dirty"], event["recovery"]) == (before + 1, True, None)
    assert names(restored) == ["First"] and restored["revision"] == before + 1
    assert restored["parts"][0]["geometry"] == state["parts"][0]["geometry"]
    api.ok(api.save(id, restored["revision"]))
    assert not list(folder.iterdir())
    start.stop(api)
    assert names(start().get(id)) == ["First"]


def test_a_server_that_stops_during_a_copy_keeps_it(start):
    api = start(autosave=0.2)
    state = api.with_scan()
    id, part = state["id"], state["parts"][0]["id"]
    answers = api.http.app.state.sessions.open[id].worker._process.stdout
    read, copying = answers.readexactly, threading.Event()

    async def slowly(size):
        copying.set()
        await asyncio.sleep(0.5)
        return await read(size)

    answers.readexactly = slowly
    # The browser asks for nothing here, so the next answer that is read is that of the copy.
    assert copying.wait(10)
    start.stop(api)
    again = start()
    after = again.get(id)
    assert after["recovery"]["revision"] == 1 and after["lostChanges"]
    assert [p["id"] for p in again.ok(recover(again, id, "restore", 1))["parts"]] == [part]


def test_a_restored_copy_is_offered_again_until_it_is_safe(start, settings):
    api = start(autosave=0)
    state = api.with_scan()
    id = state["id"]
    start.stop(api)  # in an orderly way: copies first
    api = start(autosave=0)
    copy = api.get(id)["recovery"]["revision"]
    assert api.get(id)["parts"] == [] and copy == 1
    assert names(api.ok(recover(api, id, "restore", copy))) == ["dome_scan"]
    api.kill_worker(id)
    assert api.get(id)["recovery"]["revision"] == copy

    # A copy that does not open is kept, and the project stays usable.
    file = next((settings.data / "autosave").iterdir())
    good = file.read_bytes()
    file.write_bytes(good[:1000])
    assert error(recover(api, id, "restore", copy)) == (422, "command_failed")
    assert str(settings.data) not in recover(api, id, "restore", copy).text
    assert api.get(id)["recovery"]["revision"] == copy and api.get(id)["parts"] == []
    file.write_bytes(good)
    assert names(api.ok(recover(api, id, "restore", copy))) == ["dome_scan"]


def test_crash_during_save_keeps_the_previous_save(api, settings, monkeypatch):
    state = api.with_scan()
    id, part = state["id"], state["parts"][0]["id"]
    api.ok(api.save(id, 1))
    api.ok(api.command(id, 1, action="rename", part=part, name="Second"))
    session = api.http.app.state.sessions.open[id]
    execute = session.worker.execute

    async def die(command, params):
        if command == "project.save":
            session.worker.kill()
        return await execute(command, params)

    monkeypatch.setattr(session.worker, "execute", die)
    assert error(api.save(id, 2)) == (503, "session_lost")
    after = api.get(id)
    assert after["savedRevision"] == 1 and after["parts"][0]["name"] == "dome_scan"
    assert len(list((settings.data / "projects" / id).iterdir())) == 1


def test_damaged_new_file_never_replaces_the_previous_save(api, settings, monkeypatch):
    state = api.with_scan()
    id, part = state["id"], state["parts"][0]["id"]
    api.ok(api.save(id, 1))
    api.ok(api.command(id, 1, action="rename", part=part, name="Second"))
    worker = api.http.app.state.sessions.open[id].worker
    execute = worker.execute

    async def damage(command, params):
        answer = await execute(command, params)
        if command == "project.save":
            os.truncate(params["path"], 200)
        return answer

    monkeypatch.setattr(worker, "execute", damage)
    assert error(api.save(id, 2)) == (500, "save_failed")
    after = api.get(id)
    assert after["dirty"] and after["savedRevision"] == 1 and after["saveError"]
    assert after["parts"][0]["name"] == "Second", "the unsaved work is still there"
    monkeypatch.undo()
    assert api.ok(api.save(id, 2))["savedRevision"] == 2


def test_full_disk_refuses_save_and_upload_but_keeps_the_session(api, settings, monkeypatch):
    state = api.with_scan()
    id = state["id"]
    api.ok(api.save(id, 1))
    api.ok(api.command(id, 1, action="rename", part=state["parts"][0]["id"], name="Second"))
    monkeypatch.setattr(api.http.app.state.store, "free", lambda: -1)
    assert error(api.save(id, 2)) == (507, "storage_full")
    assert error(api.upload(id)) == (507, "storage_full")
    monkeypatch.undo()
    assert api.ok(api.save(id, 2))["savedRevision"] == 2


def test_leftovers_of_a_crash_are_not_taken_for_saves(start, settings):
    api = start()
    id = api.with_scan()["id"]
    api.ok(api.save(id, 1))
    start.stop(api)
    folder = settings.data / "projects" / id
    (folder / "00000002-aa.aerocad").write_text("written, but the catalogue was not updated")
    (folder / "00000003-bb.aerocad.tmp-1").write_text("half")
    (settings.data / "uploads" / "half").write_text("half")
    (settings.data / "assets" / "unknown").mkdir()
    assert start().get(id)["savedRevision"] == 1
    assert len(list(folder.iterdir())) == 1
    assert [p.name for p in (settings.data / "orphans").iterdir()] == [f"{id}-00000002-aa.aerocad"]
    assert not list((settings.data / "uploads").iterdir())


def test_old_revisions_are_dropped(start, settings):
    api = start(keep_revisions=2)
    state = api.with_scan()
    id, part = state["id"], state["parts"][0]["id"]
    for revision in range(1, 5):
        api.ok(api.save(id, revision))
        api.ok(api.command(id, revision, action="rename", part=part, name=f"Name {revision}"))
    assert len(list((settings.data / "projects" / id).iterdir())) == 2


def test_a_failed_cleanup_never_costs_the_new_save(start, settings, monkeypatch):
    api = start(keep_revisions=1)
    state = api.with_scan()
    id, part = state["id"], state["parts"][0]["id"]
    api.ok(api.save(id, 1))
    [old] = (settings.data / "projects" / id).iterdir()
    api.ok(api.command(id, 1, action="rename", part=part, name="Second"))

    unlink = Path.unlink

    def broken(path, missing_ok=False):
        if path == old:
            raise OSError(errno.EIO, "Input/output error")
        unlink(path, missing_ok)

    monkeypatch.setattr(Path, "unlink", broken)
    saved = api.ok(api.save(id, 2))
    assert (saved["savedRevision"], saved["dirty"], saved["saveError"]) == (2, False, "")
    monkeypatch.undo()
    start.stop(api)

    api = start(keep_revisions=1)
    reopened = api.get(id)
    assert [p["name"] for p in reopened["parts"]] == ["Second"]
    assert reopened["lostChanges"] is False
    assert [p.name for p in (settings.data / "orphans").iterdir()] == [f"{id}-{old.name}"]
    api.ok(api.command(id, 2, action="rename", part=part, name="Third"))
    assert api.ok(api.save(id, 3))["savedRevision"] == 3
    assert len(list((settings.data / "projects" / id).iterdir())) == 1


def test_a_file_that_cannot_be_moved_does_not_stop_the_start(start, settings, monkeypatch):
    api = start()
    id = api.create()["id"]
    start.stop(api)
    (settings.data / "projects" / id / "00000002-aa.aerocad").write_text("x")
    (settings.data / "uploads" / "half").write_text("x")

    def broken(path, *args, **kwargs):
        raise OSError(errno.EIO, "Input/output error")

    monkeypatch.setattr(Path, "unlink", broken)
    monkeypatch.setattr(Path, "rename", broken)
    assert start().get(id)["parts"] == []


def test_a_refused_catalogue_commit_keeps_the_previous_save(start, settings):
    api = start()
    state = api.with_scan()
    id, part = state["id"], state["parts"][0]["id"]
    api.ok(api.save(id, 1))
    before = list((settings.data / "projects" / id).iterdir())
    api.ok(api.command(id, 1, action="rename", part=part, name="Second"))

    class FullDisk:
        def __init__(self, db):
            self._db = db

        def __getattr__(self, name):
            return getattr(self._db, name)

        def execute(self, sql, *args):
            if sql == "COMMIT":
                raise sqlite3.OperationalError("database or disk is full")
            return self._db.execute(sql, *args)

    store = api.http.app.state.sessions.store
    store.db = FullDisk(store.db)
    assert error(api.save(id, 2)) == (500, "save_failed")
    store.db = store.db._db
    assert list((settings.data / "projects" / id).iterdir()) == before
    assert api.get(id)["savedRevision"] == 1
    assert api.ok(api.save(id, 2))["savedRevision"] == 2


@pytest.mark.parametrize("limit", [1, 2])
def test_projects_opened_at_once_respect_the_limit(settings, limit):
    async def run():
        store = Store(settings.data)
        sessions = Sessions(replace(settings, max_workers=limit), store)
        start, workers, starting, peak = sessions._start_worker, [], 0, 0

        async def counted(*args):
            nonlocal starting, peak
            starting += 1
            peak = max(peak, starting + sum(w.alive for w in workers))
            try:
                workers.append(await start(*args))
            finally:
                starting -= 1
            return workers[-1]

        sessions._start_worker = counted
        projects = [store.create_project(f"Project {i}") for i in range(5)]
        try:
            opened = await asyncio.gather(*(sessions.get(p) for p in projects), return_exceptions=True)
            refused = [e.body["error"]["code"] for e in opened if isinstance(e, ApiError)]
            assert refused == ["too_many_projects"] * (5 - limit)
            # One after another they all open: idle ones make room, and only after they ended.
            for project in projects:
                assert (await sessions.get(project))["parts"] == []
            assert peak == limit
        finally:
            await sessions.close()
            store.close()

    asyncio.run(run())


def test_a_failed_open_and_a_crash_free_their_place(start, settings):
    api = start(max_workers=1)
    broken = api.with_scan("Broken")["id"]
    api.ok(api.save(broken, 1))
    start.stop(api)
    [file] = (settings.data / "projects" / broken).iterdir()
    file.write_bytes(b"damaged")

    api = start(max_workers=1)
    assert error(api.http.get(f"/api/v1/projects/{broken}")) == (500, "open_failed")
    unsaved = api.with_scan("Crashes unsaved")["id"]
    api.kill_worker(unsaved)
    assert api.create("Next")["parts"] == []


def test_busy_pool_evicts_only_saved_projects(start):
    api = start(max_workers=1)
    first = api.with_scan("Unsaved")
    refused = api.http.post("/api/v1/projects", json={"name": "Second"})
    assert error(refused) == (503, "too_many_projects")
    api.ok(api.save(first["id"], 1))
    assert api.create("Third")["parts"] == []
    assert api.get(first["id"])["parts"] == first["parts"]


def test_mesh_levels_caching_and_stale_revisions(api):
    state = api.with_scan()
    id, part = state["id"], state["parts"][0]
    url = f"/api/v1/projects/{id}/parts/{part['id']}/mesh"
    full = api.http.get(url, params={"revision": 1})
    layout, payload = read_mesh(full)
    assert layout["triangleCount"] == part["triangles"] and not layout["reduced"]
    assert len(payload) == sum(layout[x] for x in ("positionBytes", "indexBytes", "segmentBytes"))
    assert len(payload) < 6 * layout["vertexCount"] + 6 * layout["triangleCount"]

    tag = {"If-None-Match": full.headers["etag"]}
    assert full.headers["etag"].endswith(f'-{PROTOCOL}"'), "a browser must not reuse another format"
    assert api.http.get(url, params={"revision": 1}, headers=tag).status_code == 304
    # A rename does not touch the geometry: the mesh of revision 1 is still right.
    api.ok(api.command(id, 1, action="rename", part=part["id"], name="New"))
    assert api.http.get(url, params={"revision": 1}, headers=tag).status_code == 304
    assert error(api.http.get(url, params={"revision": 3})) == (409, "stale_revision")
    assert error(api.http.get(url, params={"revision": 2, "lod": 9})) == (422, "invalid_request")
    api.ok(api.command(id, 2, action="undo"))
    api.ok(api.command(id, 3, action="undo"))
    assert error(api.http.get(url, params={"revision": 4})) == (404, "not_found")


def test_a_smooth_surface_replaces_the_view_of_its_scan_in_one_step(start):
    """Also when the browser that asked for it is gone."""
    api = start()
    state = api.with_scan()
    id, scan = state["id"], state["parts"][0]["id"]
    before = api.ok(api.command(id, 1, action="select_brush", view=FROM_ABOVE, path=[[0.5, 0.5]], radius=15.0))
    api.ok(begin(api, id, 2, kind="smooth", part=scan, tolerance=0.5, method="plane"))
    fitted = ended(api, id)
    assert [(p["visible"], p["selection"]) for p in fitted["parts"]] == [(False, None), (True, None)]
    assert fitted["task"]["result"]["withinTolerance"] is True
    undone = api.ok(api.command(id, fitted["revision"], action="undo"))["project"]
    assert undone["parts"] == before["project"]["parts"] and undone["parts"][0]["selection"]


def test_a_mesh_has_the_same_address_when_its_geometry_comes_back(api):
    state = api.with_scan()
    id, part = state["id"], state["parts"][0]
    url = f"/api/v1/projects/{id}/parts/{part['id']}/mesh"
    before = {"geometry": part["geometry"], "lod": 2}
    first = api.http.get(url, params=before)
    assert first.content == api.http.get(url, params={"revision": 1, "lod": 2}).content
    moved = api.ok(api.command(id, 1, action="place", part=part["id"], onFloor=True))["project"]["parts"][0]
    assert moved["geometry"] != part["geometry"]
    assert error(api.http.get(url, params=before)) == (409, "stale_revision")
    api.ok(api.command(id, 2, action="undo"))
    known = {"If-None-Match": first.headers["etag"]}
    assert api.http.get(url, params=before, headers=known).status_code == 304
    for unclear in ({}, before | {"revision": 3}):
        assert error(api.http.get(url, params=unclear)) == (422, "invalid_request")


def test_part_actions_are_one_undo_step_each(start):
    api = start()
    state = api.with_scan()
    id, scan = state["id"], state["parts"][0]["id"]

    def do(action, **fields):
        return api.ok(api.command(id, api.get(id)["revision"], action=action, **fields))["project"]

    def parts():
        return [(p["name"], p["visible"], p["color"]) for p in api.get(id)["parts"]]

    copy = do("duplicate", part=scan)["parts"][1]
    assert copy["geometry"] == state["parts"][0]["geometry"]
    do("set_color", part=copy["id"], color="#c94f45")
    third = do("duplicate", part=scan)["parts"][2]["id"]
    do("set_visible", part=third, visible=False)
    before = parts()
    assert before == [
        ("dome_scan", True, ""),
        ("dome_scan (copy)", True, "#c94f45"),
        ("dome_scan (copy)", False, ""),
    ]

    assert do("isolate", part=scan)["isolated"] == scan
    api.ok(api.save(id, api.get(id)["revision"]))
    start.stop(api)
    api = start()
    assert api.get(id)["isolated"] == scan, "isolation survives a save and a restart"
    # Only what Isolate hid comes back, not the part that was hidden before.
    assert do("unisolate")["isolated"] is None and parts() == before
    assert do("undo")["isolated"] == scan
    do("redo")
    revision = api.get(id)["revision"]
    assert error(api.command(id, revision, action="unisolate")) == (422, "command_failed")

    assert [p["id"] for p in do("remove", part=scan)["parts"]] == [copy["id"], third]
    assert do("undo")["parts"][0]["geometry"] == copy["geometry"]
    for bad in ("red", "#C94F45", "#c94f4", "#c94f45;"):
        refused = api.command(id, revision, action="set_color", part=scan, color=bad)
        assert error(refused) == (422, "invalid_request")


def test_measuring_reads_the_original_geometry_and_changes_nothing(api):
    before = api.with_scan()
    id = before["id"]

    def pick(x, y, **more):
        return {"origin": [x, y, 500.0], "direction": [0.0, 0.0, -1.0], "tolerance": 0.5, **more}

    def measure(*picks, revision=1):
        return api.http.post(
            f"/api/v1/projects/{id}/measure", json={"expectedRevision": revision, "picks": list(picks)}
        )

    one = api.ok(measure(pick(1.0, 2.0)))
    assert one["a"]["partName"] == "dome_scan" and one["a"]["point"][:2] == pytest.approx([1, 2])
    two = api.ok(measure(pick(0.0, 0.0), pick(20.0, 5.0)))
    assert two["delta"][:2] == pytest.approx([20, 5])
    assert two["distance"] == pytest.approx(sum(d * d for d in two["delta"]) ** 0.5)
    whole = api.ok(measure(pick(0.0, 0.0, pick="body")))
    assert whole["a"]["kind"] == "body" and whole["a"]["area"] > 0
    assert api.get(id) == before

    assert error(measure(pick(5000.0, 0.0))) == (422, "command_failed")
    assert error(measure(pick(1.0, 2.0), revision=0)) == (409, "stale_revision")
    for bad in (
        [],
        [pick(0.0, 0.0)] * 3,
        [pick(1e300, 0.0)],
        [pick(0.0, 0.0, pick="face")],
        [pick(0.0, 0.0, part=1)],
        [pick(0.0, 0.0) | {"direction": [0.0, 1.0]}],
    ):
        assert error(measure(*bad)) == (422, "invalid_request"), bad
    assert error(measure(pick(0.0, 0.0) | {"direction": [0.0, 0.0, 0.0]})) == (422, "command_failed")

    hidden = api.ok(api.command(id, 1, action="set_visible", part=before["parts"][0]["id"], visible=False))
    assert error(measure(pick(1.0, 2.0), revision=hidden["revision"])) == (422, "command_failed")


def test_a_section_shows_curves_and_changes_nothing(api):
    before = api.with_scan()
    url = f"/api/v1/projects/{before['id']}"
    plane = {"origin": [0.0, 0.0, 0.0], "normal": [0.0, -1.0, 0.0]}
    answer = api.http.post(f"{url}/section", json={"expectedRevision": 1, **plane})
    layout, data = read_mesh(answer)
    assert layout["segmentCount"] > 50 and layout["triangleCount"] == 0  # an open scan is not filled
    assert len(data) == layout["positionBytes"] + layout["indexBytes"] + layout["segmentBytes"]
    assert layout["parts"][0]["id"] == before["parts"][0]["id"] and layout["parts"][0]["length"] > 200

    def measure(y, section):
        pick = {"origin": [0.0, y, 500.0], "direction": [0.0, 0.0, -1.0], "tolerance": 0.5}
        body = {"expectedRevision": 1, "picks": [pick], "section": section}
        return api.http.post(f"{url}/measure", json=body)

    assert measure(-20.0, None).is_success and measure(20.0, plane).is_success
    assert error(measure(-20.0, plane)) == (422, "command_failed")  # cut away
    assert api.get(before["id"]) == before

    def cut(revision=1, **fields):
        return api.http.post(f"{url}/section", json={"expectedRevision": revision, **plane, **fields})

    assert error(cut(revision=0)) == (409, "stale_revision")
    assert error(cut(normal=[0.0, 0.0, 0.0])) == (422, "command_failed")
    assert error(cut(origin=[0.0, 0.0])) == (422, "invalid_request")


def test_a_dimension_is_kept_with_the_project(start, settings):
    api = start(settings)
    before = api.with_scan()
    id = before["id"]
    assert before["dimensions"] == []

    def pick(x, y, **more):
        return {"origin": [x, y, 500.0], "direction": [0.0, 0.0, -1.0], "tolerance": 0.5, **more}

    def keep(*picks, revision, show="distance"):
        return api.command(id, revision, action="keep_dimension", picks=list(picks), section=None, show=show)

    kept = api.ok(keep(pick(0.0, 0.0), pick(20.0, 5.0), revision=1))["project"]
    [dimension] = kept["dimensions"]
    assert dimension["unit"] == "mm" and dimension["value"] > 20 and dimension["pointB"][:2] == [20, 5]
    assert set(dimension) == {"id", "show", "value", "unit", "pointA", "pointB", "parts"}
    assert dimension["parts"] == [before["parts"][0]["id"]]
    # A change of the project that waits to be saved, but no step to undo.
    assert kept["revision"] == 2 and kept["dirty"] and kept["history"] == before["history"]

    for refused in (
        keep(pick(0.0, 0.0), revision=2, show="thickness"),  # an open scan
        keep(pick(5000.0, 0.0), revision=2, show="length"),
        api.command(id, 2, action="remove_dimension", dimension=99),
    ):
        assert error(refused) == (422, "command_failed")
    for bad in (
        keep(revision=2),
        keep(pick(0.0, 0.0), revision=2, show="volume"),
        keep(pick(0.0, 0.0, part=1), revision=2),
        api.command(id, 2, action="remove_dimension"),
    ):
        assert error(bad) == (422, "invalid_request")
    assert api.get(id) == kept

    # It moves with the part, keeps its value there, and is in the saved file.
    part = before["parts"][0]["id"]
    api.ok(api.command(id, 2, action="set_visible", part=part, visible=False))
    api.ok(api.save(id, 3))
    start.stop(api)
    api = start(settings)
    saved = api.get(id)
    assert [d["value"] for d in saved["dimensions"]] == [dimension["value"]]
    api.ok(api.command(id, 3, action="remove", part=part))
    gone = api.get(id)["dimensions"][0]
    assert gone["error"] and "value" not in gone
    left = api.ok(api.command(id, 4, action="remove_dimensions"))["project"]
    assert left["dimensions"] == []


def test_a_heat_map_changes_nothing(api):
    id = api.with_scan()["id"]
    part = api.get(id)["parts"][0]["id"]
    api.ok(api.command(id, 1, action="duplicate", part=part))
    copy = api.get(id)["parts"][1]["id"]
    turn = {"axis": [0.0, 0.0, 1.0], "angle": 0.0, "scale": 1.0}
    api.ok(api.command(id, 2, action="move", part=copy, translate=[0.0, 0.0, -2.0], **turn))
    before = api.get(id)

    def heat(kind, revision=3, of=part, **fields):
        return api.http.post(
            f"/api/v1/projects/{id}/parts/{of}/{kind}", json={"expectedRevision": revision, **fields}
        )

    layout, data = read_mesh(heat("deviation", reference=copy, tolerance=1.0))
    assert layout["part"] == part and layout["valueBytes"] > 0
    assert len(data) == sum(layout[k] for k in ("positionBytes", "indexBytes", "segmentBytes", "valueBytes"))
    assert -2.001 < layout["stats"]["min"] <= layout["stats"]["max"] < 2.001
    assert 0 <= layout["withinTolerance"] < 100
    assert api.get(id) == before

    assert error(heat("deviation", reference=part, tolerance=1.0)) == (422, "command_failed")
    assert error(heat("deviation", reference=99, tolerance=1.0)) == (422, "command_failed")
    assert error(heat("thickness")) == (422, "command_failed")  # an open scan
    assert error(heat("thickness", revision=2)) == (409, "stale_revision")
    assert error(heat("deviation", reference=copy, tolerance=0.0)) == (422, "invalid_request")
    assert error(heat("deviation", tolerance=1.0)) == (422, "invalid_request")


def add(api, id, revision, type, **params):
    return api.command(id, revision, action="add_feature", feature={"type": type, "params": params})


def test_features_are_added_edited_and_listed(start, settings):
    api = start(settings)
    id = api.create()["id"]
    made = api.ok(add(api, id, 0, "box", size=[20, 10, "2 * 3 mm"]))["project"]
    (body,), (box,) = made["parts"], made["timeline"]["features"]
    assert body["body"] == box["id"] and body["exact"] and body["bounds"]["size"] == [20, 10, 6]
    assert box["params"]["size"] == [20, 10, "2 * 3 mm"] and box["status"] == "ok"

    edges = [{"point": [10.0, 0.0, 6.0]}]
    made = api.ok(add(api, id, 1, "fillet", body=box["id"], edges=edges, radius="1 mm", radius_end=2))[
        "project"
    ]
    fillet = made["timeline"]["features"][1]
    assert fillet["params"]["edges"][0]["kind"] == "line"  # the engine's own notes
    # They go back with an edit, and what is left out is removed.
    change = {"body": box["id"], "edges": fillet["params"]["edges"], "radius": 1.5}
    feature = {"type": "fillet", "params": change}
    made = api.ok(api.command(id, 2, action="edit_feature", id=fillet["id"], feature=feature))["project"]
    assert made["timeline"]["features"][1]["params"] == change
    assert made["history"]["undoLabel"] == "Edit Feature"

    api.ok(api.command(id, 3, action="rename_feature", id=fillet["id"], name="Soft edge"))
    api.ok(api.command(id, 4, action="suppress_feature", id=fillet["id"], suppressed=True))
    made = api.ok(api.command(id, 5, action="set_marker", position=1))["project"]
    assert [f["status"] for f in made["timeline"]["features"]] == ["ok", "rolled_back"]
    assert made["timeline"]["marker"] == 1
    api.ok(api.command(id, 6, action="set_marker", position=2))
    api.ok(api.command(id, 7, action="suppress_feature", id=fillet["id"], suppressed=False))
    assert error(api.command(id, 8, action="move_feature", id=box["id"], position=1)) == (
        422,
        "command_failed",
    )
    assert error(api.command(id, 8, action="edit_feature", id=box["id"], feature=feature)) == (
        422,
        "command_failed",
    )
    assert error(api.command(id, 8, action="edit_feature", id=99, feature=feature)) == (422, "command_failed")

    timeline = api.ok(api.save(id, 8))["timeline"]
    start.stop(api)
    api = start(settings)
    assert api.get(id)["timeline"] == timeline
    made = api.ok(api.command(id, 8, action="delete_feature", id=box["id"]))["project"]
    (left,) = made["timeline"]["features"]
    assert left["name"] == "Soft edge" and left["status"] == "error" and left["error"]


def test_every_kind_of_feature_is_made_and_edited(api):
    """What the engine keeps of a feature goes back with an edit, so a dialog can send it unchanged."""
    id = api.create()["id"]
    state = api.get(id)

    def run(**action):
        nonlocal state
        state = api.ok(api.command(id, state["revision"], **action))["project"]
        return state["timeline"]["features"]

    def make(type, **params):
        return run(action="add_feature", feature={"type": type, "params": params})[-1]

    def draw(on, *curves):
        run(action="create_sketch", on=on)
        number = state["timeline"]["features"][-1]["id"]
        run(action="add_curves", sketch=number, curves=list(curves))
        return number

    def line(*ends):
        return {"type": "line", "start": ends[0], "end": ends[1]}

    def circle(at, diameter):
        return {"type": "circle", "center": at, "diameter": diameter}

    box = make("box", size=[40, 20, 10])["id"]
    lid = make("box", corner=[0, 0, 50], size=[40, 20, 10])["id"]
    rod = make("cylinder", center=[100, 0, 0], diameter=10, height=30)["id"]
    top, side = {"point": [20.0, 10.0, 10.0]}, {"point": [40.0, 10.0, 5.0]}
    round_face = {"point": [105.0, 0.0, 15.0]}
    points = draw("XY", {"type": "point", "at": [5.0, 5.0]}, {"type": "point", "at": [35.0, 5.0]})
    path = draw("XZ", line([0.0, 100.0], [30.0, 100.0]))
    small = draw("XY", circle([200.0, 0.0], 10))
    plane = make("plane", base="XY", offset=20)
    big = draw({"plane": plane["id"]}, circle([200.0, 0.0], 20))
    axis = make("axis", edge={"body": rod, "point": [105.0, 0.0, 30.0]})
    assert axis["params"]["edge"]["relative"]  # the engine's own notes
    assert plane["params"]["offset"] == 20

    kinds = [
        ("plane", {"base": plane["name"], "offset": 3}),
        ("plane", {"base": {"body": box, **side}, "base2": "YZ"}),
        ("plane", {"base": "XZ", "angle": 30, "about": {"feature": axis["id"]}}),
        ("plane", {"tangent": {"body": rod, **round_face}, "offset": 1}),
        ("plane", {"path": {"sketch": path}, "position": 0.5}),
        ("plane", {"points": [[0, 0, 0], [10, 0, 1], [0, 10, 0]]}),
        ("axis", {"from": [0, 0, 0], "to": [1, 1, 1]}),
        ("axis", {"line": {"origin": [1, 2, 3], "direction": [0, 0, 1]}}),
        ("axis", {"face": {"body": rod, **round_face}}),
        ("axis", {"plane": "XY", "plane2": "XZ"}),
        ("sweep", {"sketch": small, "path": {"sketch": path}, "orientation": "parallel"}),
        ("loft", {"sections": [small, big], "ruled": True}),
        ("rib", {"path": {"sketch": path}, "thickness": 2, "depth": 5}),
        ("pipe", {"path": {"sketch": path}, "diameter": 6, "thickness": 1, "section": "square"}),
        (
            "coil",
            {
                "axis": {"feature": axis["id"]},
                "diameter": 30,
                "section_size": 2,
                "revolutions": 2,
                "pitch": 5,
            },
        ),
        ("torus", {"center": [0, 0, 200], "diameter": 40, "tube_diameter": 10}),
        (
            "hole",
            {
                "body": box,
                "point": [20, 10, 10],
                "diameter": 5,
                "depth": 4,
                "hole_type": "countersink",
                "csink_diameter": 8,
            },
        ),
        ("hole", {"body": box, "sketch": points, "diameter": 2}),
        ("thread", {"body": rod, "faces": [round_face], "pitch": 2, "length": 10}),
        ("press_pull", {"body": box, "faces": [side], "distance": 2}),
        ("draft", {"body": lid, "faces": [{"point": [40.0, 10.0, 55.0]}], "plane": "XY", "angle": 3}),
        ("split_face", {"body": lid, "faces": [{"point": [20.0, 10.0, 60.0]}], "plane": "YZ", "offset": 20}),
        (
            "replace_face",
            {"body": lid, "faces": [{"point": [5.0, 5.0, 60.0]}], "to": {"plane": "XY", "offset": 65}},
        ),
        ("mirror", {"body": lid, "plane": {"plane": plane["id"]}, "operation": "new_body"}),
        ("rectangular_pattern", {"body": rod, "count": 2, "spacing": 30, "operation": "new_body"}),
        ("circular_pattern", {"body": rod, "axis": "Y", "count": 3, "operation": "new_body"}),
        ("path_pattern", {"body": rod, "path": {"sketch": path}, "count": 2, "operation": "new_body"}),
        ("move", {"body": lid, "translate": [0, 0, 5], "axis": "Z", "angle": 90, "copy": True}),
        # As the handles in the browser send it.
        (
            "move",
            {
                "body": lid,
                "center": [20.0, 10.0, 55.0],
                "translate": [0.0, 1.5, 0.0],
                "axis": [0.6, 0.0, 0.8],
                "angle": -33.5,
                "scale": 0.5,
            },
        ),
        (
            "align",
            {"body": lid, "face": {"point": [1.0, 10.0, 50.0]}, "to": {"body": box, **top}, "offset": 1},
        ),
        ("scale", {"body": rod, "factor_x": 2}),
        ("split", {"body": box, "plane": "YZ", "offset": 20}),
    ]
    for type, params in kinds:
        made = make(type, **params)
        assert made["status"] == "ok", (type, made["error"])
        assert params.keys() <= made["params"].keys()
        features = run(action="edit_feature", id=made["id"], feature={"type": type, "params": made["params"]})
        assert features[-1]["params"] == made["params"], type
        run(action="delete_feature", id=made["id"])

    # The face of a hole goes, and with it the hole. The space in a closed box is filled.
    make("hole", body=box, point=[20, 10, 10], diameter=6)
    make("delete_faces", body=box, faces=[{"point": [23.0, 10.0, 5.0]}])
    make("shell", body=box, thickness=2)
    assert make("boundary_fill", tools=[box], removeTools=True)["status"] == "ok"
    # What is left out goes: a hole of a certain depth becomes one through everything.
    deep = make("hole", body=rod, point=[100, 0, 30], diameter=3, depth=5)
    params = {k: v for k, v in deep["params"].items() if k != "depth"}
    assert (
        "depth"
        not in run(action="edit_feature", id=deep["id"], feature={"type": "hole", "params": params})[-1][
            "params"
        ]
    )


def test_user_parameters_drive_the_features(start, settings):
    api = start(settings)
    id = api.create()["id"]
    api.ok(api.command(id, 0, action="set_parameter", name="width", expression="3 cm", comment="of the box"))
    api.ok(api.command(id, 1, action="set_parameter", name="half", expression="width / 2"))
    api.ok(add(api, id, 2, "box", size=["width", "half", 5]))
    made = api.ok(api.command(id, 3, action="set_parameter", name="width", expression="40"))["project"]
    assert made["parts"][0]["bounds"]["size"] == [40, 20, 5]
    assert made["timeline"]["parameters"] == [
        {"name": "width", "expression": "40", "comment": "of the box", "value": 40.0},
        {"name": "half", "expression": "width / 2", "comment": "", "value": 20.0},
    ]
    for name, expression in (("width", "half"), ("mm", "1"), ("other", "missing + 1")):
        refused = api.command(id, 4, action="set_parameter", name=name, expression=expression)
        assert error(refused) == (422, "command_failed")
    assert error(api.command(id, 4, action="set_parameter", name="1 x", expression="1")) == (
        422,
        "invalid_request",
    )
    assert error(api.command(id, 4, action="remove_parameter", name="nothing")) == (422, "command_failed")

    parameters = api.ok(api.save(id, 4))["timeline"]["parameters"]
    start.stop(api)
    api = start(settings)
    assert api.get(id)["timeline"]["parameters"] == parameters
    made = api.ok(api.command(id, 4, action="remove_parameter", name="width"))["project"]
    (left,) = made["timeline"]["parameters"]
    assert "value" not in left and "width" in left["error"]
    (box,) = made["timeline"]["features"]
    assert box["status"] == "error" and "width" in box["error"]


def test_a_preview_changes_nothing(api):
    id = api.create()["id"]
    api.ok(add(api, id, 0, "box", size=[20, 10, 5]))
    before = api.get(id)
    box = before["parts"][0]["body"]

    def preview(type, revision=1, **params):
        command = {"action": "add_feature", "feature": {"type": type, "params": params}}
        body = {"expectedRevision": revision, "command": command}
        return api.http.post(f"/api/v1/projects/{id}/preview", json=body)

    with api.events(id) as tab:
        tab.receive_json()
        edges = [{"point": [10.0, 0.0, 5.0]}]
        layout, data = read_mesh(preview("fillet", body=box, edges=edges, radius=1))
        assert [p["part"] for p in layout["parts"]] == [before["parts"][0]["id"]]
        sizes = ("positionBytes", "indexBytes", "segmentBytes")
        assert len(data) == sum(p[k] for p in layout["parts"] for k in sizes)
        assert error(preview("fillet", body=box, edges=edges, radius=50)) == (422, "command_failed")
        assert error(preview("box", revision=0, size=[1, 1, 1])) == (409, "stale_revision")
        assert api.get(id) == {**before, "viewers": 1}
        # What was previewed is what is made, and only that is an event.
        made = api.ok(add(api, id, 1, "fillet", body=box, edges=edges, radius=1))["project"]
        assert made["parts"][0]["geometry"] == layout["parts"][0]["geometry"]
        assert tab.receive_json()["revision"] == 2


def test_a_click_names_an_edge_or_a_face(api):
    id = api.with_scan()["id"]
    api.ok(add(api, id, 1, "box", size=[20, 10, 5], corner=[1000, 1000, 1000]))
    scan, box = api.get(id)["parts"]

    def pick(x, y, kind, z=2000.0, **fields):
        ray = {"origin": [x, y, z], "direction": [0.0, 0.0, -1.0]}
        body = {"expectedRevision": 2, "kind": kind, **ray, **fields}
        return api.http.post(f"/api/v1/projects/{id}/pick", json=body)

    edge = api.ok(pick(1003.0, 1000.2, "edge", among=[{"point": [1010.0, 1000.0, 1005.0]}, 0]))
    assert edge["body"] == box["body"] and edge["point"] == [1010.0, 1000.0, 1005.0]
    assert 0 in edge["same"]
    assert error(pick(-5000.0, 0.0, "edge")) == (422, "command_failed")
    middle = [(a + b) / 2 for a, b in zip(scan["bounds"]["min"], scan["bounds"]["max"], strict=True)]
    found = api.ok(pick(middle[0] + 0.1, middle[1] + 0.1, "face"))
    assert found["part"] == scan["id"] and found["body"] is None
    axis = api.ok(pick(1003.0, 1000.2, "axis", tolerance=1.0))
    assert abs(axis["axis"]["direction"][0]) == 1 and axis["on"]["edge"]["body"] == box["body"]
    assert api.ok(pick(1003.0, 1004.0, "plane"))["body"] == box["body"]
    assert error(pick(1003.0, 1004.0, "vertex")) == (422, "invalid_request")


def test_a_sketch_is_drawn_edited_and_made_solid(start, settings):
    api = start()
    id = api.create()["id"]

    def sketch(number, revision):
        url = f"/api/v1/projects/{id}/sketches/{number}"
        return api.http.get(url, params={"revision": revision})

    made = api.ok(api.command(id, 0, action="create_sketch", on="XY"))
    number = made["result"]["id"]
    assert made["project"]["timeline"]["features"][0]["type"] == "sketch"
    assert made["project"]["parts"][0]["sketch"] == number
    layout, data = read_mesh(sketch(number, 1))
    assert (layout["curves"], layout["profiles"], data) == ([], [], b"")

    curves = [
        {"type": "rectangle", "corner": [0.0, 0.0], "width": "2 * 10 mm", "height": 10},
        {"type": "circle", "center": [5.0, 5.0], "diameter": 4},
        {"type": "line", "start": [30.0, 0.0], "end": [40.0, 0.0]},
        {"type": "tangent_arc", "from": {"curve": 5, "point": "end"}, "end": [40.0, 10.0]},
    ]
    api.ok(api.command(id, 1, action="add_curves", sketch=number, curves=curves))
    layout, data = read_mesh(sketch(number, 2))
    assert [c["kind"] for c in layout["curves"]] == ["line"] * 4 + ["circle", "line", "arc"]
    assert layout["plane"]["normal"] == [0, 0, 1]
    assert sum(p["area"] for p in layout["profiles"]) == pytest.approx(200)
    assert len(data) == sum(p["positionBytes"] + p["indexBytes"] for p in layout["profiles"])
    assert error(sketch(number, 1)) == (409, "stale_revision")
    assert error(sketch(99, 2)) == (422, "command_failed")

    points = [[15.0, 5.0]]
    made = api.ok(add(api, id, 2, "extrude", sketch=number, points=points, distance=5))["project"]
    body = made["parts"][-1]
    assert body["bounds"]["size"] == [20, 10, 5]
    face = {"body": body["body"], "point": [15.0, 5.0, 5.0]}
    second = api.ok(api.command(id, 3, action="create_sketch", on=face, offset="1 mm"))["result"]["id"]
    assert read_mesh(sketch(second, 4))[0]["plane"]["origin"][2] == 6
    api.ok(api.command(id, 4, action="undo"))
    lid = api.ok(add(api, id, 5, "box", corner=[0, 0, 20], size=[20, 10, 5]))["project"]["parts"][-1]["body"]
    to = {"body": lid, "faces": [{"point": [15.0, 5.0, 20.0]}]}
    extrude = {"extent": "to_object", "to": to, "points": [[5.0, 5.0]]}
    made = api.ok(add(api, id, 6, "extrude", sketch=number, **extrude))["project"]
    assert made["parts"][-1]["bounds"]["size"][2] == pytest.approx(20)
    assert made["timeline"]["features"][3]["params"]["to"]["faces"][0]["kind"] == "plane"
    api.ok(add(api, id, 7, "revolve", sketch=number, points=[[15.0, 5.0]], axis={"line": 5}, angle=90))

    # The sketch is edited without what was made from it. A save in the meantime stores the whole timeline.
    pick = {"origin": [15.0, 5.0, 99.0], "direction": [0.0, 0.0, -1.0], "pick": "body", "tolerance": 0.1}
    api.ok(api.command(id, 8, action="keep_dimension", picks=[pick, pick], show="distance"))
    before = api.get(id)
    edited = api.ok(api.command(id, 9, action="edit_sketch", sketch=number))["project"]
    assert edited["timeline"]["editing"] == number and edited["timeline"]["marker"] == 1
    assert [p["kind"] for p in edited["parts"]] == ["sketch"]
    api.ok(api.command(id, 10, action="add_curves", sketch=number, curves=curves[2:3]))
    api.ok(api.command(id, 11, action="delete_curves", sketch=number, curves=[7]))
    api.ok(api.save(id, 12))
    finished = api.ok(api.command(id, 12, action="finish_sketch"))["project"]
    assert finished["timeline"]["editing"] is None and finished["timeline"]["marker"] == 5
    assert [p["name"] for p in finished["parts"]] == [p["name"] for p in before["parts"]]
    api.ok(api.command(id, 13, action="edit_sketch", sketch=number))
    api.ok(api.save(id, 14))
    assert api.get(id)["timeline"]["editing"] == number, "saving must leave the sketch in edit mode"
    summary = api.ok(api.http.get("/api/v1/projects"))["projects"][0]
    start.stop(api)
    checked = asyncio.run(verify.verify(settings, settings.data))
    assert checked["ok"], checked["problems"]
    api = start()
    again = api.get(id)
    assert again["timeline"]["editing"] is None and again["timeline"]["marker"] == 5
    assert summary["parts"] == len(again["parts"]) == len(before["parts"])
    assert summary["triangles"] > 0


def test_a_sketch_is_constrained_and_changed(api):
    id = api.create()["id"]
    number = api.ok(api.command(id, 0, action="create_sketch", on="XY"))["result"]["id"]
    url = f"/api/v1/projects/{id}/sketches"
    revision = 1

    def change(action, **fields):
        nonlocal revision
        answer = api.command(id, revision, action=action, sketch=number, **fields)
        revision += answer.status_code == 200
        return answer

    def attempt(action, **fields):
        body = {"expectedRevision": revision, "command": {"action": action, "sketch": number, **fields}}
        return api.http.post(f"{url}/try", json=body)

    def piece(tool, curve, at):
        body = {"expectedRevision": revision, "tool": tool, "curve": curve, "at": at}
        return api.ok(api.http.post(f"{url}/{number}/piece", json=body))

    def shown():
        return read_mesh(api.http.get(f"{url}/{number}", params={"revision": revision}))[0]

    lines = [
        {"type": "line", "start": [0.0, 0.0], "end": [21.0, 1.0]},
        {"type": "line", "start": [21.0, 1.0], "end": [20.0, 30.0]},
    ]
    api.ok(change("add_curves", curves=lines))
    free = shown()["degreesOfFreedom"]
    api.ok(
        change(
            "add_constraints",
            constraints=[
                {"type": "horizontal", "curve": 0},
                {"type": "perpendicular", "curves": [0, 1]},
                {"type": "length", "curve": 0, "value": "2 * 10 mm"},
                {"type": "coincident", "points": ["origin", {"curve": 0, "point": "start"}]},
            ],
        )
    )
    sketch = shown()
    assert [c["index"] for c in sketch["constraints"]] == [0, 1, 2, 3]
    assert sketch["constraints"][2]["value"] == "2 * 10 mm"
    assert sketch["constraints"][2]["resolved"] == 20
    assert sketch["degreesOfFreedom"] == 1 < free
    assert sketch["curves"][0]["points"][1] == pytest.approx([20, 0], abs=1e-6)

    # What does not fit is refused with its reason, also when it is only tried.
    extra = [{"type": "vertical", "curve": 0}]
    for refused in (
        change("add_constraints", constraints=extra),
        attempt("add_constraints", constraints=extra),
    ):
        assert error(refused) == (422, "command_failed") and refused.json()["error"]["message"]
    assert shown() == sketch

    top = {"point": {"curve": 1, "point": "end"}, "to": [35.0, 40.0]}
    held = attempt("move_point", **top)
    assert error(held) == (422, "command_failed")
    top["to"] = [20.0, 40.0]
    moved = api.ok(attempt("move_point", **top))
    assert moved["curves"][1]["points"][1] == pytest.approx([20, 40], abs=1e-6)
    assert api.get(id)["revision"] == revision and shown() == sketch, "nothing of it stays"
    api.ok(change("move_point", **top))
    assert shown()["curves"] == moved["curves"]
    api.ok(change("edit_constraint", index=2, value=25))
    assert shown()["curves"][0]["points"][1] == pytest.approx([25, 0], abs=1e-6)
    api.ok(change("remove_constraint", index=2))
    assert [c["type"] for c in shown()["constraints"]] == ["horizontal", "perpendicular", "coincident"]

    count = 2

    def adds(more, action, **fields):
        nonlocal count
        count += more
        api.ok(change(action, **fields))
        assert len(shown()["curves"]) == count, action

    adds(1, "fillet_corner", curves=[0, 1], radius=3.0)
    adds(1, "add_curves", curves=[{"type": "line", "start": [10.0, -5.0], "end": [10.0, 5.0]}])
    line = count - 1
    bottom = next(c["index"] for c in shown()["curves"] if c["points"][0] == pytest.approx([0, 0], abs=1e-6))
    left = piece("break", bottom, [2.0, 0.0])
    assert left["breakable"] and left["points"][1] == pytest.approx([10, 0], abs=1e-6)
    assert not piece("extend", line, [10.0, 5.0])["extendable"]
    adds(0, "trim_curve", curve=line, at=[10.0, 4.0])
    adds(1, "break_curve", curve=bottom, at=[2.0, 0.0])
    circle = [{"type": "circle", "center": [60.0, 0.0], "diameter": 4}]
    adds(1, "add_curves", curves=circle)
    circle = count - 1
    adds(1, "offset_curves", curves=[circle], distance=1.0)
    adds(1, "mirror_curves", curves=[circle], line=line - 1)
    adds(3, "circular_pattern", curves=[circle], center=[60.0, 20.0], count=4)
    adds(5, "rectangular_pattern", curves=[circle], count_x=3, spacing_x=10.0, count_y=2, spacing_y=-10.0)
    adds(1, "move_curves", curves=[circle], dx=-30.0, dy=50.0, copy=True)
    copied = count - 1
    adds(0, "scale_curves", curves=[copied], factor=2.0)
    assert shown()["curves"][copied]["radius"] == pytest.approx(4)
    adds(0, "stretch_sketch", window=[[20.0, 40.0], [40.0, 60.0]], dx=5.0)
    adds(0, "set_construction", curves=[copied], construction=True)
    assert shown()["curves"][copied]["construction"]

    # Edges of a body that comes before the sketch.
    api.ok(change("delete_curves", curves=list(range(count))))
    count = 0
    api.ok(api.command(id, revision, action="finish_sketch"))
    box = api.ok(add(api, id, revision + 1, "box", size=[20, 10, 5]))["project"]["parts"][-1]["body"]
    revision += 2
    made = api.ok(api.command(id, revision, action="create_sketch", on="XY", offset=2))
    number, revision = made["result"]["id"], revision + 1
    adds(1, "project_edges", body=box, edges=[{"point": [10.0, 0.0, 5.0]}])
    adds(4, "intersect_body", body=box)


DAT = """Test section
1.0  0.0
0.5  0.06
0.1  0.04
0.0  0.0
0.1 -0.03
0.5 -0.04
1.0  0.0
"""


def test_every_kind_of_curve_is_drawn(api):
    id = api.create()["id"]
    number = api.ok(api.command(id, 0, action="create_sketch", on="XY"))["result"]["id"]
    revision, count = 1, 0
    arc = {"center": [0.0, 0.0], "start_angle": 0, "end_angle": 90}
    corners = [[0.0, 0.0], [10.0, 20.0], [20.0, 0.0], [30.0, 10.0]]
    for curve, kinds in (
        ({"type": "line", "start": [0.0, 0.0], "end": [50.0, 0.0]}, ["line"]),
        ({"type": "line", "start": [0.0, 0.0], "end": [0.0, 50.0]}, ["line"]),
        ({"type": "tangent_circle", "curves": [0, 1], "near": [10.0, 10.0]}, ["circle"]),
        (
            {"type": "polygon", "mode": "edge", "start": [0.0, 0.0], "end": [5.0, 0.0], "sides": 3},
            ["line"] * 3,
        ),
        (
            {"type": "polygon", "mode": "circumscribed", "center": [0.0, 0.0], "radius": 5, "sides": 4},
            ["line"] * 4,
        ),
        ({"type": "slot", "mode": "overall", "start": [0.0, 0.0], "end": [30.0, 0.0], "width": 4}, None),
        (
            {
                "type": "slot",
                "mode": "center_point",
                "center": [0.0, 0.0],
                "end": [9.0, 0.0],
                "width": "2 mm",
            },
            None,
        ),
        ({"type": "arc_slot", "radius": 20, "width": 4, **arc}, ["arc"] * 4),
        ({"type": "elliptical_arc", "major_radius": 20, "minor_radius": 10, **arc}, ["elliptical_arc"]),
        (
            {"type": "conic", "start": [0.0, 0.0], "end": [20.0, 0.0], "apex": [10.0, 9.0], "rho": 0.4},
            ["conic"],
        ),
        ({"type": "control_spline", "points": corners}, ["spline"]),
        ({"type": "control_spline", "points": corners, "closed": True, "degree": 2}, ["spline"]),
        ({"type": "text", "at": [0.0, 60.0], "text": "Rev 2", "height": 10, "angle": 30}, ["text"]),
        ({"type": "airfoil", "at": [0.0, 80.0], "naca": "2412", "chord": "100 mm", "angle": -4}, None),
        ({"type": "airfoil", "at": [0.0, 99.0], "dat": DAT, "chord": 50}, None),
    ):
        api.ok(api.command(id, revision, action="add_curves", sketch=number, curves=[curve]))
        revision += 1
        answer = api.http.get(f"/api/v1/projects/{id}/sketches/{number}", params={"revision": revision})
        shown = read_mesh(answer)[0]
        added = [c["kind"] for c in shown["curves"][count:]]
        assert added == kinds if kinds else added, curve
        count += len(added)
    letters = next(c for c in shown["curves"] if c["kind"] == "text")
    assert len(letters["outlines"]) >= 4, "a font is installed"
    for wrong in (
        {"type": "polygon", "sides": 4},
        {"type": "conic", "start": [0.0, 0.0], "end": [20.0, 0.0], "apex": [10.0, 9.0], "rho": 1.5},
        {"type": "airfoil", "at": [0.0, 0.0], "chord": 50, "dat": "/etc/passwd"},
        {"type": "airfoil", "at": [0.0, 0.0], "chord": 50},
    ):
        answer = api.command(id, revision, action="add_curves", sketch=number, curves=[wrong])
        assert error(answer) == (422, "command_failed"), wrong


def test_a_sketch_lies_on_a_scan_or_stands_across_it(api):
    id = api.with_scan()["id"]
    (scan,) = api.get(id)["parts"]
    middle = [(a + b) / 2 for a, b in zip(scan["bounds"]["min"], scan["bounds"]["max"], strict=True)]
    ray = {"origin": [middle[0], middle[1], 1000.0], "direction": [0.0, 0.0, -1.0], "tolerance": 0.5}
    revision = api.get(id)["revision"]
    found = api.http.post(
        f"/api/v1/projects/{id}/pick", json={"expectedRevision": revision, "kind": "sketch", **ray}
    )
    hit = api.ok(found)
    assert (hit["part"], hit["body"], hit["flat"], hit["near"]) == (scan["id"], None, False, False)

    def shown(**fields):
        nonlocal revision
        on = {"part": scan["id"], "point": hit["point"], **fields}
        made = api.ok(api.command(id, revision, action="create_sketch", on=on))
        revision += 1
        url = f"/api/v1/projects/{id}/sketches/{made['result']['id']}"
        return read_mesh(api.http.get(url, params={"revision": revision}))[0]

    over = shown()
    assert abs(over["plane"]["normal"][2]) > 0.9 and over["surface"] == []
    assert shown(facing=[0.0, 0.0, -1.0])["plane"]["normal"][2] < -0.9
    fin = shown(across=True, angle=30.0)
    assert abs(fin["plane"]["xDir"][2]) > 0.9, "x goes away from the scan"
    assert fin["surface"] and all(len(line) > 1 for line in fin["surface"])
    api.ok(api.command(id, revision, action="select_brush", view=FROM_ABOVE, path=[[0.5, 0.5]], radius=15.0))
    revision += 1
    api.ok(api.command(id, revision, action="create_sketch", on={"part": scan["id"], "useSelection": True}))
    refused = api.command(id, revision + 1, action="create_sketch", on={"part": 99})
    assert error(refused) == (422, "command_failed")


def test_a_sketch_goes_on_a_construction_plane():
    where = {"on": {"plane": 3}, "offset": "2 mm"}
    action = TypeAdapter(Action).validate_python({"action": "create_sketch", **where})
    assert to_command(action, "", None, {}) == ("sketch.create", {"plane": {"plane": 3}, "offset": "2 mm"})


def test_an_expression_has_a_value(api):
    id = api.create()["id"]

    def value(expression):
        body = {"expectedRevision": 0, "expression": expression}
        return api.http.post(f"/api/v1/projects/{id}/evaluate", json=body)

    assert api.ok(value("1 in + 2 * 3")) == {"value": pytest.approx(31.4)}
    assert error(value("wide")) == (422, "command_failed")
    assert error(value("")) == (422, "invalid_request")


def test_an_imported_solid_becomes_a_body(api):
    id = api.create()["id"]
    asset = api.ok(api.upload(id, "box.brep", (REPO / "web/tests/box.brep").read_bytes()))
    api.ok(api.command(id, 0, action="import", asset=asset["id"]))
    part = api.get(id)["parts"][0]
    made = api.ok(api.command(id, 1, action="convert_to_body", part=part["id"]))["project"]
    old, new = made["parts"]
    assert (
        not old["visible"] and new["body"] and new["bounds"]["size"] == pytest.approx(old["bounds"]["size"])
    )
    (feature,) = made["timeline"]["features"]
    assert feature["type"] == "base_body" and feature["params"] is None  # not editable here
    api.ok(add(api, id, 2, "sphere", diameter=1, operation="join"))


def test_events_tell_other_tabs(api):
    state = api.with_scan()
    id = state["id"]
    with api.events(id) as tab:
        assert tab.receive_json()["revision"] == 1
        api.ok(api.command(id, 1, action="rename", part=state["parts"][0]["id"], name="New"))
        assert tab.receive_json()["revision"] == 2
        api.ok(api.save(id, 2))
        saving, saved = tab.receive_json(), tab.receive_json()
        assert (saving["saving"], saving["savedRevision"], saving["savedAt"]) == (True, None, None)
        # The revision stays the same, so the event itself must say what was saved and when.
        assert (saved["saving"], saved["dirty"], saved["savedRevision"]) == (False, False, 2)
        assert saved["savedAt"] == api.get(id)["savedAt"] is not None
        api.kill_worker(id)
        assert tab.receive_json() == {"type": "session_lost"}


def test_a_loss_noticed_by_a_request_is_told_to_every_tab(api, monkeypatch):
    state = api.with_scan()
    id, part = state["id"], state["parts"][0]["id"]
    with api.events(id) as one, api.events(id) as two:
        assert one.receive_json()["revision"] == two.receive_json()["revision"] == 1

        async def request(*_, **__):
            raise WorkerLost("The worker ended")

        # The request notices it before the task that watches the process does.
        worker = api.http.app.state.sessions.open[id].worker
        monkeypatch.setattr(worker, "request", request)
        lost = api.command(id, 1, action="rename", part=part, name="New")
        assert error(lost) == (503, "session_lost")
        assert one.receive_json() == two.receive_json() == {"type": "session_lost"}
        # A lost process that still runs is ended, or opening the project again would wait for it (CAD-448).
        assert api.get(id)["lostChanges"] and not worker.alive


@pytest.mark.parametrize(
    "command",
    [
        {"action": "execute", "name": "project.save", "params": {"path": "/etc/passwd"}},
        {"action": "import", "path": "/etc/passwd"},
        {"action": "import", "asset": "../../../etc/passwd"},
        {"action": "rename", "part": 1, "name": "x", "extra": 1},
        {"action": "rename", "part": 1, "name": ""},
        {"action": "add_feature", "feature": {"type": "import", "params": {"path": "/etc/passwd"}}},
        {"action": "add_feature", "feature": {"type": "box", "params": {"size": [1, 1, 1], "path": "/etc"}}},
        {"action": "add_feature", "feature": {"type": "box", "params": {"size": [1, 1]}}},
        {"action": "add_feature", "feature": {"type": "box", "params": {"size": [1, 1, "1\n1"]}}},
        {"action": "add_feature", "feature": {"type": "fillet", "params": {"body": 1, "edges": []}}},
        {"action": "create_sketch", "on": "/etc/passwd"},
        {"action": "add_curves", "sketch": 1, "curves": [{"type": "airfoil", "dat": "x"}]},
        {
            "action": "add_curves",
            "sketch": 1,
            "curves": [{"type": "line", "start": [0.0, 0.0], "end": [1.0]}],
        },
        {"action": "add_constraints", "sketch": 1, "constraints": [{"type": "glued", "curve": 1}]},
        {"action": "move_point", "sketch": 1, "point": "origin", "to": [1.0, 1.0]},
        {"action": "rectangular_pattern", "sketch": 1, "curves": [0], "count_x": 10**9},
    ],
)
def test_only_listed_actions_are_accepted(api, command):
    id = api.create()["id"]
    assert error(api.command(id, 0, **command)) == (422, "invalid_request")


def test_selftest(settings):
    result = asyncio.run(selftest.run(settings, SCAN))
    assert result["ok"] and result["triangles"] > 0


def test_verify_finds_damage_in_a_copy_of_the_data(start, settings):
    api = start()
    id = api.with_scan()["id"]
    api.ok(api.save(id, 1))
    api.create("Never saved")
    start.stop(api)
    result = asyncio.run(verify.verify(settings, settings.data))
    assert result == {"ok": True, "projects": 2, "opened": 1, "files": 2, "runs": 0, "copies": 0, "problems": []}
    file = next((settings.data / "projects" / id).iterdir())
    os.truncate(file, 100)
    result = asyncio.run(verify.verify(settings, settings.data))
    assert not result["ok"] and len(result["problems"]) == 2, "wrong checksum, and it does not open"


def test_verify_accepts_a_fitted_surface_whose_triangles_were_made_anew(start, settings):
    """The engine rebuilds what was made in the project when it opens the file. A backup with such a
    project is as good as any other, but a scan that lost triangles still is not."""
    api = start()
    state = api.with_scan()
    id, part = state["id"], state["parts"][0]["id"]
    api.ok(api.command(id, 1, action="select_brush", view=FROM_ABOVE, path=[[0.5, 0.5]], radius=15.0))
    api.ok(begin(api, id, 2, kind="smooth", part=part, tolerance=0.5))
    assert ended(api, id)["task"]["state"] == "finished"
    api.ok(api.save(id, 3))
    only_scan = api.with_scan()["id"]
    api.ok(api.save(only_scan, 1))
    start.stop(api)

    def recorded(project, **other):
        with contextlib.closing(sqlite3.connect(settings.data / "catalogue.sqlite")) as db, db:
            row = db.execute("SELECT summary FROM revisions WHERE project = ?", (project,)).fetchone()
            summary = json.dumps(json.loads(row[0]) | other)
            db.execute("UPDATE revisions SET summary = ? WHERE project = ?", (summary, project))
        return asyncio.run(verify.verify(settings, settings.data))["problems"]

    assert recorded(id) == []
    assert recorded(id, triangles=9) == [], "as after another version of the engine"
    assert len(recorded(id, parts=1)) == 1
    recorded(id, parts=2)
    assert len(recorded(only_scan, triangles=9)) == 1


def test_verify_finds_a_save_the_catalogue_lost(start, settings):
    api = start()
    kept, lost = api.with_scan("Kept")["id"], api.with_scan("Lost")["id"]
    api.create("Never saved")
    for id in (kept, lost):
        api.ok(api.save(id, 1))
    start.stop(api)
    environment = {
        "PATH": os.environ["PATH"],
        "AEROCAD_WORKER": str(settings.worker),
        "AEROCAD_LOGIN": "0",
        "PYTHONPATH": str(Path(verify.__file__).parents[1]),
    }

    def check():
        command = [sys.executable, "-m", "aerocad_server.verify", str(settings.data)]
        done = subprocess.run(command, check=False, capture_output=True, text=True, env=environment)
        return done.returncode, json.loads(done.stdout)

    counts = {"projects": 3, "opened": 2, "files": 4, "runs": 0, "copies": 0}
    assert check() == (0, {"ok": True, **counts, "problems": []})
    with contextlib.closing(sqlite3.connect(settings.data / "catalogue.sqlite")) as db, db:
        db.execute("DELETE FROM revisions WHERE project = ?", (lost,))
    code, result = check()
    assert code == 1 and result["opened"] == 1
    assert result["problems"] == [f"project {lost}: its last save, revision 1, is not in the catalogue"]


def broken_box():
    """10 x 20 x 30 with the top missing, one triangle turned over and one there twice."""
    corners = [(x, y, z) for x in (0, 10) for y in (0, 20) for z in (0, 30)]
    faces = [
        (0, 2, 6),
        (0, 6, 4),
        (0, 4, 5),
        (0, 5, 1),
        (2, 3, 7),
        (2, 7, 6),
        (0, 1, 3),
        (0, 3, 2),
        (4, 6, 7),
    ]
    faces += [(4, 5, 7), (4, 6, 7)]  # the first of these should be (4, 7, 5)
    body = b"".join(struct.pack("<12fH", 0, 0, 0, *(v for i in f for v in corners[i]), 0) for f in faces)
    return bytes(80) + struct.pack("<I", len(faces)) + body


def test_scan_tools_check_repair_scale_and_orient(api):
    id = api.create()["id"]
    asset = api.ok(api.upload(id, "box.stl", broken_box()))
    part = api.ok(api.command(id, 0, action="import", asset=asset["id"]))["project"]["parts"][0]["id"]
    revision = 1

    def check(at=None):
        return api.http.get(f"/api/v1/projects/{id}/parts/{part}/check", params={"revision": at or revision})

    def run(action, **fields):
        nonlocal revision
        answer = api.ok(api.command(id, revision, action=action, part=part, **fields))
        revision = answer["revision"]
        return answer["result"], answer["project"]["parts"][0]["bounds"]

    found = api.ok(check())
    assert found["triangles"] == 11 and found["duplicateTriangles"] == 1 and not found["closed"]
    assert found["inconsistentEdges"] > 0 and found["boundaryEdges"] > 0
    assert api.get(id)["revision"] == 1

    result, _ = run("repair", mergeDistance=0.0, maxHoleEdges=200)
    assert result["filledHoles"] == 1 and result["flippedTriangles"] == 1 and result["removedDuplicates"] == 1
    assert error(check(1)) == (409, "stale_revision")
    found = api.ok(check())
    assert found["closed"] and found["triangles"] == 12 and found["inconsistentEdges"] == 0
    assert run("flip_normals")[0] == {}

    result, bounds = run("convert_units", units="cm")
    assert result == {"factor": 10} and bounds["size"] == pytest.approx([100, 200, 300])
    result, bounds = run("calibrate", a=[0.0, 0.0, 0.0], b=[100.0, 0.0, 0.0], distance=1.0, units="in")
    assert result["factor"] == pytest.approx(0.254) and bounds["size"] == pytest.approx([25.4, 50.8, 76.2])

    # The side at X = 0 becomes the floor.
    side = [[0.0, 0.0, 0.0], [0.0, 50.0, 0.0], [0.0, 0.0, 50.0], [0.0, 50.0, 50.0]]
    result, bounds = run("align", points=side, target="xy")
    assert result["fitRms"] == pytest.approx(0, abs=1e-6)
    assert bounds["size"][2] == pytest.approx(25.4)
    assert run("place", onFloor=True)[1]["min"][2] == pytest.approx(0, abs=1e-4)
    bounds = run("place", onFloor=False)[1]
    assert [a + b for a, b in zip(bounds["min"], bounds["max"], strict=True)] == pytest.approx(
        [0, 0, 0], abs=1e-4
    )

    # A quarter turn about its middle, which is the origin now.
    before = bounds["size"]
    bounds = run("move", translate=[1.0, 0.0, 100.0], axis=[1.0, 0.0, 0.0], angle=90.0)[1]
    assert bounds["size"] == pytest.approx([before[0], before[2], before[1]], abs=1e-3)
    assert bounds["min"][2] + bounds["max"][2] == pytest.approx(200, abs=1e-3)

    # Half the size about its middle, moved by 5 mm.
    middle, size = [(a + b) / 2 for a, b in zip(bounds["min"], bounds["max"], strict=True)], bounds["size"]
    bounds = run("move", translate=[5.0, 0.0, 0.0], scale=0.5)[1]
    assert bounds["size"] == pytest.approx([s / 2 for s in size], abs=1e-3)
    assert (bounds["min"][0] + bounds["max"][0]) / 2 == pytest.approx(middle[0] + 5, abs=1e-3)

    for _ in range(9):
        revision = api.ok(api.command(id, revision, action="undo"))["revision"]
    assert api.ok(check())["triangles"] == 11  # as it was imported


def test_a_part_is_turned_by_a_clicked_face(api):
    id = api.create()["id"]
    asset = api.ok(api.upload(id, "box.stl", broken_box()))  # 10 x 20 x 30
    before = api.ok(api.command(id, 0, action="import", asset=asset["id"]))["project"]
    part = before["parts"][0]["id"]

    def face(part=part, revision=1, **fields):
        # From +X on the side of 20 x 30 mm, unless something else is given.
        body = {"origin": [500.0, 8.0, 12.0], "direction": [-1.0, 0.0, 0.0], "mode": "down"} | fields
        path = f"/api/v1/projects/{id}/parts/{part}/face"
        return api.http.post(path, json={"expectedRevision": revision} | body)

    found = api.ok(face())
    assert found["angle"] == pytest.approx(90) and found["scale"] == 1
    assert api.get(id) == before  # it only looks
    bounds = api.ok(api.command(id, 1, action="move", part=part, **found))["project"]["parts"][0]["bounds"]
    assert bounds["size"] == pytest.approx([30, 20, 10], abs=1e-3) and bounds["min"][2] == pytest.approx(
        0, abs=1e-3
    )
    api.ok(api.command(id, 2, action="undo"))

    # On top of what the browser has not applied yet.
    waiting = {"translate": [0.0, 0.0, 7.0], "scale": 2.0}
    found = api.ok(face(revision=3, mode="front", placement=waiting))
    assert (
        found["scale"] == 2
        and found["axis"] == pytest.approx([0, 0, -1])
        and found["angle"] == pytest.approx(90)
    )

    assert error(face()) == (409, "stale_revision")
    assert error(face(revision=3, origin=[500.0, 500.0, 0.0])) == (422, "command_failed")
    assert error(face(revision=3, part=99)) == (422, "command_failed")
    # Seen from the other side of a section the face is not there.
    cut = {"origin": [5.0, 0.0, 0.0], "normal": [1.0, 0.0, 0.0]}
    assert error(face(revision=3, section=cut, origin=[500.0, 8.0, 300.0])) == (422, "command_failed")
    for bad in ({"mode": "up"}, {"placement": {"scale": 0.0}}, {"direction": [1.0]}, {"triangle": 3}):
        assert error(face(revision=3, **bad)) == (422, "invalid_request"), bad


def test_a_part_of_an_unlikely_size_is_marked(api):
    id = api.create()["id"]
    asset = api.ok(api.upload(id, "box.stl", broken_box()))
    state = api.ok(api.command(id, 0, action="import", asset=asset["id"]))["project"]
    assert state["parts"][0]["unlikelySize"] is False  # 30 mm
    metres = api.ok(api.command(id, 1, action="convert_units", part=state["parts"][0]["id"], units="um"))
    assert metres["project"]["parts"][0]["unlikelySize"] is True


def test_scan_tools_refuse_what_they_cannot_do(api):
    id = api.create()["id"]
    asset = api.ok(api.upload(id, "dome.step", SCAN.with_name("dome.step").read_bytes()))
    before = api.ok(api.command(id, 0, action="import", asset=asset["id"]))["project"]
    part = before["parts"][0]["id"]

    def refused(action, **fields):
        return error(api.command(id, 1, action=action, part=part, **fields))

    assert refused("repair") == (422, "command_failed")  # exact geometry
    assert refused("flip_normals") == (422, "command_failed")
    line = [[0.0, 0.0, 0.0], [1.0, 0.0, 0.0], [2.0, 0.0, 0.0]]
    assert refused("align", points=line, target="xy") == (422, "command_failed")
    here = [1.0, 1.0, 1.0]
    assert refused("calibrate", a=here, b=here, distance=1.0) == (422, "command_failed")
    for action, fields in (
        ("repair", {"mergeDistance": -1.0}),
        ("repair", {"maxHoleEdges": 1.5}),
        ("convert_units", {"units": "km"}),
        ("calibrate", {"a": here, "b": [1.0, 2.0], "distance": 1.0}),
        ("calibrate", {"a": here, "b": here, "distance": 0.0}),
        ("align", {"points": line[:2], "target": "xy"}),
        ("align", {"points": line, "target": "zz"}),
        ("place", {}),
        ("move", {"translate": [1.0]}),
        ("move", {"axis": "z"}),
        ("move", {"angle": 1e6}),
        ("move", {"scale": 0.0}),
    ):
        assert refused(action, **fields) == (422, "invalid_request"), (action, fields)
    check = f"/api/v1/projects/{id}/parts"
    assert error(api.http.get(f"{check}/999/check", params={"revision": 1}))[0] == 404
    assert api.get(id) == before


def test_an_area_is_selected_on_the_original_mesh(api):
    before = api.with_scan()
    id, part = before["id"], before["parts"][0]["id"]
    assert before["parts"][0]["selection"] is None
    # From above, 200 mm wide: the middle of the picture is X = Y = 0.
    view = {
        "eye": [0.0, 0.0, 500.0],
        "forward": [0.0, 0.0, -1.0],
        "up": [0.0, 1.0, 0.0],
        "fov": 40.0,
        "aspect": 1.0,
        "orthographic": True,
        "height": 200.0,
    }
    middle = [[0.5, 0.5]]
    revision = 1

    def run(action, **fields):
        nonlocal revision
        answer = api.ok(api.command(id, revision, action=action, **fields))
        revision = answer["revision"]
        return answer["result"], answer["project"]["parts"][0]["selection"]

    def drawn(at=None):
        url = f"/api/v1/projects/{id}/parts/{part}/selection"
        return api.http.get(url, params={"revision": revision if at is None else at})

    result, painted = run("select_brush", view=view, path=[[0.5, 0.5], [0.6, 0.5]], radius=8.0)
    assert result == {"id": part}
    assert 10 < painted["triangles"] < 1000 and painted["area"] > 200
    assert read_mesh(drawn())[0]["triangleCount"] == painted["triangles"]
    assert error(drawn(0)) == (409, "stale_revision")

    square = [[0.4, 0.4], [0.6, 0.4], [0.6, 0.6], [0.4, 0.6]]
    _, both = run("select_lasso", part=part, view=view, polygon=square, mode="add")
    assert both["triangles"] > painted["triangles"]
    _, rest = run("select_brush", view=view, path=[[0.5, 0.5], [0.6, 0.5]], radius=8.0, mode="subtract")
    assert rest["triangles"] < both["triangles"]
    _, grown = run("grow_selection", part=part, steps=1)
    assert grown["triangles"] > rest["triangles"]
    _, inverted = run("invert_selection", part=part)
    assert inverted["triangles"] == before["parts"][0]["triangles"] - grown["triangles"]

    api.ok(api.save(id, revision))
    assert api.get(id)["parts"][0]["selection"] == inverted
    api.kill_worker(id)
    assert api.get(id)["parts"][0]["selection"] == inverted  # it is in the saved file
    revision = api.get(id)["revision"]
    assert run("clear_selection", part=part)[1] is None
    _, region = run("select_region", view=view, path=middle, maxAngle=30.0)
    assert region["triangles"] > painted["triangles"]
    assert run("undo")[1] is None

    now = api.get(id)
    beside = view | {"eye": [5000.0, 0.0, 500.0]}
    missed = api.command(id, revision, action="select_region", view=beside, path=middle)
    assert error(missed) == (422, "command_failed")
    for bad in (
        {"action": "select_region", "view": view, "path": middle * 2},
        {"action": "select_region", "view": view, "path": middle, "maxAngle": 200.0},
        {"action": "select_brush", "view": view, "path": middle, "radius": 0.0},
        {"action": "select_brush", "view": view, "path": middle * 4001, "radius": 1.0},
        {"action": "select_brush", "view": view | {"fov": 0.0}, "path": middle, "radius": 1.0},
        {"action": "select_brush", "view": view, "path": middle, "radius": 1.0, "triangles": [1]},
        {"action": "select_lasso", "part": part, "view": view, "polygon": square[:2]},
        {"action": "grow_selection", "part": part, "steps": 1000},
    ):
        assert error(api.command(id, revision, **bad)) == (422, "invalid_request"), bad
    assert api.get(id) == now


FROM_ABOVE = {
    "eye": [0.0, 0.0, 500.0],
    "forward": [0.0, 0.0, -1.0],
    "up": [0.0, 1.0, 0.0],
    "fov": 40.0,
    "aspect": 1.0,
    "orthographic": True,
    "height": 200.0,
}


def begin(api, project, revision, request="fit-request-1", **task):
    body = {"expectedRevision": revision, "requestId": request, "task": task}
    return api.http.post(f"/api/v1/projects/{project}/tasks", json=body)


def ended(api, project, seconds=60):
    """The project when its task has ended."""
    for _ in range(seconds * 20):
        now = api.get(project)
        if now["task"]["state"] not in ("running", "stopping"):
            return now
        time.sleep(0.05)
    raise AssertionError("The task does not end")


def waves(size):
    """A rough height field as a binary STL: fitting patches to it takes a while."""
    step = 200 / size

    def point(i, j):
        z = 12 * math.sin(i * step / 9) * math.cos(j * step / 11) + ((i * 7919 + j * 104729) % 97) / 400
        return (i * step - 100, j * step - 100, z)

    out = bytearray(80) + struct.pack("<I", 2 * size * size)
    for i in range(size):
        for j in range(size):
            a, b, c, d = point(i, j), point(i + 1, j), point(i + 1, j + 1), point(i, j + 1)
            for corners in ((a, b, c), (a, c, d)):
                out += struct.pack("<12fH", 0, 0, 0, *(x for p in corners for x in p), 0)
    return bytes(out)


def test_a_surface_is_fitted_to_the_selected_area(api):
    state = api.with_scan()
    id, part = state["id"], state["parts"][0]["id"]
    assert state["task"] is None

    # Nothing is selected: the reason comes from the engine, and nothing is changed.
    assert api.ok(begin(api, id, 1, kind="smooth", part=part))["state"] == "running"
    refused = ended(api, id)
    assert refused["task"]["state"] == "failed" and "Select a region" in refused["task"]["message"]
    assert refused["revision"] == 1

    path = [[0.5, 0.5]]
    api.ok(api.command(id, 1, action="select_brush", view=FROM_ABOVE, path=path, radius=15.0))
    assert error(begin(api, id, 1, "fit-request-2", kind="smooth", part=part)) == (409, "stale_revision")
    with api.events(id) as events:
        assert events.receive_json()["task"]["state"] == "failed"
        started = api.ok(begin(api, id, 2, "fit-request-2", kind="smooth", part=part, tolerance=0.5))
        assert started["triangles"] == api.get(id)["parts"][0]["selection"]["triangles"]
        while (event := events.receive_json())["task"]["state"] == "running":
            pass
        assert event["task"]["state"] == "finished" and event["revision"] == 3
    # The answer got lost and the browser asks again: that is not another surface.
    assert (
        api.ok(begin(api, id, 2, "fit-request-2", kind="smooth", part=part, tolerance=0.5)) == event["task"]
    )

    now = api.get(id)
    scan, surface = now["parts"]
    result = now["task"]["result"]
    assert (result["id"], result["name"]) == (surface["id"], surface["name"])
    assert result["withinTolerance"] and 0 < result["maxDeviation"] < 0.5
    assert surface["exact"] and surface["fit"]["maxDeviation"] == result["maxDeviation"]
    assert scan == state["parts"][0] | {"visible": False}  # hidden, with nothing selected, and else as it was

    saved = api.ok(api.save(id, 3))
    api.kill_worker(id)
    reopened = api.get(id)
    assert reopened["parts"][1]["fit"] == surface["fit"] and reopened["parts"][1]["exact"]
    assert reopened["revision"] == saved["revision"]
    removed = api.ok(api.command(id, 3, action="remove", part=surface["id"]))["project"]
    assert [p["id"] for p in removed["parts"]] == [part]

    for bad in (
        {"kind": "smooth", "part": part, "tolerance": 0.0},
        {"kind": "smooth"},
        {"kind": "x", "part": part},
        {"kind": "patches", "part": part, "creaseAngle": 0.0},
        {"kind": "patches", "part": part, "blendRings": 51},
        {"kind": "smooth", "part": part, "method": "guess"},
        {"kind": "patches", "part": part, "id": 1},
    ):
        assert error(begin(api, id, 4, "fit-request-3", **bad)) == (422, "invalid_request"), bad


def test_a_surface_is_offset_and_thickened_in_one_step_each(api):
    state = api.with_scan()
    id, scan = state["id"], state["parts"][0]["id"]

    def do(action, **fields):
        return api.ok(api.command(id, api.get(id)["revision"], action=action, **fields))

    def parts():
        return [(p["name"], p["visible"]) for p in api.get(id)["parts"]]

    mesh = api.command(id, 1, action="thicken_surface", part=scan, thickness=2.0)
    assert error(mesh) == (422, "command_failed") and "no exact surface" in mesh.json()["error"]["message"]
    do("select_brush", view=FROM_ABOVE, path=[[0.5, 0.5]], radius=15.0)
    api.ok(begin(api, id, 2, kind="smooth", part=scan, tolerance=0.5, method="plane"))
    fitted = ended(api, id)
    surface = fitted["task"]["result"]["id"]
    height = fitted["parts"][1]["bounds"]["max"][2]

    offset = do("offset_surface", part=surface, distance=-2.0)
    made = next(p for p in offset["project"]["parts"] if p["id"] == offset["result"]["id"])
    assert made["exact"] and made["bounds"]["max"][2] == pytest.approx(height - 2, abs=0.05)
    do("undo")
    before = parts()

    solid = do("thicken_surface", part=surface, thickness=3.0, side="both")
    made = next(p for p in solid["project"]["parts"] if p["id"] == solid["result"]["id"])
    assert made["bounds"]["max"][2] == pytest.approx(height + 1.5, abs=0.05)
    # The surface inside the solid is hidden, and one undo takes both back.
    assert [p["visible"] for p in solid["project"]["parts"]] == [False, False, True]
    assert do("undo") and parts() == before
    assert do("redo")["project"]["parts"][1]["visible"] is False

    revision = api.get(id)["revision"]
    assert error(api.command(id, revision, action="offset_surface", part=surface, distance=0.0)) == (
        422,
        "command_failed",
    )
    for bad in (
        {"action": "thicken_surface", "part": surface, "thickness": 0.0},
        {"action": "thicken_surface", "part": surface, "thickness": 2.0, "side": "up"},
        {"action": "offset_surface", "part": surface, "distance": 1e9},
    ):
        assert error(api.command(id, revision, **bad)) == (422, "invalid_request"), bad
    assert api.get(id)["revision"] == revision


def test_a_running_fit_is_cancelled_or_discarded_and_changes_nothing(start):
    api = start()
    id = api.create()["id"]
    for revision, size in enumerate((150, 30)):  # fitting takes more than a minute, and some seconds
        asset = api.ok(api.upload(id, "waves.stl", waves(size)))["id"]
        state = api.ok(api.command(id, revision, action="import", asset=asset))["project"]
    large, small = (p["id"] for p in state["parts"])

    def running(request, revision, part=large):
        started = api.ok(begin(api, id, revision, request, kind="patches", part=part, tolerance=0.05))
        assert started["state"] == "running" and started["triangles"] == (45_000 if part == large else 1800)

    running("fit-request-1", 2)
    assert error(begin(api, id, 2, "fit-request-2", kind="patches", part=small)) == (409, "task_running")
    # The project is not blocked meanwhile, and what is no part of the fit may change.
    api.ok(api.save(id, 2))
    assert api.ok(api.command(id, 2, action="rename", part=large, name="Waves"))["revision"] == 3
    assert api.get(id)["task"]["state"] == "running"
    stopping = api.ok(api.http.post(f"/api/v1/projects/{id}/tasks/cancel"))
    assert stopping["state"] == "stopping"
    now = ended(api, id)
    assert now["task"]["state"] == "cancelled"
    assert (now["revision"], len(now["parts"]), now["history"]["undoLabel"]) == (3, 2, "Rename waves")

    # The scan is changed while its surface is computed.
    running("fit-request-3", 3, small)
    api.ok(api.command(id, 3, action="flip_normals", part=small))
    now = ended(api, id)
    assert now["task"]["state"] == "failed" and "was changed" in now["task"]["message"]
    assert (now["revision"], len(now["parts"])) == (4, 2)

    # The modelling process dies: said so, and the project opens again.
    running("fit-request-4", 4)
    api.kill_worker(id)
    now = ended(api, id)
    assert now["task"]["state"] == "failed" and len(now["parts"]) == 2 and now["lostChanges"]

    # Cancelled when another request has already found the process dead.
    running("fit-request-6", now["revision"])
    session = api.http.app.state.sessions.open[id]
    dead, session.worker = session.worker, None
    assert api.ok(api.http.post(f"/api/v1/projects/{id}/tasks/cancel"))["state"] == "stopping"
    dead.kill()
    now = ended(api, id)
    assert now["task"]["state"] == "cancelled" and len(now["parts"]) == 2

    # The server stops: the changes are copied as always, and it does not wait for the fit.
    revision = api.ok(api.command(id, now["revision"], action="rename", part=large, name="Again"))["revision"]
    running("fit-request-5", revision)
    since = time.monotonic()
    start.stop(api)
    assert time.monotonic() - since < 10
    reopened = start().get(id)
    assert reopened["task"] is None and reopened["recovery"]["revision"] == revision


def test_a_file_is_imported_beside_other_work(api, settings):
    before = api.with_scan()
    id, part = before["id"], before["parts"][0]["id"]
    uploads = settings.data / "assets"

    def upload(name="again.stl", data=None):
        return api.ok(api.upload(id, name, data))["id"]

    started = api.ok(begin(api, id, 1, "import-request-1", kind="import", asset=upload(), units="cm"))
    assert (started["state"], started["file"]) == ("running", "again.stl")
    now = ended(api, id)
    assert now["task"]["state"] == "finished" and now["revision"] == 2
    second = now["parts"][1]
    assert now["task"]["result"] == {"id": second["id"], "name": "again", "warnings": []}
    assert second["bounds"]["size"][0] == pytest.approx(10 * before["parts"][0]["bounds"]["size"][0])
    assert second["file"] == "again.stl"

    # A damaged file: named, nothing is changed and the upload is gone.
    kept = {p.name for p in uploads.iterdir()}
    api.ok(begin(api, id, 2, "import-request-2", kind="import", asset=upload("broken.stl", b"solid nothing")))
    failed = ended(api, id)
    assert failed["task"]["state"] == "failed" and str(settings.data) not in failed["task"]["message"]
    assert failed["revision"] == 2 and {p.name for p in uploads.iterdir()} == kept

    # Cancelled while it is read; the project is used meanwhile.
    asset = upload("waves.stl", waves(700))
    api.ok(begin(api, id, 2, "import-request-3", kind="import", asset=asset))
    assert api.ok(api.http.post(f"/api/v1/projects/{id}/tasks/cancel"))["state"] == "stopping"
    renamed = api.ok(api.command(id, 2, action="rename", part=part, name="Front"))["project"]
    assert renamed["revision"] == 3
    cancelled = ended(api, id)
    assert cancelled["task"]["state"] == "cancelled" and len(cancelled["parts"]) == 2
    assert cancelled["revision"] == 3 and {p.name for p in uploads.iterdir()} == kept
    assert error(begin(api, id, 3, "import-request-4", kind="import", asset=asset)) == (404, "not_found")
    for bad in ({"asset": "../../x"}, {"asset": asset, "units": "miles"}, {"asset": asset, "path": "/etc"}):
        assert error(begin(api, id, 3, "import-request-5", kind="import", **bad)) == (422, "invalid_request")


@pytest.mark.parametrize("kind", ["smooth", "import"])
def test_what_a_task_added_can_be_recovered_after_a_restart(start, kind):
    """The server adds the part on its own, so no request tells the catalogue about it."""
    api = start(autosave=0)
    state = api.with_scan()
    id, part = state["id"], state["parts"][0]["id"]
    path = [[0.5, 0.5]]
    api.ok(api.command(id, 1, action="select_brush", view=FROM_ABOVE, path=path, radius=15.0))
    api.ok(api.save(id, 2))
    if kind == "import":
        fields = {"asset": api.ok(api.upload(id, "again.stl"))["id"]}
    else:
        fields = {"part": part, "tolerance": 0.5}
    api.ok(begin(api, id, 2, kind=kind, **fields))
    now = ended(api, id)
    assert now["task"]["state"] == "finished" and now["revision"] == 3
    start.stop(api)

    again = start()
    after = again.get(id)
    assert after["lostChanges"] and len(after["parts"]) == 1
    # Another revision than the one with the new part, which a tab may still show.
    assert after["recovery"]["revision"] == 3 and after["revision"] == 4
    restored = again.ok(recover(again, id, "restore", 3))
    assert [p["name"] for p in restored["parts"]] == [p["name"] for p in now["parts"]]


@pytest.mark.parametrize("kind, end", [("smooth", "failed"), ("patches", "cancelled"), ("import", "failed")])
def test_a_task_without_a_result_leaves_nothing_to_recover(start, kind, end):
    api = start(autosave=0)
    id = api.create()["id"]
    asset = api.ok(api.upload(id, "waves.stl", waves(150)))["id"]
    part = api.ok(api.command(id, 0, action="import", asset=asset))["project"]["parts"][0]["id"]
    api.ok(api.save(id, 1))
    # Without a selection there is no smooth surface; patches take more than a minute.
    fields = {"part": part, "tolerance": 0.05}
    if kind == "import":
        fields = {"asset": api.ok(api.upload(id, "broken.stl", b"solid nothing"))["id"]}
    api.ok(begin(api, id, 1, kind=kind, **fields))
    if end == "cancelled":
        api.ok(api.http.post(f"/api/v1/projects/{id}/tasks/cancel"))
    assert ended(api, id)["task"]["state"] == end
    start.stop(api)
    after = start().get(id)
    assert not after["lostChanges"] and after["recovery"] is None and after["revision"] == 1


def test_a_copy_newer_than_the_catalogue_is_offered(start, settings):
    """The catalogue missed the last change: its write failed, or an older server did not make it."""
    api = start(autosave=0)
    state = api.with_scan()
    id, part = state["id"], state["parts"][0]["id"]
    api.ok(api.save(id, 1))
    api.ok(api.command(id, 1, action="rename", part=part, name="Newer"))
    start.stop(api)
    with contextlib.closing(sqlite3.connect(settings.data / "catalogue.sqlite")) as db, db:
        db.execute("UPDATE projects SET revision = clean")
    again = start()
    after = again.get(id)
    assert after["lostChanges"] and after["recovery"]["revision"] == 2 and after["revision"] == 3
    assert again.ok(recover(again, id, "restore", 2))["parts"][0]["name"] == "Newer"


@pytest.mark.parametrize("fin", [False, True])
def test_a_surface_feature_previews_without_hiding_its_source_and_regenerates(start, fin):
    api = start()
    state = api.with_scan()
    id, revision = state["id"], state["revision"]
    (scan,) = state["parts"]
    x, y, _ = [(a + b) / 2 for a, b in zip(scan["bounds"]["min"], scan["bounds"]["max"], strict=True)]
    ray = {"origin": [x, y, 1000.0], "direction": [0.0, 0.0, -1.0], "tolerance": 0.5}
    body = {"expectedRevision": revision, "kind": "sketch", **ray}
    hit = api.ok(api.http.post(f"/api/v1/projects/{id}/pick", json=body))

    def run(**command):
        nonlocal revision
        result = api.ok(api.command(id, revision, **command))["project"]
        revision = result["revision"]
        return result

    on = {"part": scan["id"], "point": hit["point"], "across": fin}
    made = run(action="create_sketch", on=on)
    sketch = made["timeline"]["features"][-1]["id"]
    rectangle = {
        "type": "rectangle",
        "corner": [-3 if fin else -15, -10],
        "width": 23 if fin else 30,
        "height": 20,
    }
    run(action="add_curves", sketch=sketch, curves=[rectangle])
    before = api.get(id)
    kind = "fin_on_surface" if fin else "part_on_surface"
    shaping = (
        {"count": 2, "spacing": 8, "rootFillet": 1}
        if fin
        else {"side": "outside", "ridge_height": 1, "thickness_end": 1.5, "fade_out": 5}
    )
    params = {"sketch": sketch, "thickness": "2 mm", **shaping}
    for invalid in ({"id": 99}, {"count": 21} if fin else {"side": "below"}):
        bad = {"type": kind, "params": params | invalid}
        assert error(api.command(id, revision, action="add_feature", feature=bad)) == (422, "invalid_request")
    command = {"action": "add_feature", "feature": {"type": kind, "params": params}}
    body = {"expectedRevision": revision, "command": command}
    preview = api.http.post(f"/api/v1/projects/{id}/preview", json=body)
    assert preview.is_success, preview.text
    layout, mesh = read_mesh(preview)
    assert mesh and len(layout["parts"]) == (2 if fin else 1)
    assert api.get(id) == before
    made = run(**command)
    feature = made["timeline"]["features"][-1]
    assert feature["status"] == "ok" and feature["params"]["sketch"] == sketch
    solids = [p for p in made["parts"] if p["body"] is not None]
    assert [p["geometry"] for p in solids] == [p["geometry"] for p in layout["parts"]]
    assert run(action="undo")["parts"] == before["parts"]
    assert run(action="redo")["parts"] == made["parts"]
    change = {"type": kind, "params": params | {"thickness": 3}}
    edited = run(action="edit_feature", id=feature["id"], feature=change)
    assert edited["timeline"]["features"][-1]["status"] == "ok"
    assert [p["geometry"] for p in edited["parts"] if p["body"] is not None] != [
        p["geometry"] for p in solids
    ]
    api.ok(api.save(id, revision))
    start.stop(api)
    reopened = start().get(id)
    assert reopened["timeline"] == edited["timeline"]
    for old, new in zip(edited["parts"], reopened["parts"], strict=True):
        if old["body"] is None:
            assert new == old
            continue
        # The kernel tessellates timeline solids again after a restart. Last-bit coordinate
        # changes invalidate the display digest. Keep identity, visibility and topology exact.
        stable = old.keys() - {"geometry", "bounds"}
        assert {k: new[k] for k in stable} == {k: old[k] for k in stable}
        for key in ("min", "max", "size"):
            assert new["bounds"][key] == pytest.approx(old["bounds"][key], rel=0, abs=1e-8)


def test_variants_keep_separate_parameters_and_preserve_the_scan_on_restart(start):
    api = start()
    first = api.with_scan()
    id = first["id"]
    a = first["variants"]["active"]
    api.ok(api.command(id, 1, action="set_parameter", name="width", expression="30"))
    base = api.ok(add(api, id, 2, "box", size=["width", 10, 5]))["project"]
    copy = api.ok(api.command(id, 3, "copy-variant-1", action="duplicate_variant"))
    b = copy["project"]["variants"]["active"]
    assert a != b and copy["project"]["variants"]["previous"] == a
    assert api.ok(api.command(id, 3, "copy-variant-1", action="duplicate_variant")) == copy
    assert len(api.get(id)["variants"]["items"]) == 2

    api.ok(api.command(id, 4, action="rename_variant", variant=b, name="Track"))
    api.ok(api.command(id, 5, action="set_parameter", name="width", expression="42"))
    right = api.get(id)
    assert right["parts"][0]["geometry"] == base["parts"][0]["geometry"]
    assert right["parts"][1]["bounds"]["size"] == [42, 10, 5]
    params = {"expectedRevision": 6, "a": a, "b": b}
    compare = f"/api/v1/projects/{id}/variants/compare"
    report = api.ok(api.http.post(compare, json=params))
    assert report["parameters"] == [{"name": "width", "a": "30", "b": "42"}]
    assert api.get(id) == right

    left = api.ok(api.command(id, 6, action="toggle_variant"))["project"]
    assert left["variants"]["active"] == a and left["parts"][1]["bounds"]["size"] == [30, 10, 5]
    assert error(api.http.post(compare, json=params)) == (409, "stale_revision")
    stale = api.command(id, 6, action="set_parameter", name="width", expression="999")
    assert error(stale) == (409, "stale_revision")
    api.ok(api.command(id, 7, action="set_parameter", name="width", expression="23"))
    api.ok(api.command(id, 8, action="activate_variant", variant=b))
    api.ok(api.save(id, 9))
    start.stop(api)
    api = start()
    again = api.get(id)
    assert again["variants"]["active"] == b
    assert {"id": b, "name": "Track"} in again["variants"]["items"]
    assert again["parts"][1]["bounds"]["size"] == [42, 10, 5]
    restored = api.ok(api.command(id, 9, action="activate_variant", variant=a))["project"]
    assert restored["parts"][1]["bounds"]["size"] == [23, 10, 5]


def test_a_hole_stays_on_its_face_and_the_comparison_names_only_its_place(api):
    id = api.create()["id"]
    api.ok(api.command(id, 0, action="set_parameter", name="h", expression="10"))
    box = api.ok(add(api, id, 1, "box", size=[60, 40, "h"]))["project"]["timeline"]["features"][0]["id"]
    drilled = {"body": box, "point": [30, 5, 10], "diameter": 4, "depth": 5}
    hole = api.ok(add(api, id, 2, "hole", **drilled))["project"]["timeline"]["features"][1]["id"]
    a = api.get(id)["variants"]["active"]
    b = api.ok(api.command(id, 3, action="duplicate_variant"))["project"]["variants"]["active"]
    api.ok(api.command(id, 4, action="set_parameter", name="h", expression="30"))
    top = {"origin": [30, 5, 60], "direction": [0, 0, -1]}

    def floor(revision):
        look = {"expectedRevision": revision, "kind": "face", **top}
        return api.ok(api.http.post(f"/api/v1/projects/{id}/pick", json=look))["point"][2]

    # The old centre is closer to the side now. A browser sends it again with a new depth.
    assert floor(5) == pytest.approx(25)
    api.ok(api.command(id, 5, action="edit_feature", id=hole, feature={"type": "hole", "params": drilled | {"depth": 8}}))
    assert floor(6) == pytest.approx(22)

    moved = {"type": "hole", "params": drilled | {"point": [30, 12, 30]}}
    api.ok(api.command(id, 6, action="edit_feature", id=hole, feature=moved))
    url = f"/api/v1/projects/{id}/variants/compare"
    report = api.ok(api.http.post(url, json={"expectedRevision": 7, "a": a, "b": b}))
    assert {f["path"] for f in report["features"][0]["fields"]} == {"/point/1", "/point/2"}


def test_variant_commands_are_scoped_and_undoable(api):
    id = api.create()["id"]
    first = api.ok(api.command(id, 0, action="duplicate_variant", name="Road"))["project"]
    assert len(first["variants"]["items"]) == 2
    assert len(api.ok(api.command(id, 1, action="undo"))["project"]["variants"]["items"]) == 1
    assert api.ok(api.command(id, 2, action="redo"))["project"]["variants"] == first["variants"]
    for change in (
        {"action": "rename_variant", "variant": 1, "name": "  "},
        {"action": "duplicate_variant", "from": "a different project"},
        {"action": "activate_variant", "variant": True},
        {"action": "toggle_variant", "path": "/tmp"},
    ):
        assert error(api.command(id, 3, **change)) == (422, "invalid_request")
    assert error(api.command(id, 3, action="activate_variant", variant=9999)) == (422, "command_failed")
    # Only a variant that is not shown can go, and it comes back as it was.
    assert error(api.command(id, 3, action="delete_variant", variant=2)) == (422, "command_failed")
    assert error(api.command(id, 3, action="delete_variant", variant=1, name="A")) == (422, "invalid_request")
    url = f"/api/v1/projects/{id}/variants/compare"
    assert error(api.http.post(url, json={"expectedRevision": 3, "a": 1, "b": 1})) == (422, "same_variant")
    api.ok(add(api, id, 3, "box", size=[5, 6, 7]))
    report = api.ok(api.http.post(url, json={"expectedRevision": 4, "a": 1, "b": 2}))
    assert report["features"][0]["change"] == "only_in_b"
    assert api.get(id)["revision"] == 4
    api.ok(api.command(id, 4, action="activate_variant", variant=1))
    gone = api.ok(api.command(id, 5, action="delete_variant", variant=2))["project"]["variants"]
    assert [v["id"] for v in gone["items"]] == [1] and not gone["previous"]
    api.ok(api.command(id, 6, action="undo"))
    back = api.ok(api.command(id, 7, action="activate_variant", variant=2))["project"]
    assert back["parts"][0]["bounds"]["size"] == [5, 6, 7]

    # The second and third designs have one common feature. The comparison must retain its changed size.
    third = api.ok(api.command(id, 8, action="duplicate_variant"))["project"]["variants"]["active"]
    feature = {"type": "box", "params": {"size": [5, 6, 9]}}
    number = api.get(id)["timeline"]["features"][0]["id"]
    api.ok(api.command(id, 9, action="edit_feature", id=number, feature=feature))
    changed = api.ok(api.http.post(url, json={"expectedRevision": 10, "a": 2, "b": third}))
    (modified,) = changed["features"]
    assert modified["change"] == "modified" and modified["id"] == number
    assert {"path": "/size/2", "op": "replace", "value": 9} in modified["fields"]
    assert "patch" not in modified


def test_export_requires_the_checked_part_format_and_revision(start, settings):
    api = start()
    first = api.with_scan()
    id = first["id"]
    url = f"/api/v1/projects/{id}/export"
    scan = {"expectedRevision": 1, "part": first["parts"][0]["id"], "format": "stl"}
    for field in ({"format": "3mf"}, {"path": "/tmp/out"}, {"ids": [1]}, {"print": True}):
        assert error(api.http.post(url + "-check", json=scan | field)) == (422, "invalid_request")
    failed = api.ok(api.http.post(url + "-check", json=scan | {"format": "step"}))
    assert failed["part"]["errors"] and failed["check"] is None
    warned = api.ok(api.http.post(url + "-check", json=scan))
    assert warned["part"]["warnings"] and not warned["part"]["watertight"]
    body = scan | {"check": warned["check"]}
    assert error(api.http.post(url, json=body)) == (422, "export_warnings")
    body["acceptWarnings"] = True
    assert error(api.http.post(url, json=body | {"format": "step"})) == (409, "export_changed")
    assert error(api.http.post(url, json=body | {"path": "/tmp/out"})) == (422, "invalid_request")
    answer = api.http.post(url, json=body)
    assert answer.status_code == 200 and len(answer.content) > 84
    assert "private, no-store" in answer.headers["cache-control"]
    assert api.get(id) == first
    box = api.ok(add(api, id, 1, "box", size=[23, 12, 4]))["project"]
    assert error(api.http.post(url, json=body)) == (409, "stale_revision")
    assert error(api.http.post(url + "-check", json=scan)) == (409, "stale_revision")
    body["expectedRevision"] = 2
    assert error(api.http.post(url, json=body)) == (409, "export_changed")
    selection = {"expectedRevision": 2, "part": box["parts"][-1]["id"], "format": "step"}
    report = api.ok(api.http.post(url + "-check", json=selection))
    assert report["part"]["validBrep"] and report["part"]["watertight"]
    step = selection | {"check": report["check"]}
    assert error(api.http.post(url, json=step | {"part": scan["part"]})) == (409, "export_changed")
    answer = api.http.post(url, json=step)
    assert answer.content.startswith(b"ISO-10303-21") and "attachment" in answer.headers["content-disposition"]
    assert not list((settings.data / "scratch").glob("tmp*"))
    other = api.with_scan("Other")
    api.ok(add(api, other["id"], 1, "box", size=[23, 12, 4]))
    assert error(api.http.post(url.replace(id, other["id"]), json=step)) == (409, "export_changed")
    api.ok(api.save(id, 2))
    start.stop(api)
    api = start()
    assert error(api.http.post(url, json=step)) == (409, "export_changed")
    checked = api.ok(api.http.post(url + "-check", json=selection))
    api.ok(api.command(id, 2, action="duplicate_variant"))
    changed = step | {"expectedRevision": 3, "check": checked["check"]}
    assert error(api.http.post(url, json=changed)) == (409, "export_changed")


def test_trim_by_sketch_uses_only_chosen_outlines_and_reopens(start):
    api = start()
    state = api.with_scan()
    id, scan = state["id"], state["parts"][0]["id"]
    api.ok(api.command(id, 1, action="select_brush", view=FROM_ABOVE, path=[[0.5, 0.5]], radius=25.0))
    api.ok(begin(api, id, 2, kind="smooth", part=scan, tolerance=0.5, method="plane"))
    surface = ended(api, id)["task"]["result"]["id"]
    sketch = api.ok(api.command(id, 3, action="create_sketch", on="XY"))["result"]["id"]
    curves = [
        {"type": "rectangle", "corner": [-9, -5], "width": 6, "height": 10},
        {"type": "rectangle", "corner": [3, -4], "width": 6, "height": 8},
    ]
    api.ok(api.command(id, 4, action="add_curves", sketch=sketch, curves=curves))
    params = {"id": surface, "sketch": sketch, "profiles": [0], "keep": "inside", "extend": True}

    def trim(**change):
        return api.command(
            id, 5, action="add_feature", feature={"type": "trim_by_sketch", "params": params | change}
        )

    for change in ({"profiles": [-1]}, {"profiles": []}, {"profiles": [0, 0]}, {"keep": "all"}, {"path": "file"}):
        assert error(trim(**change)) == (422, "invalid_request")
    before = api.get(id)
    preview = api.http.post(
        f"/api/v1/projects/{id}/preview",
        json={
            "expectedRevision": 5,
            "command": {"action": "add_feature", "feature": {"type": "trim_by_sketch", "params": params}},
        },
    )
    assert preview.is_success, preview.text
    assert len(read_mesh(preview)[0]["parts"]) == 1
    assert api.get(id) == before
    made = api.ok(trim())["project"]
    assert made["parts"][-1]["exact"]
    assert made["parts"][-1]["bounds"]["size"][0] == pytest.approx(6, abs=0.05)
    feature = made["timeline"]["features"][-1]
    assert feature["params"]["profiles"] == [0]
    change = {"type": "trim_by_sketch", "params": params | {"profiles": [1]}}
    edit = api.ok(api.command(id, 6, action="edit_feature", id=feature["id"], feature=change))["project"]
    assert edit["parts"][-1]["geometry"] != made["parts"][-1]["geometry"]
    api.ok(api.save(id, 7))
    start.stop(api)
    assert start().get(id)["timeline"] == edit["timeline"]


def test_an_edge_added_to_an_earlier_fillet_is_the_one_that_was_clicked(api):
    id = api.create()["id"]
    box = api.ok(add(api, id, 0, "box", size=[40, 20, 20]))["project"]["parts"][0]["body"]
    made = api.ok(add(api, id, 1, "fillet", body=box, edges=[{"point": [0.0, 0.0, 10.0]}], radius=2))["project"]
    fillet = made["timeline"]["features"][-1]
    api.ok(add(api, id, 2, "box", corner=[40, 5, 5], size=[60, 10, 10], operation="join"))
    edges = [*fillet["params"]["edges"], {"point": [40.0, 0.0, 10.0]}]
    feature = {"type": "fillet", "params": {"body": box, "edges": edges, "radius": 2}}
    edited = api.ok(api.command(id, 3, action="edit_feature", id=fillet["id"], feature=feature))["project"]
    kept = edited["timeline"]["features"][1]["params"]["edges"]
    # Relative to the body that the fillet works on (40 long), not to the finished one (100 long).
    assert kept[1]["relative"] == pytest.approx([1.0, 0.0, 0.5], abs=1e-6)


# Fails on 901ee562 because the surface jumps to x -9..-3. After a fix by points it uses points by itself.
def test_a_trim_keeps_its_outline_when_another_is_drawn(start):
    from aerocad_server.features import FEATURES

    by_point = "points" in FEATURES["trim_by_sketch"].model_fields
    chosen = {"points": [[6.0, 0.0]]} if by_point else {"profiles": [0]}
    api = start()
    state = api.with_scan()
    id, scan = state["id"], state["parts"][0]["id"]
    api.ok(api.command(id, 1, action="select_brush", view=FROM_ABOVE, path=[[0.5, 0.5]], radius=25.0))
    api.ok(begin(api, id, 2, kind="smooth", part=scan, tolerance=0.5, method="plane"))
    surface = ended(api, id)["task"]["result"]["id"]
    sketch = api.ok(api.command(id, 3, action="create_sketch", on="XY"))["result"]["id"]
    right = {"type": "rectangle", "corner": [3, -4], "width": 6, "height": 8}
    left = {"type": "rectangle", "corner": [-9, -5], "width": 6, "height": 10}
    api.ok(api.command(id, 4, action="add_curves", sketch=sketch, curves=[right]))
    # Not with add(): the part of a trim is a parameter that is called id as well.
    feature = {"type": "trim_by_sketch", "params": {"id": surface, "sketch": sketch, **chosen}}
    made = api.ok(api.command(id, 5, action="add_feature", feature=feature))["project"]
    step = made["timeline"]["features"][-1]["id"]
    [before] = [p for p in made["parts"] if p["body"] == step]
    assert before["bounds"]["min"][0] == pytest.approx(3, abs=0.05)
    changed = api.ok(api.command(id, 6, action="add_curves", sketch=sketch, curves=[left]))["project"]
    assert changed["timeline"]["features"][-1]["status"] == "ok"
    [after] = [p for p in changed["parts"] if p["body"] == step]
    for end in ("min", "max"):
        assert after["bounds"][end][:2] == pytest.approx(before["bounds"][end][:2], abs=0.05)


def test_verify_names_a_feature_that_this_engine_cannot_rebuild(start, settings):
    """The body of the step before stays, so the number of parts does not tell."""
    import hashlib
    import zipfile

    api = start()
    id = api.create()["id"]
    box = api.ok(add(api, id, 0, "box", size=[20, 10, 6]))["project"]["timeline"]["features"][0]["id"]
    edges = [{"point": [10.0, 0.0, 6.0]}]
    made = api.ok(add(api, id, 1, "fillet", body=box, edges=edges, radius=1))["project"]
    assert [f["status"] for f in made["timeline"]["features"]] == ["ok", "ok"]
    api.ok(api.save(id, 2))
    start.stop(api)
    assert asyncio.run(verify.verify(settings, settings.data))["ok"]

    # Stands for an engine in which this fillet no longer works.
    [file] = (settings.data / "projects" / id).iterdir()
    with zipfile.ZipFile(file) as z:
        entries = {name: z.read(name) for name in z.namelist()}
    manifest = json.loads(entries["manifest.json"])
    fillet = next(f for f in manifest["design"]["features"] if f["type"] == "fillet")
    fillet["params"]["radius"] = 50
    entries["manifest.json"] = json.dumps(manifest).encode()
    with zipfile.ZipFile(file, "w", zipfile.ZIP_DEFLATED) as z:
        for name, data in entries.items():
            z.writestr(name, data)
    digest = hashlib.sha256(file.read_bytes()).hexdigest()
    with contextlib.closing(sqlite3.connect(settings.data / "catalogue.sqlite")) as db, db:
        db.execute("UPDATE revisions SET sha256 = ? WHERE project = ?", (digest, id))

    result = asyncio.run(verify.verify(settings, settings.data))
    assert not any("missing" in p or "changed" in p or "does not open" in p for p in result["problems"])
    assert "fillet" in json.dumps(result).lower(), "nobody is told that a step of this project fails"


def test_verify_takes_a_project_whose_step_no_longer_makes_its_body(start, settings):
    """An engine with a new limit must not stop the update of the whole server. A lost part still does."""
    api = start()
    id = api.create()["id"]
    api.ok(add(api, id, 0, "box", size=[20, 10, 6]))
    api.ok(api.command(id, 1, action="set_parameter", name="width", expression="30"))
    api.ok(add(api, id, 2, "box", size=["width", 10, 6]))
    failing = api.ok(api.command(id, 3, action="remove_parameter", name="width"))["project"]
    assert [f["status"] for f in failing["timeline"]["features"]] == ["ok", "error"]
    assert len(failing["parts"]) == 1
    api.ok(api.save(id, 4))
    other = api.create()["id"]
    api.ok(add(api, other, 0, "box", size=[20, 10, 6]))
    api.ok(api.save(other, 1))
    start.stop(api)

    def saved_with(project, parts):
        with contextlib.closing(sqlite3.connect(settings.data / "catalogue.sqlite")) as db, db:
            summary = json.dumps({"parts": parts, "triangles": 24})
            db.execute("UPDATE revisions SET summary = ? WHERE project = ?", (summary, project))

    saved_with(id, 2)  # as if the second box had worked in the version before
    result = asyncio.run(verify.verify(settings, settings.data))
    assert result["ok"], result
    assert any("1 of 2 saved parts" in line for line in result["failing"])
    saved_with(other, 2)
    result = asyncio.run(verify.verify(settings, settings.data))
    assert not result["ok"] and other in result["problems"][0]


def test_a_lost_catalogue_does_not_delete_the_uploaded_scans(start, settings):
    api = start()
    id = api.with_scan()["id"]
    api.ok(api.save(id, 1))
    start.stop(api)
    assert len(list(settings.data.glob("**/dome_scan.stl"))) == 1
    for file in settings.data.glob("catalogue.sqlite*"):
        file.unlink()
    # Refusing to start is as good as starting without deleting anything.
    with contextlib.suppress(RuntimeError):
        start()
    assert len(list(settings.data.glob("**/dome_scan.stl"))) == 1, "the original scan was deleted"
    assert list(settings.data.glob("**/*.aerocad")), "the saved revision was deleted"


def test_a_sketch_on_a_face_stays_on_it_when_the_body_grows(api):
    id = api.create()["id"]
    made = api.ok(add(api, id, 0, "box", size=[20, 20, 20]))["project"]
    box = made["parts"][0]["body"]
    face = {"body": box, "point": [18.0, 10.0, 20.0]}  # the top, near the side x = 20
    number = api.ok(api.command(id, 1, action="create_sketch", on=face))["result"]["id"]
    feature = {"type": "box", "params": {"size": [20, 20, 60]}}
    api.ok(api.command(id, 2, action="edit_feature", id=box, feature=feature))
    url = f"/api/v1/projects/{id}/sketches/{number}"
    plane = read_mesh(api.http.get(url, params={"revision": 3}))[0]["plane"]
    assert plane["normal"] == pytest.approx([0, 0, 1])
    assert plane["origin"] == pytest.approx([10, 10, 60])


def test_a_chosen_edge_is_recognised_after_an_earlier_dimension_changed(api):
    id = api.create()["id"]
    box = api.ok(add(api, id, 0, "box", size=[20, 20, 20]))["project"]["parts"][0]["body"]
    made = api.ok(add(api, id, 1, "fillet", body=box, edges=[{"point": [20.0, 0.0, 10.0]}], radius=2))["project"]
    fillet = made["timeline"]["features"][-1]
    feature = {"type": "box", "params": {"size": [60, 20, 20]}}
    api.ok(api.command(id, 2, action="edit_feature", id=box, feature=feature))

    def pick(origin):
        body = {
            "expectedRevision": 3,
            "kind": "edge",
            "origin": origin,
            "direction": [0.0, 1.0, 0.0],
            "before": fillet["id"],
            "among": fillet["params"]["edges"],
        }
        return api.ok(api.http.post(f"/api/v1/projects/{id}/pick", json=body))

    hit = pick([59.9, -50.0, 10.0])
    assert hit["point"] == pytest.approx([60.0, 0.0, 10.0])
    assert hit["same"] == [0]
    # The edges near the old point are other ones: a click must add them, not remove the chosen one.
    assert pick([30.0, -50.0, 19.9])["same"] == []
    assert pick([30.0, -50.0, 0.1])["same"] == []


def test_parameters_can_be_repaired_one_by_one_after_a_removal(api):
    id = api.create()["id"]
    for revision, (name, expression) in enumerate([("a", "10"), ("b", "a * 2"), ("c", "a * 3")]):
        api.ok(api.command(id, revision, action="set_parameter", name=name, expression=expression))
    api.ok(api.command(id, 3, action="remove_parameter", name="a"))
    api.ok(api.command(id, 4, action="set_parameter", name="b", expression="20"))
    api.ok(api.command(id, 5, action="set_parameter", name="c", expression="30"))
    # What is wrong by itself, or breaks one that worked, is still refused.
    for name, expression in (("d", "missing + 1"), ("b", "b + 1")):
        refused = api.command(id, 6, action="set_parameter", name=name, expression=expression)
        assert error(refused) == (422, "command_failed")


# Without the fix this ends after 20 s with (503, "session_lost") (or a failed command when memory runs out first).
def test_a_pattern_with_far_too_many_copies_is_refused_at_once(start):
    api = start(command_timeout=20)
    id = api.create()["id"]
    box = api.ok(add(api, id, 0, "box", size=[20, 20, 20]))["project"]["parts"][0]["body"]
    before = api.get(id)
    many = {"count": 1000, "spacing": 30, "count2": 1000, "spacing2": 30}
    started = time.monotonic()
    refused = add(api, id, 1, "rectangular_pattern", body=box, **many)
    assert error(refused) == (422, "command_failed")
    assert time.monotonic() - started < 10
    assert api.get(id) == before
    api.ok(add(api, id, 1, "rectangular_pattern", body=box, count=3, spacing=30, count2=2, spacing2=30))


@pytest.mark.parametrize(
    "type, params", [("rectangular_pattern", {"spacing": 30}), ("circular_pattern", {"axis": "Z"})]
)
def test_a_rounded_number_of_copies_is_said(api, type, params):
    id = api.create()["id"]
    made = api.ok(add(api, id, 0, "box", corner=[50, 0, 0], size=[10, 10, 10]))["project"]
    box = made["parts"][0]["body"]
    rounded = api.ok(add(api, id, 1, type, body=box, count="78 / 30", **params))["project"]
    feature = rounded["timeline"]["features"][-1]
    assert any("2.6" in w for w in feature["warnings"]), "2.6 copies were rounded without a word"
    edit = {"action": "edit_feature", "id": feature["id"], "feature": {"type": type, "params": {
        "body": box, "count": "90 / 30", **params}}}
    whole = api.ok(api.command(id, 2, **edit))["project"]
    assert not whole["timeline"]["features"][-1].get("warnings")


# Without the fix this ends after 20 s with (503, "session_lost").
def test_an_arc_slot_with_a_huge_angle_is_refused_at_once(start):
    api = start(command_timeout=20)
    id = api.create()["id"]
    number = api.ok(api.command(id, 0, action="create_sketch", on="XY"))["result"]["id"]
    slot = {
        "type": "arc_slot",
        "center": [0.0, 0.0],
        "radius": 20,
        "width": 4,
        "start_angle": "1e30",
        "end_angle": 90,
    }
    started = time.monotonic()
    refused = api.command(id, 1, action="add_curves", sketch=number, curves=[slot])
    assert error(refused) == (422, "command_failed")
    assert time.monotonic() - started < 10
    # Angles past a full turn still work.
    api.ok(api.command(id, 1, action="add_curves", sketch=number, curves=[slot | {"start_angle": 350, "end_angle": 80}]))


def test_a_kept_dimension_follows_a_moved_part(start):
    api = start()
    before = api.with_scan()
    id, part = before["id"], before["parts"][0]["id"]
    by = [7.0, -3.0, 100.0]

    def pick(x, y):
        return {"origin": [x, y, 500.0], "direction": [0.0, 0.0, -1.0], "tolerance": 0.5}

    picks = [pick(0.0, 0.0), pick(20.0, 5.0)]
    kept = api.ok(api.command(id, 1, action="keep_dimension", picks=picks, section=None, show="distance"))
    [old] = kept["project"]["dimensions"]
    moved = api.ok(api.command(id, 2, action="move", part=part, translate=by))["project"]
    was, now = before["parts"][0]["bounds"], moved["parts"][0]["bounds"]
    assert now["min"] == pytest.approx([a + b for a, b in zip(was["min"], by, strict=True)], abs=1e-3)
    [new] = moved["dimensions"]
    assert new["value"] == pytest.approx(old["value"], abs=1e-3)
    for end in ("pointA", "pointB"):
        expected = [a + b for a, b in zip(old[end], by, strict=True)]
        assert new[end] == pytest.approx(expected, abs=1e-3), end
    [undone] = api.ok(api.command(id, 3, action="undo"))["project"]["dimensions"]
    [redone] = api.ok(api.command(id, 4, action="redo"))["project"]["dimensions"]
    assert undone["pointA"] == pytest.approx(old["pointA"], abs=1e-3)
    assert redone["pointA"] == pytest.approx(new["pointA"], abs=1e-3)


def test_exports_keep_place_orientation_and_volume(start):
    """An L that no turn or reflection in the plane maps onto itself, written as STL and through STEP."""
    api = start()
    id = api.create()["id"]
    corners = [[0.0, 0.0], [30.0, 0.0], [30.0, 4.0], [6.0, 4.0], [6.0, 20.0], [0.0, 20.0]]
    lines = [
        {"type": "line", "start": a, "end": b}
        for a, b in zip(corners, corners[1:] + corners[:1], strict=True)
    ]
    sketch = api.ok(api.command(id, 0, action="create_sketch", on="XY"))["result"]["id"]
    api.ok(api.command(id, 1, action="add_curves", sketch=sketch, curves=lines))
    made = api.ok(add(api, id, 2, "extrude", sketch=sketch, points=[[2.0, 2.0]], distance=5))["project"]
    [body] = [p for p in made["parts"] if p["body"] is not None]

    def exported(project, revision, number, kind):
        url = f"/api/v1/projects/{project}/export"
        wanted = {"expectedRevision": revision, "part": number, "format": kind}
        report = api.ok(api.http.post(url + "-check", json=wanted))
        assert report["check"], report
        answer = api.http.post(url, json=wanted | {"check": report["check"], "acceptWarnings": True})
        assert answer.is_success, answer.text
        return answer.content

    def solid(stl):
        """Signed volume (positive: facing outwards) and centroid."""
        volume, middle = 0.0, [0.0, 0.0, 0.0]
        for i in range(struct.unpack_from("<I", stl, 80)[0]):
            v = struct.unpack_from("<9f", stl, 84 + 50 * i + 12)
            a, b, c = v[:3], v[3:6], v[6:]
            piece = (
                a[0] * (b[1] * c[2] - b[2] * c[1])
                - a[1] * (b[0] * c[2] - b[2] * c[0])
                + a[2] * (b[0] * c[1] - b[1] * c[0])
            ) / 6
            volume += piece
            middle = [m + piece * (p + q + r) / 4 for m, p, q, r in zip(middle, a, b, c, strict=True)]
        return volume, [m / volume for m in middle]

    direct = exported(id, 3, body["id"], "stl")
    step = exported(id, 3, body["id"], "step")
    other = api.create("Again")["id"]
    asset = api.ok(api.upload(other, "l.step", step))
    [again] = api.ok(api.command(other, 0, action="import", asset=asset["id"]))["project"]["parts"]
    assert again["exact"]
    for end in ("min", "max"):
        assert again["bounds"][end] == pytest.approx(body["bounds"][end], abs=0.01)
    for stl in (direct, exported(other, 1, again["id"], "stl")):
        volume, middle = solid(stl)
        assert volume == pytest.approx(1080, rel=1e-3)
        assert middle == pytest.approx([9.6667, 6.4444, 2.5], abs=0.01)


def test_removing_a_parameter_in_use_can_be_undone(start):
    api = start()
    id = api.create()["id"]
    api.ok(api.command(id, 0, action="set_parameter", name="width", expression="12"))
    api.ok(add(api, id, 1, "box", size=["width", 10, 5]))
    made = api.ok(api.command(id, 2, action="remove_parameter", name="width"))["project"]
    assert made["timeline"]["parameters"] == []
    [box] = made["timeline"]["features"]
    assert box["status"] == "error" and "width" in box["error"]
    undone = api.ok(api.command(id, 3, action="undo"))["project"]
    assert undone["timeline"]["features"][0]["status"] == "ok"
    assert undone["parts"][0]["bounds"]["size"] == pytest.approx([12, 10, 5])


@pytest.mark.parametrize("moved", [False, True])
def test_a_copy_of_a_body_is_saved_and_its_edges_go_with_it(start, moved):
    api = start()
    id = api.create()["id"]
    body = api.ok(add(api, id, 0, "box", corner=[0, 0, 0], size=[20, 10, 5]))["project"]["parts"][0]
    copy = api.ok(api.command(id, 1, action="duplicate", part=body["id"]))["project"]["parts"][1]
    assert copy["kind"] == "imported" and copy["exact"]
    revision = 2
    if moved:
        api.ok(api.command(id, 2, action="move", part=copy["id"], translate=[100.0, 0.0, 0.0]))
        revision = 3

    def edges_inside(state):
        """Drawn edges, if there are any, must lie on the part: segments are relative to its centre."""
        url = f"/api/v1/projects/{id}/parts/{copy['id']}/mesh"
        return read_mesh(api.http.get(url, params={"revision": state["revision"]}))[0]["segmentCount"]

    before = api.get(id)
    drawn = edges_inside(before)
    saved = api.save(id, revision)
    assert saved.is_success, saved.text
    start.stop(api)
    api = start()
    after = api.get(id)
    assert names(after) == names(before)
    # What is drawn (surface and edges) is the same before and after the restart.
    assert after["parts"][1]["geometry"] == before["parts"][1]["geometry"]
    assert after["parts"][1]["bounds"] == before["parts"][1]["bounds"]
    assert edges_inside(after) == drawn


def test_the_state_does_not_carry_the_triangles_of_a_fitted_area(api):
    """They would be sent after every command, and an answer above 8 MiB ends the worker."""
    state = api.with_scan()
    id, part = state["id"], state["parts"][0]["id"]
    api.ok(api.command(id, 1, action="select_brush", view=FROM_ABOVE, path=[[0.5, 0.5]], radius=15.0))
    api.ok(begin(api, id, 2, kind="smooth", part=part, tolerance=0.5))
    assert ended(api, id)["task"]["state"] == "finished"
    [feature] = api.http.app.state.sessions.open[id].state["timeline"]["features"]
    assert feature["type"] == "fit_selection" and feature["params"]["tolerance"] == 0.5
    assert "triangles" not in feature["params"], "the selection of the fit is internal to the engine"
    # It is still in the file: the surface is there after a save and a crash.
    api.ok(api.save(id, 3))
    api.kill_worker(id)
    after = api.get(id)
    assert after["parts"][1]["exact"] and after["timeline"]["features"][0]["status"] == "ok"


def test_a_new_feature_does_not_inherit_the_name_of_an_undone_one(api):
    id = api.create()["id"]
    made = api.ok(api.command(id, 0, action="create_sketch", on="XY"))["project"]
    sketch = made["parts"][0]
    assert sketch["kind"] == "sketch"
    assert api.ok(api.command(id, 1, action="undo"))["project"]["parts"] == []
    [body] = api.ok(add(api, id, 2, "box", corner=[0, 0, 0], size=[20, 10, 5]))["project"]["parts"]
    assert body["kind"] == "body"
    assert body["name"] == "Body1", "not the name of the sketch that was undone"


def test_a_new_feature_does_not_inherit_the_name_of_a_cancelled_preview(api):
    id = api.create()["id"]
    box = {"action": "add_feature", "feature": {"type": "box", "params": {"size": [20, 10, 5]}}}
    shown = api.http.post(f"/api/v1/projects/{id}/preview", json={"expectedRevision": 0, "command": box})
    assert shown.is_success, shown.text
    made = api.ok(api.command(id, 0, action="create_sketch", on="XY"))["project"]
    [part] = made["parts"]
    assert part["kind"] == "sketch"
    assert part["name"] == made["timeline"]["features"][0]["name"] == "Sketch1"


def test_an_interrupted_first_opening_does_not_cost_the_copy(start, monkeypatch):
    api = start(autosave=0)
    id = api.with_scan()["id"]
    start.stop(api)  # copies the unsaved scan
    api = start(autosave=0)
    rename, failed = Path.rename, []

    def once(path, target):
        if path.name.endswith(".copy.aerocad") and not failed:
            failed.append(path)
            raise OSError(errno.EIO, "Input/output error")
        return rename(path, target)

    with monkeypatch.context() as patch:
        patch.setattr(Path, "rename", once)
        with contextlib.suppress(OSError):  # the test client raises what the server did not handle
            api.http.get(f"/api/v1/projects/{id}")
    assert failed
    after = api.get(id)
    assert after["lostChanges"]
    copy = after["recovery"]
    assert copy, "the unsaved work is still offered"
    assert names(api.ok(recover(api, id, "restore", copy["revision"]))) == ["dome_scan"]


def test_a_refused_new_project_leaves_nothing_behind(start, settings):
    api = start(max_workers=1)
    kept = api.with_scan("Unsaved")["id"]
    for _ in range(2):
        refused = api.http.post("/api/v1/projects", json={"name": "Second"})
        assert error(refused) == (503, "too_many_projects")
    listed = api.ok(api.http.get("/api/v1/projects"))["projects"]
    assert [p["name"] for p in listed] == ["Unsaved"]
    assert [p.name for p in (settings.data / "projects").iterdir()] == [kept]
    # The place is usable again after a save.
    api.ok(api.save(kept, 1))
    assert api.create("Third")["parts"] == []


def test_a_name_that_is_not_utf8_does_not_prevent_saving(start):
    import io
    import zipfile

    def solid(number, name, x):
        points = [(x, 0, 0), (x + 10, 0, 0), (x, 10, 0), (x, 0, 10)]
        vertices = "".join(f'<vertex x="{a}" y="{b}" z="{c}"/>' for a, b, c in points).encode()
        faces = [(0, 2, 1), (0, 1, 3), (1, 2, 3), (0, 3, 2)]
        triangles = "".join(f'<triangle v1="{a}" v2="{b}" v3="{c}"/>' for a, b, c in faces).encode()
        return (
            b'<object id="%d" type="model" name="%s"><mesh><vertices>' % (number, name)
            + vertices + b"</vertices><triangles>" + triangles + b"</triangles></mesh></object>"
        )

    model = (
        b'<model unit="millimeter" xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02"><resources>'
        + solid(1, b"L\xfcfter", 0)
        + solid(2, b"Base", 50)
        + b'</resources><build><item objectid="1"/><item objectid="2"/></build></model>'
    )
    data = io.BytesIO()
    with zipfile.ZipFile(data, "w") as archive:
        archive.writestr("3D/3dmodel.model", model)

    api = start()
    id = api.create()["id"]
    asset = api.ok(api.upload(id, "fan.3mf", data.getvalue()))
    made = api.ok(api.command(id, 0, action="import", asset=asset["id"]))["project"]
    assert names(made) == ["L\ufffdfter", "Base"]
    saved = api.save(id, 1)
    assert saved.is_success, saved.text
    start.stop(api)
    assert names(start().get(id)) == names(made)


@pytest.mark.parametrize("case", ["failed", "rolled_back"])
def test_export_warns_when_a_later_step_is_not_in_the_body(api, case):
    id = api.create()["id"]
    api.ok(api.command(id, 0, action="set_parameter", name="r", expression="1"))
    api.ok(add(api, id, 1, "box", size=[20, 10, 6]))
    box = api.get(id)["timeline"]["features"][0]["id"]
    api.ok(add(api, id, 2, "fillet", body=box, edges=[{"point": [10.0, 0.0, 6.0]}], radius="r"))
    url = f"/api/v1/projects/{id}/export"
    part = api.get(id)["parts"][0]["id"]
    whole = api.ok(api.http.post(url + "-check", json={"expectedRevision": 3, "part": part, "format": "stl"}))
    assert whole["part"]["volume"] < 1199 and not whole["part"]["warnings"], whole

    if case == "failed":
        now = api.ok(api.command(id, 3, action="remove_parameter", name="r"))["project"]
        assert now["timeline"]["features"][1]["status"] == "error"
    else:
        now = api.ok(api.command(id, 3, action="set_marker", position=1))["project"]
        assert now["timeline"]["features"][1]["status"] == "rolled_back"
    for kind in ("stl", "step"):
        body = {"expectedRevision": 4, "part": now["parts"][0]["id"], "format": kind}
        report = api.ok(api.http.post(url + "-check", json=body))
        assert report["part"]["volume"] == pytest.approx(1200)  # the plain box: the fillet is missing
        assert report["part"]["warnings"], report["summary"]
        refused = api.http.post(url, json=body | {"check": report["check"]})
        assert error(refused) == (422, "export_warnings")


def test_an_exported_file_is_named_after_the_part_and_the_variant(api):
    id = api.create()["id"]
    made = api.ok(add(api, id, 0, "box", size=[20, 10, 6]))["project"]
    part = made["parts"][0]["id"]
    api.ok(api.command(id, 1, action="rename", part=part, name='Próg "v2"/lewy'))
    url = f"/api/v1/projects/{id}/export"

    def download(revision):
        body = {"expectedRevision": revision, "part": part, "format": "stl"}
        report = api.ok(api.http.post(url + "-check", json=body))
        answer = api.http.post(url, json=body | {"check": report["check"], "acceptWarnings": True})
        assert answer.status_code == 200, answer.text
        return unquote(answer.headers["content-disposition"])

    first = download(2)
    copy = api.ok(api.command(id, 2, action="duplicate_variant", name="Track"))["project"]
    assert [p["id"] for p in copy["parts"]] == [part], "both variants use the same part number"
    second = download(3)
    assert first != second and "Track" in second
    for name in (first, second):
        assert "Próg" in name and name.rstrip('"').endswith(".stl")
        assert "/" not in name.split("filename", 1)[1]


def test_export_checks_that_nobody_waits_for_are_not_run(api, monkeypatch):
    id = api.create()["id"]
    part = api.ok(add(api, id, 0, "box", size=[20, 10, 6]))["project"]["parts"][0]["id"]
    app = api.http.app
    worker = app.state.sessions.open[id].worker
    request, ran = worker.request, []

    async def slow(op, *args, **params):
        if op == "begin":
            ran.append(params["params"]["format"])
            await asyncio.sleep(0.2)
        return await request(op, *args, **params)

    monkeypatch.setattr(worker, "request", slow)
    cookie = "; ".join(f"{k}={v}" for k, v in api.http.cookies.items())
    path = f"/api/v1/projects/{id}/export-check"

    async def abandoned(kind):
        """A browser that sends the request and goes away."""
        body = json.dumps({"expectedRevision": 1, "part": part, "format": kind}).encode()
        messages = [{"type": "http.request", "body": body, "more_body": False}]

        async def receive():
            return messages.pop(0) if messages else {"type": "http.disconnect"}

        async def send(_):
            pass

        headers = {
            "host": "localhost:8796",
            "origin": "http://localhost:8796",
            "cookie": cookie,
            "content-type": "application/json",
            "content-length": str(len(body)),
        }
        scope = {
            "type": "http",
            "asgi": {"version": "3.0"},
            "http_version": "1.1",
            "method": "POST",
            "scheme": "http",
            "path": path,
            "raw_path": path.encode(),
            "root_path": "",
            "query_string": b"",
            "headers": [(k.encode(), v.encode()) for k, v in headers.items()],
            "client": ("127.0.0.1", 1),
            "server": ("localhost", 8796),
        }
        await app(scope, receive, send)

    async def all_of_them():
        await asyncio.gather(*(abandoned(f) for f in ("stl", "step", "stl", "step", "stl")))

    api.http.portal.call(all_of_them)
    assert len(ran) <= 1, f"{len(ran)} checks ran for a browser that had left"
    # Somebody who waits is still served.
    body = {"expectedRevision": 1, "part": part, "format": "stl"}
    assert api.ok(api.http.post(path, json=body))["check"]


def test_a_preview_in_another_tab_keeps_an_export_approval(api):
    id = api.create()["id"]
    made = api.ok(add(api, id, 0, "box", size=[20, 10, 6]))["project"]
    url = f"/api/v1/projects/{id}/export"
    body = {"expectedRevision": 1, "part": made["parts"][0]["id"], "format": "stl"}
    report = api.ok(api.http.post(url + "-check", json=body))
    feature = {"type": "box", "params": {"corner": [50, 0, 0], "size": [5, 5, 5]}}
    preview = {"expectedRevision": 1, "command": {"action": "add_feature", "feature": feature}}
    shown = api.http.post(f"/api/v1/projects/{id}/preview", json=preview)
    assert shown.is_success, shown.text
    assert api.get(id)["revision"] == 1 and api.get(id)["parts"] == made["parts"]
    answer = api.http.post(url, json=body | {"check": report["check"], "acceptWarnings": True})
    assert answer.status_code == 200, answer.text
    # A real change still needs a new check.
    api.ok(add(api, id, 1, "box", corner=[50, 0, 0], size=[5, 5, 5]))
    changed = body | {"expectedRevision": 2, "check": report["check"]}
    assert error(api.http.post(url, json=changed)) == (409, "export_changed")


def test_a_huge_thickness_does_not_block_or_kill_the_project(start):
    """The field holds '2 m' on the way to '2 mm', and the preview runs while it is typed."""
    api = start(command_timeout=20)
    state = api.with_scan()
    id, (scan,) = state["id"], state["parts"]
    x, y, _ = [(a + b) / 2 for a, b in zip(scan["bounds"]["min"], scan["bounds"]["max"], strict=True)]
    ray = {"origin": [x, y, 1000.0], "direction": [0.0, 0.0, -1.0], "tolerance": 0.5}
    body = {"expectedRevision": state["revision"], "kind": "sketch", **ray}
    hit = api.ok(api.http.post(f"/api/v1/projects/{id}/pick", json=body))
    on = {"part": scan["id"], "point": hit["point"], "across": False}
    made = api.ok(api.command(id, state["revision"], action="create_sketch", on=on))["project"]
    sketch = made["timeline"]["features"][-1]["id"]
    curves = [{"type": "rectangle", "corner": [-15, -10], "width": 30, "height": 20}]
    made = api.ok(api.command(id, made["revision"], action="add_curves", sketch=sketch, curves=curves))["project"]
    params = {"sketch": sketch, "side": "outside", "thickness": "2 m"}
    command = {"action": "add_feature", "feature": {"type": "part_on_surface", "params": params}}
    body = {"expectedRevision": made["revision"], "command": command}
    answer = api.http.post(f"/api/v1/projects/{id}/preview", json=body)
    # A part or a plain refusal, but not a lost worker (503 session_lost).
    assert answer.is_success or answer.status_code == 422, answer.text
    after = api.get(id)
    assert after["revision"] == made["revision"] and not after["lostChanges"]
    assert after["timeline"] == made["timeline"]


def test_each_variant_keeps_what_is_shown(api):
    id = api.create()["id"]
    asset = api.ok(api.upload(id, "box.brep", (REPO / "web/tests/box.brep").read_bytes()))
    source = api.ok(api.command(id, 0, action="import", asset=asset["id"]))["project"]["parts"][0]["id"]
    api.ok(api.command(id, 1, action="duplicate_variant"))
    made = api.ok(api.command(id, 2, action="convert_to_body", part=source))["project"]
    assert [p["visible"] for p in made["parts"]] == [False, True]
    left = api.ok(api.command(id, 3, action="toggle_variant"))["project"]
    assert [(p["id"], p["visible"]) for p in left["parts"]] == [(source, True)], "A shows its baseline"
    right = api.ok(api.command(id, 4, action="toggle_variant"))["project"]
    assert [p["visible"] for p in right["parts"]] == [False, True]
    undone = api.ok(api.command(id, 5, action="undo"))["project"]
    assert [p["visible"] for p in undone["parts"]] == [True]


def test_each_variant_keeps_its_part_names(start):
    api = start()
    id = api.create()["id"]
    first = api.ok(add(api, id, 0, "box", size=[20, 10, 5]))["project"]["parts"][0]
    api.ok(api.command(id, 1, action="duplicate_variant"))
    api.ok(api.command(id, 2, action="rename", part=first["id"], name="Lip 3 mm"))
    a = api.ok(api.command(id, 3, action="toggle_variant"))["project"]
    assert a["parts"][0]["name"] == first["name"]
    # The name of the design that is not shown is saved as well.
    api.ok(api.save(id, 4))
    start.stop(api)
    api = start()
    assert api.get(id)["parts"][0]["name"] == first["name"]
    b = api.ok(api.command(id, 4, action="toggle_variant"))["project"]
    assert b["parts"][0]["name"] == "Lip 3 mm"


def test_comparison_tells_rolled_back_moved_and_renamed_features(api):
    id = api.create()["id"]
    api.ok(add(api, id, 0, "box", size=[20, 10, 5]))
    api.ok(add(api, id, 1, "box", size=[5, 5, 5]))
    api.ok(api.command(id, 2, action="duplicate_variant"))

    def compare(revision):
        url = f"/api/v1/projects/{id}/variants/compare"
        return api.ok(api.http.post(url, json={"expectedRevision": revision, "a": 1, "b": 2}))

    assert not compare(3).get("timeline")

    rolled = api.ok(api.command(id, 3, action="set_marker", position=1))["project"]
    assert len(rolled["parts"]) == 1, "B has another shape now"
    assert compare(4).get("timeline", {}).get("marker") == {"a": 2, "b": 1}

    api.ok(api.command(id, 4, action="set_marker", position=2))
    first = rolled["timeline"]["features"][0]
    api.ok(api.command(id, 5, action="move_feature", id=first["id"], position=1))
    moved = compare(6).get("timeline", {})
    assert moved.get("order") is True and "marker" not in moved

    api.ok(api.command(id, 6, action="rename_feature", id=first["id"], name="Base"))
    (renamed,) = compare(7)["features"]
    assert renamed.get("names") == {"a": first["name"], "b": "Base"}

    # A new feature at the end is a feature that was added, not a moved marker.
    api.ok(add(api, id, 7, "box", size=[1, 1, 1]))
    assert "marker" not in compare(8).get("timeline", {})


def test_a_scan_that_another_variant_is_built_on_is_not_removed_silently(api):
    state = api.with_scan()
    id, revision, (scan,) = state["id"], state["revision"], state["parts"]

    def run(**command):
        nonlocal revision
        result = api.ok(api.command(id, revision, **command))["project"]
        revision = result["revision"]
        return result

    run(action="duplicate_variant", name="Lip")
    x, y, _ = [(a + b) / 2 for a, b in zip(scan["bounds"]["min"], scan["bounds"]["max"], strict=True)]
    ray = {"origin": [x, y, 1000.0], "direction": [0.0, 0.0, -1.0], "tolerance": 0.5}
    body = {"expectedRevision": revision, "kind": "sketch", **ray}
    hit = api.ok(api.http.post(f"/api/v1/projects/{id}/pick", json=body))
    made = run(action="create_sketch", on={"part": scan["id"], "point": hit["point"], "across": False})
    sketch = made["timeline"]["features"][-1]["id"]
    rectangle = {"type": "rectangle", "corner": [-15, -10], "width": 30, "height": 20}
    run(action="add_curves", sketch=sketch, curves=[rectangle])
    params = {"sketch": sketch, "thickness": 2, "side": "outside"}
    run(action="add_feature", feature={"type": "part_on_surface", "params": params})
    baseline = run(action="toggle_variant")
    assert not baseline["timeline"]["features"]
    refused = api.command(id, revision, action="remove", part=scan["id"])
    assert refused.status_code == 409, "the scan went away without a question"
    assert error(refused) == (409, "part_in_use")  # the code that the fix introduces
    assert api.get(id)["revision"] == revision
    again = run(action="toggle_variant")
    assert all(f["status"] == "ok" for f in again["timeline"]["features"])
    assert any(p["id"] == scan["id"] for p in again["parts"])


def test_a_confirmed_removal_lists_what_is_lost_and_is_undone_in_one_step(api):
    made, lip = outlined(api, [{"type": "rectangle", "corner": [-15, -10], "width": 30, "height": 20}])
    id, scan = made["id"], made["parts"][0]["id"]
    before = api.ok(api.command(id, 4, action="duplicate_variant", name="Track"))["project"]
    api.ok(add(api, id, 5, "fillet", body=lip["id"], edges=[{"point": [15.0, 10.0, 47.0]}], radius=0.5))
    api.ok(add(api, id, 6, "box", corner=[200, 0, 0], size=[5, 5, 5]))
    baseline = api.ok(api.command(id, 7, action="toggle_variant"))["project"]

    refused = api.command(id, 8, action="remove", part=scan)
    assert error(refused) == (409, "part_in_use")
    active, other = refused.json()["error"]["uses"]
    sketch, on_scan = [f["name"] for f in made["timeline"]["features"]]
    assert (active["name"], active["active"], other["name"], other["active"]) == ("A", True, "Track", False)
    assert [s["name"] for s in active["steps"]] == [on_scan], "not the sketch, which stays as it is"
    assert [s["name"] for s in other["steps"]] == [on_scan, "Fillet1"], "not the box, which stands alone"
    lip_parts = [p["name"] for p in before["parts"] if p["kind"] == "body"]
    assert active["parts"] == other["parts"] == lip_parts

    gone = api.ok(api.command(id, 8, action="remove", part=scan, confirmed=True))["project"]
    assert scan not in [p["id"] for p in gone["parts"]]
    failed = [f["name"] for f in gone["timeline"]["features"] if f["status"] == "error"]
    assert failed == [s["name"] for s in active["steps"]], "exactly what the question named"
    back = api.ok(api.command(id, 9, action="undo"))["project"]
    assert back["parts"] == baseline["parts"] and back["timeline"] == baseline["timeline"]
    track = api.ok(api.command(id, 10, action="toggle_variant"))["project"]
    assert all(f["status"] == "ok" for f in track["timeline"]["features"])
    assert len(track["parts"]) == len(before["parts"]) + 1


def test_a_part_that_nothing_needs_is_removed_at_once(api):
    state = api.with_scan()
    api.ok(add(api, state["id"], 1, "box", size=[5, 5, 5]))
    left = api.ok(api.command(state["id"], 2, action="remove", part=state["parts"][0]["id"]))["project"]
    assert [p["kind"] for p in left["parts"]] == ["body"]


def test_a_scan_with_only_a_sketch_over_it_is_removed_at_once(api):
    state = api.with_scan()
    id, (scan,) = state["id"], state["parts"]
    on = {"part": scan["id"], "point": [0.0, 0.0, scan["bounds"]["max"][2]], "across": False}
    api.ok(api.command(id, 1, action="create_sketch", on=on))
    left = api.ok(api.command(id, 2, action="remove", part=scan["id"]))["project"]
    assert [f["status"] for f in left["timeline"]["features"]] == ["ok"], "the sketch does without the scan"


def outlined(api, curves, **change):
    """A project with a lip on the scan from these outlines, and the step that made it."""
    state = api.with_scan()
    id, (scan,) = state["id"], state["parts"]
    ray = {"origin": [0.0, 0.0, 1000.0], "direction": [0.0, 0.0, -1.0], "tolerance": 0.5}
    body = {"expectedRevision": 1, "kind": "sketch", **ray}
    hit = api.ok(api.http.post(f"/api/v1/projects/{id}/pick", json=body))
    on = {"part": scan["id"], "point": hit["point"], "across": False}
    sketch = api.ok(api.command(id, 1, action="create_sketch", on=on))["result"]["id"]
    api.ok(api.command(id, 2, action="add_curves", sketch=sketch, curves=curves))
    params = {"sketch": sketch, "thickness": 2, "side": "outside"} | change
    made = api.ok(add(api, id, 3, "part_on_surface", **params))["project"]
    return made, made["timeline"]["features"][-1]


@pytest.mark.parametrize(
    "boxes, missing",
    [
        # Half of the small outline is past the edge of the scan, about 2 % of the rectangle around both.
        ([(-110, -30, 215, 60), (114, -3, 6, 6)], True),
        # Both lie on the scan. Only the corner between them, where nothing is made, is past its edge.
        ([(-5, 100, 10, 10), (100, -5, 10, 10)], False),
    ],
)
def test_missing_skin_is_told_of_the_outline_it_is_under(api, boxes, missing):
    curves = [{"type": "rectangle", "corner": [x, y], "width": w, "height": h} for x, y, w, h in boxes]
    _, lip = outlined(api, curves)
    told = [w for w in lip["warnings"] if "no skin" in w]
    assert bool(told) == missing, lip["warnings"]


def test_a_big_round_part_is_written_with_fine_facets(api):
    """An STL of a part as wide as a car: 0.02 % of its size would be flats of half a millimetre."""
    id = api.create()["id"]
    radius = 800
    made = api.ok(add(api, id, 0, "cylinder", diameter=2 * radius, height=40))["project"]
    url = f"/api/v1/projects/{id}/export"
    body = {"expectedRevision": 1, "part": made["parts"][0]["id"], "format": "stl"}
    report = api.ok(api.http.post(url + "-check", json=body))
    answer = api.http.post(url, json=body | {"check": report["check"], "acceptWarnings": True})
    assert answer.is_success, answer.text
    stl, worst = answer.content, 0.0
    for i in range(struct.unpack_from("<I", stl, 80)[0]):
        v = struct.unpack_from("<9f", stl, 84 + 50 * i + 12)
        points = [v[:3], v[3:6], v[6:]]
        if all(math.hypot(p[0], p[1]) > radius - 0.01 for p in points) and len({p[2] for p in points}) > 1:
            for a, b in zip(points, points[1:] + points[:1], strict=True):
                worst = max(worst, radius - math.hypot((a[0] + b[0]) / 2, (a[1] + b[1]) / 2))
    assert 0 < worst < 0.11, worst
    assert report["part"]["facetError"] == pytest.approx(worst, abs=0.01), "the check names it"


def test_an_export_is_checked_beside_other_work_and_can_be_cancelled(api):
    id = api.create()["id"]
    asset = api.ok(api.upload(id, "waves.stl", waves(400)))
    made = api.ok(api.command(id, 0, action="import", asset=asset["id"]))["project"]
    part = made["parts"][0]["id"]
    order = {"kind": "export_check", "part": part, "format": "stl"}
    started = api.ok(begin(api, id, 1, "check-request-1", **order))
    assert (started["kind"], started["state"], started["part"]) == ("export_check", "running", part)
    # The project answers meanwhile, and the check says what it does.
    assert error(begin(api, id, 1, "check-request-2", **order)) == (409, "task_running")
    now = ended(api, id)
    assert now["task"]["state"] == "finished" and now["revision"] == 1 and now["parts"] == made["parts"]
    report = now["task"]["result"]
    assert report["check"] and report["part"]["warnings"]
    url = f"/api/v1/projects/{id}/export"
    body = {"expectedRevision": 1, "part": part, "format": "stl", "check": report["check"]}
    assert error(api.http.post(url, json=body)) == (422, "export_warnings")
    assert api.http.post(url, json=body | {"acceptWarnings": True}).is_success

    api.ok(begin(api, id, 1, "check-request-3", **order))
    api.ok(api.http.post(f"/api/v1/projects/{id}/tasks/cancel"))
    now = ended(api, id)
    assert now["task"]["state"] == "cancelled" and now["task"]["result"] is None and now["revision"] == 1

    # A report on a project that has changed is of no use to anybody.
    api.ok(begin(api, id, 1, "check-request-4", **order))
    api.ok(api.command(id, 1, action="rename", part=part, name="Waves"))
    now = ended(api, id)
    assert now["task"]["state"] == "failed" and "was changed" in now["task"]["message"]
    assert error(begin(api, id, 2, "check-request-5", **order | {"part": 99})) == (404, "not_found")
    assert error(begin(api, id, 1, "check-request-6", **order)) == (409, "stale_revision")


def exported_names(api, id, revision, parts):
    url = f"/api/v1/projects/{id}/export"
    names = []
    for part in parts:
        body = {"expectedRevision": revision, "part": part, "format": "stl"}
        report = api.ok(api.http.post(url + "-check", json=body))
        answer = api.http.post(url, json=body | {"check": report["check"], "acceptWarnings": True})
        assert answer.is_success, answer.text
        given = unquote(answer.headers["content-disposition"])
        names.append(re.search(r"filename(?:\*=utf-8''|=\")([^\"]+)", given)[1])
    return names


@pytest.mark.parametrize(
    "part, one, two",
    [
        (("Deflector " * 19).strip(), "Road", "Track"),
        ("Lip", "A", "a"),
        ("Lip", "A?", "A:"),
        (("Próg " * 38).strip(), "Ż" * 189, "Ż" * 190),
    ],
)
def test_direct_downloads_of_two_variants_have_names_of_their_own(api, part, one, two):
    id = api.create()["id"]
    api.ok(api.command(id, 0, action="rename_variant", variant=1, name=one))
    number = api.ok(add(api, id, 1, "box", size=[20, 10, 6]))["project"]["parts"][0]["id"]
    api.ok(api.command(id, 2, action="rename", part=number, name=part))
    [first] = exported_names(api, id, 3, [number])
    api.ok(api.command(id, 3, action="duplicate_variant", name=two))
    [second] = exported_names(api, id, 4, [number])
    api.ok(api.command(id, 4, action="toggle_variant"))
    [again] = exported_names(api, id, 5, [number])
    names = {n.casefold() for n in (first, second, again)}
    assert len(names) == 3, names
    for name in (first, second, again):
        assert name.endswith(".stl") and len(name.encode()) <= 255
        assert not set(name) & set('/\\:*?"<>|')


@pytest.mark.parametrize("variant", ["Road - Track", "Road / Track"])
def test_variant_and_part_names_cannot_move_the_export_separator(api, variant):
    id = api.create()["id"]
    number = api.ok(add(api, id, 0, "box", size=[20, 10, 6]))["project"]["parts"][0]["id"]
    api.ok(api.command(id, 1, action="rename_variant", variant=1, name=variant))
    api.ok(api.command(id, 2, action="rename", part=number, name="Lip"))
    api.ok(api.command(id, 3, action="duplicate_variant", name="Track"))
    api.ok(api.command(id, 4, action="rename", part=number, name="Lip - Road"))
    [second] = exported_names(api, id, 5, [number])
    api.ok(api.command(id, 5, action="toggle_variant"))
    [first] = exported_names(api, id, 6, [number])
    assert first != second


def test_a_variant_that_starts_with_the_separator_keeps_its_export_name(api):
    id = api.create()["id"]
    number = api.ok(add(api, id, 0, "box", size=[20, 10, 6]))["project"]["parts"][0]["id"]
    api.ok(api.command(id, 1, action="rename_variant", variant=1, name="- Track"))
    api.ok(api.command(id, 2, action="rename", part=number, name="Lip"))
    api.ok(api.command(id, 3, action="duplicate_variant", name="Track"))
    api.ok(api.command(id, 4, action="rename", part=number, name="Lip -"))
    [second] = exported_names(api, id, 5, [number])
    api.ok(api.command(id, 5, action="toggle_variant"))
    [first] = exported_names(api, id, 6, [number])
    assert first != second


def test_a_literal_part_name_cannot_impersonate_a_numbered_export(api):
    id = api.create()["id"]
    for i in range(3):
        parts = api.ok(add(api, id, i, "box", corner=[30 * i, 0, 0], size=[20, 10, 6]))["project"]["parts"]
    ids = [p["id"] for p in parts]
    for i, name in enumerate(["Fin", "fin", f"p{ids[0]} - Fin"]):
        api.ok(api.command(id, i + 3, action="rename", part=ids[i], name=name))
    names = exported_names(api, id, 6, ids)
    assert len({n.casefold() for n in names}) == 3


@pytest.mark.parametrize(
    "pair",
    [
        ("Fin", "fin"),
        # Different after byte 120, but before byte 220. Both require shortening.
        tuple("Ż" * 75 + side + "x" * 74 for side in ("L", "R")),
    ],
    ids=["case-folded", "truncated"],
)
def test_two_parts_with_colliding_export_names_get_files_of_their_own(api, pair):
    id = api.create()["id"]
    api.ok(add(api, id, 0, "box", size=[20, 10, 6]))
    parts = api.ok(add(api, id, 1, "box", corner=[50, 0, 0], size=[20, 10, 6]))["project"]["parts"]
    numbers = [p["id"] for p in parts]
    for i, name in enumerate(pair):
        api.ok(api.command(id, 2 + i, action="rename", part=numbers[i], name=name))
    names = exported_names(api, id, 4, numbers)
    assert len({n.casefold() for n in names}) == 2, names


@pytest.mark.parametrize("told", [True, False], ids=["during a request", "between requests"])
def test_the_pipes_of_a_dead_worker_are_closed_before_the_loop_ends(api, told):
    id = api.create()["id"]
    sessions = api.http.app.state.sessions
    worker = sessions.open[id].worker

    async def die():
        worker.kill()
        if told:
            sessions.lost(sessions.open[id], WorkerLost("ended"))
        await sessions.close()
        # What is left open here is closed by the garbage collector, when the loop may be gone.
        return worker._process.stdin.transport.is_closing(), worker._log.done()

    assert api.http.portal.call(die) == (True, True)

# SPDX-License-Identifier: GPL-3.0-or-later
import asyncio
import json
import os
import struct
import subprocess
import threading

import pytest
from conftest import SCAN

from aerocad_server import selftest, verify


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
    assert (
        len(payload)
        == 12 * layout["vertexCount"] + 12 * layout["triangleCount"] + 24 * layout["segmentCount"]
    )
    assert (len(full.content) - len(payload)) % 4 == 0, "the buffer is aligned for typed arrays"

    tag = {"If-None-Match": full.headers["etag"]}
    assert api.http.get(url, params={"revision": 1}, headers=tag).status_code == 304
    # A rename does not touch the geometry: the mesh of revision 1 is still right.
    api.ok(api.command(id, 1, action="rename", part=part["id"], name="New"))
    assert api.http.get(url, params={"revision": 1}, headers=tag).status_code == 304
    assert error(api.http.get(url, params={"revision": 3})) == (409, "stale_revision")
    assert error(api.http.get(url, params={"revision": 2, "lod": 9})) == (422, "invalid_request")
    api.ok(api.command(id, 2, action="undo"))
    api.ok(api.command(id, 3, action="undo"))
    assert error(api.http.get(url, params={"revision": 4})) == (404, "not_found")


def test_events_tell_other_tabs(api):
    state = api.with_scan()
    id = state["id"]
    with api.events(id) as tab:
        assert tab.receive_json()["revision"] == 1
        api.ok(api.command(id, 1, action="rename", part=state["parts"][0]["id"], name="New"))
        assert tab.receive_json()["revision"] == 2
        api.ok(api.save(id, 2))
        assert [tab.receive_json()["saving"] for _ in range(2)] == [True, False]
        api.kill_worker(id)
        assert tab.receive_json() == {"type": "session_lost"}


@pytest.mark.parametrize(
    "command",
    [
        {"action": "execute", "name": "project.save", "params": {"path": "/etc/passwd"}},
        {"action": "import", "path": "/etc/passwd"},
        {"action": "import", "asset": "../../../etc/passwd"},
        {"action": "rename", "part": 1, "name": "x", "extra": 1},
        {"action": "rename", "part": 1, "name": ""},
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
    assert result == {"ok": True, "projects": 2, "opened": 1, "files": 2, "problems": []}
    file = next((settings.data / "projects" / id).iterdir())
    os.truncate(file, 100)
    result = asyncio.run(verify.verify(settings, settings.data))
    assert not result["ok"] and len(result["problems"]) == 2, "wrong checksum, and it does not open"

# SPDX-License-Identifier: GPL-3.0-or-later
import subprocess
import sys
from dataclasses import replace

import pytest
from conftest import ORIGIN, PASSWORD
from fastapi.testclient import TestClient
from starlette.websockets import WebSocketDisconnect

from aerocad_server.app import create_app
from aerocad_server.auth import check_password, hash_password
from aerocad_server.store import FORMAT, MARKER


def test_everything_but_health_ready_and_login_needs_a_login(start):
    api = start(login=False)
    http = api.http
    assert http.get("/api/health").json() == {"status": "ok"}
    assert http.get("/api/ready").json() == {"status": "ready"}, "no details without a login"
    for method, path in [
        ("GET", "/api/v1/projects"),
        ("POST", "/api/v1/projects"),
        ("GET", "/api/openapi.json"),
        ("POST", "/api/v1/projects/x/save"),
        ("GET", "/api/v1/projects/x/parts/1/mesh?revision=1"),
    ]:
        assert http.request(method, path).status_code == 401, path
    with pytest.raises(WebSocketDisconnect), api.events("x"):
        pass


def test_login_logout_and_restart(start):
    api = start()
    cookie = api.http.cookies["aerocad_session"]
    header = api.http.post("/api/v1/login", json={"password": PASSWORD}).headers["set-cookie"].lower()
    assert "httponly" in header and "samesite=strict" in header
    start.stop(api)
    later = start(login=False).http
    later.cookies.set("aerocad_session", cookie)
    assert later.get("/api/v1/projects").status_code == 200, "a restart does not log out"
    later.post("/api/v1/logout")
    later.cookies.set("aerocad_session", cookie)
    assert later.get("/api/v1/projects").status_code == 401, "the token itself is revoked"


def test_guessing_is_slowed_down(start):
    http = start(login=False).http
    codes = [http.post("/api/v1/login", json={"password": "guess"}).status_code for _ in range(11)]
    assert codes == [401] * 10 + [429]


def test_other_sites_and_addresses_are_refused(api):
    evil = {"Origin": "http://evil.example"}
    assert api.http.post("/api/v1/projects", json={"name": "x"}, headers=evil).status_code == 403
    assert api.http.get("/api/v1/projects", headers={"Host": "evil.example"}).status_code == 421
    id = api.create()["id"]
    with pytest.raises(WebSocketDisconnect), api.events(id, **evil):
        pass
    with api.events(id) as own:
        assert own.receive_json()["revision"] == 0


def test_oversized_json_is_refused(api):
    body = b'{"name": "' + b"x" * (2 * 1024 * 1024) + b'"}'
    response = api.http.post("/api/v1/projects", content=body, headers={"Content-Type": "application/json"})
    assert response.status_code == 413


def test_ready_details(api, settings, monkeypatch):
    body = api.http.get("/api/ready").json()
    assert body["status"] == "ready" and body["build"] == {"sha": "test"}
    assert body["worker"]["projectFormat"] == 1 and body["catalogueFormat"] == FORMAT
    monkeypatch.setattr(api.http.app.state.store, "free", lambda: -1)
    assert api.http.get("/api/ready").status_code == 503


def test_unmounted_data_disk_stops_the_start(start, settings):
    with pytest.raises(RuntimeError, match="not mounted"):
        start(require_marker=True)
    settings.data.mkdir(exist_ok=True)
    (settings.data / MARKER).touch()
    api = start(require_marker=True)
    (settings.data / MARKER).unlink()
    assert api.http.get("/api/ready").status_code == 503


def test_newer_catalogue_is_refused(start):
    api = start()
    api.http.app.state.store.db.execute(f"PRAGMA user_version={FORMAT + 1}")
    start.stop(api)
    with pytest.raises(RuntimeError, match="format"):
        start()


def test_password_file_and_missing_password(tmp_path, start):
    file = tmp_path / "new"
    command = [sys.executable, "-m", "aerocad_server.auth", str(file)]
    assert subprocess.run(command, input=b"short\n", check=False).returncode == 1
    subprocess.run(command, input=PASSWORD.encode() + b"\n", check=True)
    assert file.stat().st_mode & 0o777 == 0o600
    assert check_password(PASSWORD, file.read_text()) and not check_password("other", file.read_text())
    with pytest.raises(RuntimeError, match="PASSWORD_FILE"):
        start(password_file=tmp_path / "missing")


def test_a_new_password_logs_every_browser_out(start, settings):
    api = start()
    cookie = api.http.cookies["aerocad_session"]
    start.stop(api)
    settings.password_file.write_text(hash_password("another long password"))
    http = start(login=False).http
    http.cookies.set("aerocad_session", cookie)
    assert http.get("/api/v1/projects").status_code == 401


def test_without_a_login_other_sites_are_still_refused(settings):
    settings.password_file.unlink()
    with pytest.raises(RuntimeError):
        create_app(settings)
    with TestClient(create_app(replace(settings, login=False)), base_url=ORIGIN) as http:
        assert http.get("/api/v1/projects").json() == {"projects": [], "login": False}
        new = {"json": {"name": "Car"}}
        assert http.post("/api/v1/projects", **new).status_code == 403
        assert (
            http.post("/api/v1/projects", headers={"Origin": "http://evil.example"}, **new).status_code == 403
        )
        assert http.get("/api/v1/projects", headers={"Host": "evil.example"}).status_code == 421
        assert http.post("/api/v1/projects", headers={"Origin": ORIGIN}, **new).status_code == 201

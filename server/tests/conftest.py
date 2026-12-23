# SPDX-License-Identifier: GPL-3.0-or-later
"""The tests drive the real aerocad-worker; AEROCAD_WORKER names it."""

import os
import signal
import time
import uuid
from dataclasses import replace
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from aerocad_server.app import create_app
from aerocad_server.auth import hash_password
from aerocad_server.config import Settings

REPO = Path(__file__).parents[2]
SCAN = REPO / "tests/data/models/dome_scan.stl"
ORIGIN = "http://localhost:8796"
PASSWORD = "correct horse battery"


class Api:
    """What the web client does, one method per user action."""

    def __init__(self, client: TestClient):
        self.http = client

    def ok(self, response):
        assert response.is_success, response.text
        return response.json()

    def create(self, name="Car"):
        return self.ok(self.http.post("/api/v1/projects", json={"name": name}))

    def get(self, project):
        return self.ok(self.http.get(f"/api/v1/projects/{project}"))

    def upload(self, project, name="dome_scan.stl", data=None):
        body = SCAN.read_bytes() if data is None else data
        return self.http.post(f"/api/v1/projects/{project}/assets", params={"name": name}, content=body)

    def command(self, project, revision, request_id=None, **command):
        return self.http.post(
            f"/api/v1/projects/{project}/commands",
            json={
                "expectedRevision": revision,
                "requestId": request_id or str(uuid.uuid4()),
                "command": command,
            },
        )

    def save(self, project, revision):
        return self.http.post(f"/api/v1/projects/{project}/save", json={"expectedRevision": revision})

    def with_scan(self, name="Car"):
        """A new project holding the dome scan, not saved. Returns its state."""
        project = self.create(name)
        asset = self.ok(self.upload(project["id"]))
        return self.ok(self.command(project["id"], 0, action="import", asset=asset["id"]))["project"]

    def kill_worker(self, project):
        """And waits until the server noticed."""
        worker = self.http.app.state.sessions.open[project].worker
        os.kill(worker.pid, signal.SIGKILL)
        while worker.alive:
            time.sleep(0.01)

    def events(self, project, **headers):
        address = ORIGIN.replace("http", "ws", 1)
        return self.http.websocket_connect(f"{address}/api/v1/events?project={project}", headers=headers)


@pytest.fixture
def settings(tmp_path):
    worker = Path(os.environ.get("AEROCAD_WORKER", REPO / "build/headless/bin/aerocad-worker"))
    assert worker.is_file(), f"Build aerocad-worker first or set AEROCAD_WORKER ({worker})"
    password = tmp_path / "password"
    password.write_text(hash_password(PASSWORD))
    return Settings(
        data=tmp_path / "data",
        worker=worker,
        origins=(ORIGIN,),
        password_file=password,
        min_free=0,
        command_timeout=60,
        build={"sha": "test"},
    )


@pytest.fixture
def start(settings):
    """Starts the server on the test's data folder, as often as needed: a second start is what
    the browser meets after a restart of the service."""
    running = []

    def _start(login=True, **changes):
        client = TestClient(
            create_app(replace(settings, **changes)), base_url=ORIGIN, headers={"Origin": ORIGIN}
        )
        client.__enter__()
        running.append(client)
        if login:
            assert client.post("/api/v1/login", json={"password": PASSWORD}).is_success
        return Api(client)

    def _stop(api):
        running.remove(api.http)
        api.http.__exit__(None, None, None)

    _start.stop = _stop
    yield _start
    for client in running:
        client.__exit__(None, None, None)


@pytest.fixture
def api(start):
    return start()

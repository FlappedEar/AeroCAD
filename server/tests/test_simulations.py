# SPDX-License-Identifier: GPL-3.0-or-later
"""Simulations: the server's side everywhere, and together with the real solver script on Linux.
OpenFOAM is a stand-in here (openfoam.sh); docs/web/solver.md tells what was run with the real one."""

import contextlib
import json
import os
import shutil
import signal
import subprocess
import sys
import time
import uuid
from pathlib import Path

import pytest
from conftest import REPO

from aerocad_server.simulations import MAX_QUEUED

SCRIPT = REPO / "deploy/web/solver.sh"
linux = pytest.mark.skipif(sys.platform != "linux", reason="the solver runs on Linux")


def wait(what, seconds=20):
    end = time.monotonic() + seconds
    while not (value := what()):
        assert time.monotonic() < end, "nothing happened"
        time.sleep(0.05)
    return value


@pytest.fixture
def jobs(tmp_path):
    folder = tmp_path / "jobs"
    folder.mkdir()
    return folder


@pytest.fixture
def server(start, jobs):
    return lambda **changes: start(jobs=jobs, solver_processes=2, **changes)


def solver_answers(jobs):
    (jobs / "solver.json").write_text('{"openfoam":"v2506","run":""}')


def simulate(api, state, request=None, revision=None, **settings):
    return api.http.post(
        f"/api/v1/projects/{state['id']}/simulations",
        json={
            "expectedRevision": state["revision"] if revision is None else revision,
            "requestId": request or str(uuid.uuid4()),
            "part": state["parts"][0]["id"],
            "settings": {"iterations": 20, **settings},
        },
    )


def runs(api, state):
    return api.ok(api.http.get(f"/api/v1/projects/{state['id']}/simulations"))["runs"]


def code(response):
    return response.status_code, response.json()["error"]["code"]


def test_a_run_is_handed_over_once_and_survives_a_restart(server, start, jobs):
    api = server()
    state = api.with_scan()
    assert code(simulate(api, state)) == (503, "solver_unavailable")
    solver_answers(jobs)
    assert code(simulate(api, state, revision=0)) == (409, "stale_revision")

    request = str(uuid.uuid4())
    first = api.ok(simulate(api, state, request, speed=30.0))
    assert (first["state"], first["settings"]["speed"], first["processes"]) == ("queued", 30.0, 2)
    assert "open edges" in " ".join(first["warnings"])
    folder = jobs / state["id"] / first["id"]
    assert "numberOfSubdomains 2;" in (folder / "system/decomposeParDict").read_text()
    assert api.ok(simulate(api, state, request, speed=30.0))["id"] == first["id"]
    assert code(simulate(api, state, request, speed=31.0)) == (422, "request_reused")
    [entry] = (jobs / "queue").iterdir()
    assert entry.name.endswith(f".{state['id']}.{first['id']}")
    assert api.get(state["id"])["revision"] == state["revision"], "a run changes nothing in the project"

    # A crash after the case was written and before it reached the queue, and one while writing.
    start.stop(api)
    entry.unlink()
    shutil.copytree(folder, folder.with_name("half"), ignore=shutil.ignore_patterns("request.json"))
    api = server()
    assert [p.name for p in (jobs / "queue").iterdir()] == [entry.name]
    assert [r["id"] for r in runs(api, state)] == [first["id"]]
    assert not folder.with_name("half").exists()

    # The solver has taken it: nothing puts it back.
    start.stop(api)
    entry.unlink()
    (folder / "solver.json").write_text('{"state":"running","openfoam":"v2506","processes":2,"started":1}')
    api = server()
    [run] = runs(api, state)
    assert (run["state"], run["final"]) == ("running", None)
    assert not list((jobs / "queue").iterdir())


def test_only_the_solver_can_call_a_run_finished(server, jobs):
    api = server()
    state = api.with_scan()
    solver_answers(jobs)
    run = api.ok(simulate(api, state))
    folder = jobs / state["id"] / run["id"]
    # Files that look like a complete run, left by one that was interrupted.
    (folder / "aerocad.status").write_text("finished\n")
    (folder / "solver.json").write_text('{"state":"interrupted","reason":"The solver was stopped"}')
    answer = api.ok(api.http.get(f"/api/v1/projects/{state['id']}/simulations/{run['id']}"))
    assert (answer["run"]["state"], answer["run"]["progress"], answer["run"]["final"]) == (
        "interrupted",
        0,
        None,
    )
    assert answer["run"]["message"] == "The solver was stopped"
    assert answer["results"]["summary"] is None


def test_limits_and_foreign_names(server, jobs, api):
    assert api.ok(api.http.get(f"/api/v1/projects/{api.create()['id']}/simulations")) == {
        "solver": {"available": False, "openfoam": None, "processes": 4},
        "runs": [],
    }
    api = server()
    state, other = api.with_scan("One"), api.with_scan("Two")
    solver_answers(jobs)
    run = api.ok(simulate(api, state))["id"]
    base = f"/api/v1/projects/{other['id']}/simulations"
    for name in (run, f"..%2F{state['id']}%2F{run}", "queue", "solver.json"):
        assert api.http.get(f"{base}/{name}").status_code == 404
        assert api.http.get(f"{base}/{name}/log").status_code == 404
        assert api.http.post(f"{base}/{name}/cancel").status_code == 404
    assert runs(api, other) == []
    for bad in ({"speed": 0.0}, {"speed": 1e9}, {"mesh": "extreme"}, {"processes": 64}, {"label": "a\nb"}):
        assert code(simulate(api, state, **bad)) == (422, "invalid_request")
    for _ in range(MAX_QUEUED - 1):
        api.ok(simulate(api, state))
    assert code(simulate(api, state)) == (503, "queue_full")

    secret = jobs.parent / "secret"
    secret.write_text("secret")
    (jobs / state["id"] / run / "log.simpleFoam").symlink_to(secret)
    assert "secret" not in api.http.get(f"/api/v1/projects/{state['id']}/simulations/{run}/log").text


def test_a_waiting_run_can_be_cancelled_without_the_solver(server, jobs):
    api = server()
    state = api.with_scan()
    solver_answers(jobs)
    run = api.ok(simulate(api, state))["id"]
    os.utime(jobs / "solver.json", (1, 1))
    answer = api.ok(api.http.get(f"/api/v1/projects/{state['id']}/simulations"))
    assert (answer["solver"]["available"], answer["runs"][0]["state"]) == (False, "queued")
    cancelled = api.ok(api.http.post(f"/api/v1/projects/{state['id']}/simulations/{run}/cancel"))
    assert cancelled["state"] == "cancelled"


class Solver:
    def __init__(self, jobs, folder):
        self.jobs, self.openfoam = jobs, folder / "openfoam"
        (self.openfoam / "etc").mkdir(parents=True)
        shutil.copy(REPO / "server/tests/openfoam.sh", self.openfoam / "etc/bashrc")
        self.process = None
        self.output = folder / "solver.log"

    def start(self, **changes):
        # The heartbeat of an earlier one does not count.
        (self.jobs / "solver.json").unlink(missing_ok=True)
        env = {
            "PATH": os.environ["PATH"],
            "AEROCAD_JOBS": str(self.jobs),
            "AEROCAD_OPENFOAM_BASHRC": str(self.openfoam / "etc/bashrc"),
            "AEROCAD_MIN_FREE": "0",
            **changes,
        }
        with self.output.open("a") as log:
            self.process = subprocess.Popen([SCRIPT], env=env, stdout=log, stderr=log)
        wait((self.jobs / "solver.json").exists)

    def stop(self):
        self.process.terminate()
        self.process.wait(20)

    def kill(self):
        """As when the container is killed: everything ends at once."""
        found = subprocess.run(
            ["pgrep", "-P", str(self.process.pid)], check=False, capture_output=True, text=True
        )
        self.process.kill()
        self.process.wait()
        for pid in found.stdout.split():
            subprocess.run(["pkill", "-KILL", "-s", pid], check=False)

    def ended(self, folder):
        """Nothing of the run is left."""
        rank = int((folder / "rank").read_text())
        with contextlib.suppress(ProcessLookupError, FileNotFoundError):
            os.kill(rank, 0)
            state = Path(f"/proc/{rank}/stat").read_text().rsplit(")", 1)[1].split()[0]
            return state == "Z"
        return True


@pytest.fixture
def solver(jobs, tmp_path):
    s = Solver(jobs, tmp_path)
    s.start()
    yield s
    if s.process.poll() is None:
        s.stop()
    print(s.output.read_text())


def state_of(api, state, run):
    return next(r for r in runs(api, state) if r["id"] == run)


def solving(jobs, state, run):
    file = jobs / state["id"] / run / "postProcessing/forces/0/force.dat"
    wait(lambda: file.exists() and len(file.read_text().splitlines()) > 3)


@linux
def test_a_run_goes_on_without_browser_and_server_and_runs_once(server, start, jobs, solver):
    api = server()
    state = api.with_scan()
    first, second = (api.ok(simulate(api, state, label=x))["id"] for x in "AB")
    solving(jobs, state, first)
    assert state_of(api, state, second)["state"] == "queued", "one run at a time"
    api.ok(api.save(state["id"], state["revision"]))
    start.stop(api)
    before = solver.process.pid
    api = server()
    wait(lambda: all(r["state"] == "finished" for r in runs(api, state)))
    assert solver.process.poll() is None and solver.process.pid == before
    for run in (first, second):
        folder = jobs / state["id"] / run
        assert (folder / "applications").read_text().split().count("simpleFoam") == 1
        view = state_of(api, state, run)
        assert (view["openfoam"], view["processes"], view["progress"], view["iteration"]) == (
            "v2506",
            2,
            1,
            20,
        )
        assert view["final"]["cd"] == pytest.approx(0.8) and view["final"]["dragN"] == pytest.approx(1.5)
        assert view["ended"] >= view["started"] and view["diskBytes"] > 10_000
        assert solver.ended(folder)
    assert not list((jobs / "queue").iterdir())
    answer = api.ok(api.http.get(f"/api/v1/projects/{state['id']}/simulations/{first}"))
    assert answer["results"]["summary"]["cd"] == pytest.approx(0.8)
    assert str(jobs) not in json.dumps(answer)


@linux
def test_cancelling_ends_the_run_and_the_next_one_starts(server, jobs, solver):
    api = server()
    state = api.with_scan()
    (solver.openfoam / "endless").touch()
    first, second = (api.ok(simulate(api, state, label=x))["id"] for x in "AB")
    solving(jobs, state, first)
    answer = api.ok(api.http.post(f"/api/v1/projects/{state['id']}/simulations/{first}/cancel"))
    assert answer["state"] in ("stopping", "cancelled")
    (solver.openfoam / "endless").unlink()
    wait(lambda: state_of(api, state, first)["state"] == "cancelled")
    assert solver.ended(jobs / state["id"] / first)
    assert state_of(api, state, first)["final"] is None
    wait(lambda: state_of(api, state, second)["state"] == "finished")


@linux
def test_a_failure_names_the_step_and_the_service_goes_on(server, jobs, solver):
    api = server()
    state = api.with_scan()
    (solver.openfoam / "fail").touch()
    run = api.ok(simulate(api, state))["id"]
    failed = wait(lambda: (r := state_of(api, state, run))["state"] == "failed" and r)
    assert "Step 'solve' failed" in failed["message"] and "diverged" in failed["message"]
    assert str(jobs) not in json.dumps(failed)
    log = api.http.get(f"/api/v1/projects/{state['id']}/simulations/{run}/log").text
    assert log.startswith("log.") and str(jobs) not in log
    (solver.openfoam / "fail").unlink()
    again = api.ok(simulate(api, state))["id"]
    wait(lambda: state_of(api, state, again)["state"] == "finished")


@linux
@pytest.mark.parametrize("end", ["stop", "kill"])
def test_a_restart_of_the_solver_ends_a_run_as_interrupted(server, jobs, solver, end):
    api = server()
    state = api.with_scan()
    (solver.openfoam / "endless").touch()
    first, second = (api.ok(simulate(api, state, label=x))["id"] for x in "AB")
    solving(jobs, state, first)
    getattr(solver, end)()
    if end == "stop":
        assert state_of(api, state, first)["state"] == "interrupted"
    (solver.openfoam / "endless").unlink()
    solver.start()
    # Not taken up again and never successful; what waited behind it runs.
    wait(lambda: state_of(api, state, second)["state"] == "finished")
    view = state_of(api, state, first)
    assert (view["state"], view["final"]) == ("interrupted", None) and "solver" in view["message"].lower()
    folder = jobs / state["id"] / first
    assert (folder / "applications").read_text().split().count("simpleFoam") == 1
    assert solver.ended(folder)


@linux
def test_the_solver_keeps_its_limits(server, jobs, solver):
    # A second one on the same folder would run everything twice.
    env = {"PATH": os.environ["PATH"], "AEROCAD_JOBS": str(jobs)}
    assert subprocess.run([SCRIPT], env=env, check=False, timeout=10).returncode == 1
    assert subprocess.run([SCRIPT, "health"], env=env, check=False).returncode == 0
    solver.stop()
    os.utime(jobs / "solver.json", (1, 1))
    assert subprocess.run([SCRIPT, "health"], env=env, check=False).returncode == 1

    api = server()
    state = api.with_scan()
    (solver.openfoam / "endless").touch()
    for changes, reason in (
        ({"AEROCAD_MAX_PROCESSES": "1"}, "2 processes, 1 are allowed"),
        ({"AEROCAD_MIN_FREE": str(10**18)}, "free space"),
        ({"AEROCAD_MAX_SECONDS": "1"}, "longer than allowed"),
    ):
        solver.start(**changes)
        run = api.ok(simulate(api, state))["id"]
        view = wait(lambda run=run: (r := state_of(api, state, run))["state"] == "failed" and r)
        assert reason in view["message"]
        solver.process.send_signal(signal.SIGTERM)
        solver.process.wait(20)

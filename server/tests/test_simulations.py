# SPDX-License-Identifier: GPL-3.0-or-later
"""Simulations: the server's side everywhere, and together with the real solver script on Linux.
OpenFOAM is a stand-in here (openfoam.sh); docs/web/solver.md tells what was run with the real one."""

import asyncio
import contextlib
import fcntl
import json
import os
import shutil
import signal
import struct
import subprocess
import sys
import time
import uuid
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import pytest
from conftest import REPO

from aerocad_server.errors import ApiError
from aerocad_server.simulations import MAX_QUEUED, Simulations, indicators

SCRIPT = REPO / "deploy/web/solver.sh"
linux = pytest.mark.skipif(sys.platform != "linux", reason="the solver runs on Linux")


def test_load_and_stability_warnings_are_independent_of_completion():
    results = {
        "conditions": {"settings": {"density": 1.2, "speed": 10}, "referenceArea": 0.1},
        "summary": {"dragN": 3, "cd": 0.5, "liftN": -6, "cl": -1, "sideN": 0.6, "cs": 0.1},
        "quality": {"status": "ok", "cdFluctuation": 0.005},
        "residuals": {"p": [1e-5] * 12, "iteration": [1500]},
    }
    view = {"state": "finished", "warnings": []}
    assert indicators(results, view) == []
    view["warnings"].append("Open edges")
    results["quality"]["cdFluctuation"] = 0.4
    results["summary"]["cl"] = 1  # inverted lift
    alerts = indicators(results, view)
    for problem in ("Open edges", "Drag band", "cl is inconsistent"):
        assert any(problem in warning for warning in alerts)
    assert len(alerts) == 3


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


def test_tunnel_checks_cad_seams_and_real_open_boundaries(server, jobs):
    api = server()
    a = api.with_scan()
    url = f"/api/v1/projects/{a['id']}/simulations/geometry/"
    scan = api.ok(api.http.get(url + str(a["parts"][0]["id"]), params={"revision": a["revision"]}))
    assert scan["boundaryEdges"] > 0 and not scan["watertight"]
    b = api.ok(api.command(a["id"], a["revision"], action="add_feature",
                           feature={"type": "box", "params": {"size": [40, 30, 20]}}))["project"]
    box = b["parts"][-1]
    result = api.ok(api.http.get(url + str(box["id"]), params={"revision": b["revision"]}))
    assert result["watertight"] and result["boundaryEdges"] == 0 and not result["problems"]
    assert api.http.get(url + str(box["id"]), params={"revision": a["revision"]}).status_code == 409
    solver_answers(jobs)
    case = api.ok(simulate(api, b, include=[box["id"]]))
    assert len(case["members"]) == 2 and case["sourceInDocument"]
    api.ok(api.command(a["id"], b["revision"], action="undo"))
    assert not runs(api, b)[0]["sourceInDocument"]


def test_plan_and_case_share_the_resolved_tunnel(server, jobs):
    api = server()
    state = api.with_scan()
    solver_answers(jobs)
    base = f"/api/v1/projects/{state['id']}/simulations"
    part = state["parts"][0]["id"]
    settings = dict(incidence=8, yaw=12, density=1.19, viscosityRatio=8.0, turbulenceIntensity=0.02,
                    domainScale=1.2, referenceArea=0.4, referenceLength=0.2, turbulenceModel="kOmega")
    body = {"part": part, "expectedRevision": state["revision"], "settings": settings}
    plan = api.ok(api.http.post(base + "/plan", json=body))
    assert plan["backgroundCells"] > 0 and len(plan["domainCorners"]) == 8
    assert plan["flowModel"][2] == pytest.approx(0.1391731)
    medium, surface = [api.ok(api.http.post(base + "/plan", json=body | {"settings": settings | {"mesh": level}}))
                       for level in ("medium", "surface")]
    assert surface["settings"]["mesh"] == "surface"
    for key in ("domainCorners", "baseCellSize", "backgroundCells", "referenceArea", "referenceLength", "flowModel"):
        assert medium[key] == surface[key]
    assert not runs(api, state)
    for wrong in ({"ground": True, "incidence": 1}, {"domainScale": 3}, {"include": [part]},
                  {"turbulenceModel": "other"}, {"rotatingWheels": True}, {"density": -1}):
        assert simulate(api, state, **wrong).status_code == 422
    a = api.ok(simulate(api, state, **settings))
    assert a["variant"] and a["members"][0]["geometry"] == state["parts"][0]["geometry"]
    folder = jobs / state["id"] / a["id"]
    assert "RASModel kOmega;" in (folder / "constant/turbulenceProperties").read_text()
    assert a["settings"]["referenceArea"] == plan["referenceArea"]
    assert simulate(api, state, match=a["id"]).status_code == 422
    assert api.http.get(base + "/" + a["id"] + "/fields/surface").status_code == 409
    (folder / "solver.json").write_text('{"state":"finished"}')
    assert api.http.get(base + "/" + a["id"] + "/fields/unknown").status_code == 404
    assert api.http.get(base + "/" + a["id"] + "/fields/surface").status_code == 422
    b = api.ok(simulate(api, state, match=a["id"], speed=55))
    assert a["settings"] == b["settings"]
    assert (folder / "system/blockMeshDict").read_bytes() == (
        folder.parent / b["id"] / "system/blockMeshDict").read_bytes()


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


def test_projects_share_the_places_in_the_queue(server, jobs, monkeypatch):
    api = server()
    one, two = api.with_scan("One"), api.with_scan("Two")
    solver_answers(jobs)
    for _ in range(MAX_QUEUED - 1):
        api.ok(simulate(api, one))
    ask, preparing = Simulations._ask, []

    async def together(self, s, op, **fields):
        if op == "prepareRun":
            preparing.append(s.project)
            for _ in range(100):  # until both are here, or the other one was refused
                if len(preparing) == 2:
                    break
                await asyncio.sleep(0.01)
        return await ask(self, s, op, **fields)

    monkeypatch.setattr(Simulations, "_ask", together)
    with ThreadPoolExecutor() as pool:
        answers = list(pool.map(lambda state: simulate(api, state), (one, two)))
    assert sorted(a.status_code for a in answers) == [202, 503]
    assert code(next(a for a in answers if a.status_code == 503)) == (503, "queue_full")
    assert len(list((jobs / "queue").iterdir())) == MAX_QUEUED

    # A preparation that fails gives its place back.
    next((jobs / "queue").iterdir()).unlink()

    async def fail(self, s, op, **fields):
        if op == "prepareRun":
            raise ApiError(422, "command_failed", "No")
        return await ask(self, s, op, **fields)

    monkeypatch.setattr(Simulations, "_ask", fail)
    assert [code(simulate(api, two)) for _ in range(2)] == [(422, "command_failed")] * 2
    monkeypatch.setattr(Simulations, "_ask", ask)
    api.ok(simulate(api, two))
    assert code(simulate(api, one)) == (503, "queue_full")


def test_cancelled_runs_leave_their_places_in_the_queue(server, jobs, monkeypatch):
    """The solver removes their entries only when it gets to them, which can take hours."""
    api = server()
    one, two = api.with_scan("One"), api.with_scan("Two")
    for state in (one, two):
        api.ok(api.save(state["id"], 1))
    solver_answers(jobs)

    def cancel(run):
        url = f"/api/v1/projects/{one['id']}/simulations/{run}/cancel"
        assert api.ok(api.http.post(url))["state"] == "cancelled"

    waiting = [api.ok(simulate(api, one))["id"] for _ in range(MAX_QUEUED)]
    assert code(simulate(api, two)) == (503, "queue_full")
    for run in waiting[:2]:
        cancel(run)
    # The same after a restart, and for two that ask for the last places at once with a third one.
    api = server()
    with ThreadPoolExecutor() as pool:
        answers = list(pool.map(lambda state: simulate(api, state), (one, two, one)))
    assert sorted(a.status_code for a in answers) == [202, 202, 503]
    assert code(simulate(api, two)) == (503, "queue_full")
    for run in waiting[2:]:
        cancel(run)
    api.ok(simulate(api, two))
    states = [r["state"] for r in (*runs(api, one), *runs(api, two))]
    assert (states.count("queued"), states.count("cancelled")) == (3, MAX_QUEUED)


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
        area = json.loads((folder / "case.json").read_text())["referenceArea"]
        assert view["final"]["cd"] == pytest.approx(0.8)
        assert view["final"]["dragN"] == pytest.approx(0.8 * 0.5 * 1.205 * 20**2 * area)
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
    first, waiting, second = (api.ok(simulate(api, state, label=x))["id"] for x in "ABC")
    solving(jobs, state, first)
    answer = api.ok(api.http.post(f"/api/v1/projects/{state['id']}/simulations/{waiting}/cancel"))
    assert answer["state"] == "cancelled"
    answer = api.ok(api.http.post(f"/api/v1/projects/{state['id']}/simulations/{first}/cancel"))
    assert answer["state"] in ("stopping", "cancelled")
    (solver.openfoam / "endless").unlink()
    wait(lambda: state_of(api, state, first)["state"] == "cancelled")
    assert solver.ended(jobs / state["id"] / first)
    assert state_of(api, state, first)["final"] is None
    wait(lambda: state_of(api, state, second)["state"] == "finished")
    assert state_of(api, state, waiting)["state"] == "cancelled"
    assert not (jobs / state["id"] / waiting / "log.aerocad").exists(), "it was never started"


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


@linux
def test_a_run_starts_only_after_that_is_on_the_disk(server, start, jobs, solver):
    api = server()
    state = api.with_scan()
    api.ok(api.save(state["id"], state["revision"]))
    (solver.openfoam / "endless").touch()
    first, second = (api.ok(simulate(api, state, label=x))["id"] for x in "AB")
    solving(jobs, state, first)
    folder = jobs / state["id"] / second
    blocker = folder / "solver.json.new"
    blocker.mkdir()  # nothing can be written there, not even by root
    api.ok(api.http.post(f"/api/v1/projects/{state['id']}/simulations/{first}/cancel"))
    (solver.openfoam / "endless").unlink()

    def refused():
        return solver.output.read_text().count("cannot write solver.json")

    def untouched():
        time.sleep(1.5)
        entries = [p.name.split(".")[2] for p in (jobs / "queue").iterdir()]
        return entries == [second] and not (folder / "applications").exists()

    wait(lambda: refused() == 1)
    assert untouched() and solver.process.poll() is None
    solver.kill()
    start.stop(api)
    api = server()
    assert untouched()
    solver.start()
    wait(lambda: refused() == 2)
    assert untouched() and state_of(api, state, second)["state"] == "queued"
    solver.stop()
    assert untouched()
    solver.start()
    blocker.rmdir()
    wait(lambda: state_of(api, state, second)["state"] == "finished")
    assert (folder / "applications").read_text().split().count("simpleFoam") == 1
    assert not list((jobs / "queue").iterdir())


@linux
def test_no_run_is_taken_while_the_solver_is_replaced(server, jobs, solver):
    api = server()
    state = api.with_scan()
    wait((jobs / "claim.lock").exists)
    with (jobs / "claim.lock").open() as replacing:
        fcntl.flock(replacing, fcntl.LOCK_EX)
        run = api.ok(simulate(api, state))["id"]
        time.sleep(2.5)
        assert state_of(api, state, run)["state"] == "queued"
        assert api.ok(api.http.get(f"/api/v1/projects/{state['id']}/simulations"))["solver"]["available"]
    wait(lambda: solver.output.read_text().count("started") == 1)
    with (jobs / "claim.lock").open() as f, pytest.raises(BlockingIOError):
        fcntl.flock(f, fcntl.LOCK_EX | fcntl.LOCK_NB)
    wait(lambda: state_of(api, state, run)["state"] == "finished")


def finished_box(server, jobs, last, mesh="coarse", fixed=False):
    api = server()
    project = api.create()
    state = api.ok(api.command(project["id"], project["revision"], action="add_feature",
                               feature={"type": "box", "params": {"size": [1000, 1000, 1000]}}))["project"]
    solver_answers(jobs)
    run = api.ok(simulate(api, state, iterations=500, referenceArea=1.0, speed=10.0, density=1.2,
                          mesh=mesh, fixedIterations=fixed))
    case = jobs / state["id"] / run["id"]
    (case / "solver.json").write_text('{"state":"finished","openfoam":"v2506"}')
    (case / "aerocad.status").write_text("finished\n")
    (case / "log.checkMesh").write_text("Mesh stats\n    cells: 10000\nMesh OK.\nEnd\n")
    (case / "log.simpleFoam").write_text(
        f"Time = {last}\ntime step continuity errors : sum local = 1e-6, global = 1e-8\n"
        f"SIMPLE solution converged in {last} iterations\nEnd\n"
    )
    for name, file, header, row in (
        ("forceCoeffs", "coefficient", "Cd Cs Cl", "0.5 0 0.1"),
        ("forces", "force", "total_x total_y total_z pressure_x viscous_x", "30 0 6 29 1"),
        ("solverInfo", "solverInfo", "Ux_initial Uy_initial Uz_initial k_initial omega_initial p_initial",
         "1e-6 1e-6 1e-6 1e-6 1e-6 1e-6"),
    ):
        directory = case / "postProcessing" / name / "0"
        directory.mkdir(parents=True, exist_ok=True)
        (directory / (file + ".dat")).write_text(
            "# Time " + header + "\n" + "".join(f"{i} {row}\n" for i in range(1, last + 1))
        )
    wall = case / "postProcessing/yPlus/0/yPlus.dat"
    wall.parent.mkdir(parents=True)
    wall.write_text(f"# Time patch min max average\n{last} part 35 175 100\n")
    return api, state, case, f"/api/v1/projects/{state['id']}/simulations"


@pytest.mark.parametrize("last", [300, 500, 501])
def test_fixed_budget_requires_exact_coverage_without_claiming_convergence(server, jobs, last):
    api, state, case, url = finished_box(server, jobs, last, fixed=True)
    log = case / "log.simpleFoam"
    log.write_text(log.read_text().replace(f"SIMPLE solution converged in {last} iterations\n", ""))
    result = api.ok(api.http.get(url + "/" + case.name))["results"]
    assert result["conditions"]["settings"]["fixedIterations"] is True
    assert result["quality"]["solverConverged"] is False
    assert result["quality"]["forcesSettled"] is False
    assert (result["summary"] is not None) == (last == 500)
    assert (runs(api, state)[0]["final"] is not None) == (last == 500)
    if last != 500:
        assert "fixed iteration budget" in " ".join(result["finalResults"]["reasons"])
    else:
        assert result["quality"]["checks"]["iterationBudget"] == "passed"
        assert result["quality"]["status"] == "ok"


@pytest.mark.parametrize("step, continuity", [(172, "0.0019210413"), (177, "0.0014040732")])
def test_invalid_final_physics_after_force_stop(server, jobs, step, continuity):
    # CAD-455 comment 14028. Replay only the observed stop and balance,
    # without any private project geometry or fabricated experimental loads.
    api, state, case, url = finished_box(server, jobs, step)
    (case / "log.simpleFoam").write_text(
        f"Time = {step}\ntime step continuity errors : sum local = {continuity}, global = 1e-8\n"
        "average: forces condition satisfied\nStopping calculation\nWriting fields\nEnd\n"
    )
    result = api.ok(api.http.get(url + "/" + case.name))["results"]
    q = result["quality"]
    assert q["forcesSettled"] and not q["solverConverged"]
    assert q["checks"]["convergence"] == "passed" and q["checks"]["massBalance"] == "failed"
    assert result["current"] and result["summary"] is None
    assert runs(api, state)[0]["final"] is None


def test_force_stop_separates_residual_control_from_the_looser_screen(server, jobs):
    api, _, case, url = finished_box(server, jobs, 300)
    (case / "log.simpleFoam").write_text(
        "Time = 300\ntime step continuity errors : sum local = 1e-6, global = 1e-8\n"
        "average: forces condition satisfied\nStopping calculation\nWriting fields\nEnd\n"
    )
    path = case / "postProcessing/solverInfo/0/solverInfo.dat"
    data = path.read_text().splitlines()
    # GMK moving-road control, a72ca1a6. Uy and p both pass 1e-3.
    for row, fields in [
        ("300 1e-6 7.7337545e-4 1e-6 1e-6 1e-6 1.587571e-4", "Uy, p"),
        ("300 1e-5 1e-6 1e-6 1e-5 1e-6 1e-4", "Ux, k, p"),
        ("300 9e-6 9e-6 9e-6 9e-6 9e-6 9e-5", ""),
    ]:
        path.write_text("\n".join(data[:-1] + [row]) + "\n")
        result = api.ok(api.http.get(url + "/" + case.name))["results"]
        quality = result["quality"]
        assert quality["forcesSettled"] and quality["status"] == "ok" and result["summary"]
        if fields:
            assert len(quality["alerts"]) == 1
            assert "residual targets were met for " + fields + "." in quality["alerts"][0]
        else:
            assert not quality["alerts"]


@pytest.mark.parametrize("reason", ["continuity", "lift", "side"])
def test_invalid_final_physics_excludes_list_and_report_but_keeps_history(server, jobs, reason):
    api, state, case, url = finished_box(server, jobs, 300)
    if reason == "continuity":
        log = case / "log.simpleFoam"
        log.write_text(log.read_text().replace("sum local = 1e-6", "sum local = 0.1"))
    else:
        path = case / "postProcessing/forces/0/force.dat"
        data = path.read_text().splitlines()
        data[0] += " pressure_y viscous_y pressure_z viscous_z"
        for i in range(1, len(data)):
            data[i] += " 0 0 5 1" if i != 264 else (" 0 0 4 1" if reason == "lift" else " 1 0 5 1")
        path.write_text("\n".join(data) + "\n")
    result = api.ok(api.http.get(url + "/" + case.name))["results"]
    assert runs(api, state)[0]["final"] is None
    assert result["summary"] is None and not result["finalResults"]["available"]
    assert reason in " ".join(result["finalResults"]["reasons"]).lower()
    assert result["current"] and result["history"]["cd"]


def test_iteration_indicator_uses_previous_full_window_even_after_an_early_stop(server, jobs):
    api, state, case, url = finished_box(server, jobs, 300)
    for name, file, before, after in (
        ("forceCoeffs", "coefficient", "0.5 0 0.1", "0.5 0 0.08"),
        ("forces", "force", "30 0 6", "30 0 4.8"),
    ):
        path = case / f"postProcessing/{name}/0/{file}.dat"
        path.write_text(path.read_text().replace(before, after, 240))
    result = api.ok(api.http.get(url + "/" + case.name))["results"]
    assert result["quality"]["checks"]["stationarity.Cl"] == "failed"
    assert result["summary"]["iterationIndicator"]["liftN"] == pytest.approx(1.2)
    assert result["summary"]["iterationIndicator"]["cl"] == pytest.approx(0.02)
    assert result["summary"]["spread"]["cl"] == 0


def test_final_loads_require_actual_solver_tail(server, jobs):
    api, state, case, url = finished_box(server, jobs, 300)

    def read():
        return api.ok(api.http.get(url + "/" + case.name))["results"]

    assert read()["finalResults"]["available"] and runs(api, state)[0]["final"]
    for file in ("forces/0/force.dat", "forceCoeffs/0/coefficient.dat"):
        path = case / "postProcessing" / file
        path.write_text("".join(path.read_text().splitlines(True)[:251]))
    result = read()
    assert runs(api, state)[0]["final"] is None
    assert result["summary"] is None and not result["finalResults"]["available"]
    assert "300" in " ".join(result["finalResults"]["reasons"])
    assert result["provisional"] and result["history"]["iteration"][-1] == 250
    for log in ("", "Time = 250\n", "Time = 250.5\nEnd\n", "Time = 250\nEnd\nCreate time\n"):
        (case / "log.simpleFoam").write_text(log)
        assert not read()["finalResults"]["available"]
        assert runs(api, state)[0]["final"] is None


@pytest.mark.parametrize("spike", [None, 397, 398])
def test_full_trace_residual_alert(server, jobs, spike):
    api, _, case, url = finished_box(server, jobs, 400)
    if spike:
        path = case / "postProcessing/solverInfo/0/solverInfo.dat"
        lines = path.read_text().splitlines(True)
        lines[spike] = lines[spike].rsplit(" ", 1)[0] + " 1500\n"
        path.write_text("".join(lines))
    result = api.ok(api.http.get(url + "/" + case.name))["results"]
    assert len(result["residuals"]["p"]) <= 200
    alerts = result["quality"]["alerts"] + result["quality"]["warnings"]
    assert result["quality"]["status"] == ("warning" if spike else "ok")
    assert any("p residual" in alert and "extreme" in alert for alert in alerts) == bool(spike)
    assert result["finalResults"]["available"]


def test_matched_size_warning_uses_current_body(server, jobs):
    api, state, case, url = finished_box(server, jobs, 300)
    state = api.ok(api.command(state["id"], state["revision"], action="add_feature",
                               feature={"type": "box", "params": {"size": [1, 1, 1]}}))["project"]

    def plan(part, **settings):
        data = {"part": part["id"], "expectedRevision": state["revision"], "settings": settings}
        return data, api.ok(api.http.post(url + "/plan", json=data))

    a, b = state["parts"]
    _, control = plan(a, match=case.name)
    _, single = plan(b)
    data, matched = plan(b, match=case.name)
    assert not control["warnings"] and "only 1 mm" in " ".join(single["warnings"])
    for key in ("referenceArea", "referenceLength", "domainCorners", "baseCellSize"):
        assert matched[key] == control[key]
    run = api.ok(api.http.post(url, json={**data, "requestId": str(uuid.uuid4())}))
    saved = json.loads((case.parent / run["id"] / "request.json").read_text())
    assert matched["warnings"] == run["warnings"] == saved["warnings"] == single["warnings"]


def test_web_air_limits_apply_to_preview_and_run(server, jobs):
    api, state, _, url = finished_box(server, jobs, 300)

    def plan(**settings):
        data = {"part": state["parts"][0]["id"], "expectedRevision": state["revision"], "settings": settings}
        return api.http.post(url + "/plan", json=data)

    for invalid in (dict(speed=1e-200), dict(turbulenceIntensity=1e-200), dict(viscosityRatio=1e-310),
                    dict(referenceArea=1e-310), dict(referenceLength=1e-310)):
        assert plan(**invalid).status_code == simulate(api, state, **invalid).status_code == 422
    assert len(runs(api, state)) == 1
    assert api.ok(plan(speed=40))["warnings"] == []
    warning = api.ok(plan(speed=150))["warnings"]
    assert "Mach 0.3" in " ".join(warning)
    assert api.ok(simulate(api, state, speed=150))["warnings"] == warning


def test_field_time_and_acf1_units(server, jobs):
    api, _, case, url = finished_box(server, jobs, 300)
    endpoint = url + "/" + case.name
    output = case / "postProcessing"

    def vtk(relative, time, tracks=False, pressure=True):
        file = output / relative
        file.parent.mkdir(parents=True, exist_ok=True)
        cells = "LINES 1 4\n3 0 1 2" if tracks else "POLYGONS 1 4\n3 0 1 2"
        p = "p 1 3 float\n25 -50 0\n" if pressure else ""
        file.write_text(
            "# vtk DataFile Version 2.0\nfixture\nASCII\nDATASET POLYDATA\n"
            f"FIELD FieldData 1\nTimeValue 1 1 float\n{time}\n"
            f"POINTS 3 float\n0 0 0 0.1 0 0 0 0.1 0\n{cells}\n"
            f"POINT_DATA 3\nFIELD FieldData {1 + int(pressure)}\n{p}U 3 3 float\n10 2 3 10 2 3 10 2 3\n"
        )

    def field(name):
        return api.http.get(endpoint + "/fields/" + name)

    vtk("surfaces/250/part.vtk", 250)
    vtk("surfaces/250/sectionX_2.vtk", 250)
    vtk("sets/streamLines/250/track0.vtk", 250, tracks=True)
    metadata = api.ok(api.http.get(endpoint))["results"]["fields"]
    assert not metadata["surface"] and not metadata["streamlines"] and not metadata["sections"]
    for name in ("surface", "streamlines", "sectionX_2"):
        assert code(field(name)) == (422, "no_field")
    vtk("surfaces/300/part.vtk", 250)
    vtk("sets/streamLines/300/track0.vtk", 250, tracks=True)
    metadata = api.ok(api.http.get(endpoint))["results"]["fields"]
    assert not metadata["surface"] and not metadata["streamlines"]
    assert code(field("surface")) == (422, "no_field")
    vtk("surfaces/300/part.vtk", 300, pressure=False)
    assert code(field("surface")) == (422, "no_field")
    vtk("surfaces/300/part.vtk", 300)
    vtk("sets/wakeLines/300/track0.vtk", 300, tracks=True)
    assert api.ok(api.http.get(endpoint))["results"]["fields"]["streamlines"]
    tracks = field("streamlines").content
    assert struct.unpack_from("<4sIII", tracks) == (b"ACF1", 7, 3, 4)
    data = field("surface").content
    assert struct.unpack_from("<4sIII", data) == (b"ACF1", 6, 3, 3)
    # +Y flow. One solver metre is 1000 model mm. Pressure is kinematic.
    assert struct.unpack_from("<9f", data, 16) == pytest.approx((500, 500, 500, 500, 600, 500, 400, 500, 500))
    assert struct.unpack_from("<3f", data, 52) == pytest.approx((0.5, -1, 0))
    assert struct.unpack_from("<3f", data, 64) == pytest.approx((-2, 10, 3))
    assert struct.unpack_from("<3I", data, 100) == (0, 1, 2)

    # Even a complete, correctly timestamped write can come from a divergent
    # solution. Exercise the measured CAD-451 decay-control failure directly.
    log = case / "log.simpleFoam"
    original = log.read_text()
    for bad in ("895658804.1", "nan", "-0.01", "0.001001"):
        log.write_text(original.replace("sum local = 1e-6", f"sum local = {bad}"))
        results = api.ok(api.http.get(endpoint))["results"]
        assert results["summary"] is None and results["current"]
        assert not results["fields"]["surface"] and not results["fields"]["streamlines"]
        for name in ("surface", "streamlines"):
            assert code(field(name)) == (422, "no_field")
    log.write_text(original.replace("sum local = 1e-6", "sum local = 0.001"))
    assert field("surface").content == data


@pytest.mark.parametrize("row, reason", [
    ("-30 0 6 -29 -1", "inconsistent"),
    ("30 0 6 29 -1", "viscous"),
    ("30 3 6 29 1", "inconsistent"),
    ("30 0 -6 29 1", "inconsistent"),
])
def test_load_integrity_at_unsampled_steps(server, jobs, row, reason):
    api, state, case, url = finished_box(server, jobs, 400)
    path = case / "postProcessing/forces/0/force.dat"
    path.write_text(path.read_text().replace("398 30 0 6 29 1", "398 " + row))
    result = api.ok(api.http.get(url + "/" + case.name))["results"]
    assert result["summary"] is None and runs(api, state)[0]["final"] is None
    assert result["current"] and not result["finalResults"]["available"]
    assert any(reason in message and "398" in message for message in result["finalResults"]["reasons"])


def test_prism_layers_use_actual_mean_and_reject_partial_log(server, jobs):
    api, _, case, url = finished_box(server, jobs, 300, mesh="medium")
    path = case / "log.snappyHexMesh"

    def quality():
        return api.ok(api.http.get(url + "/" + case.name))["results"]["quality"]

    # GMK v2506, case 20261226T084802-6e06322f26. The first table contains
    # requested values only. The final percentage measures thickness.
    before = "part 6555     2      0.00587   0.0118  \n"
    header = "patch faces        layers        overall thickness\n              target   mesh     [m]       [%]\n"
    actual = header + "part 6555     2        1.84     0.00949   76.7    \n"
    for bad in (before + "End\n", before + actual, actual.replace("1.84", "nan") + "End\n",
                actual.replace(header, "") + "End\n"):
        path.write_text(bad)
        q = quality()
        assert q["prismLayers"] == {}
        assert "Missing final prism layer" in " ".join(q["alerts"])
    path.write_text(before + actual + "End\n\nFinalising parallel run\n")
    q = quality()
    assert q["prismLayers"]["part"] == {"faces": 6555, "requested": 2, "mean": 1.84}
    assert not q["alerts"]
    path.write_text(actual.replace("1.84", "0.9") + "End\n")
    assert "fewer than one" in " ".join(quality()["alerts"])


def test_y_plus_is_separate_from_mesh_and_load_integrity(server, jobs):
    api, _, case, url = finished_box(server, jobs, 300)
    path = case / "postProcessing/yPlus/0/yPlus.dat"

    def quality():
        result = api.ok(api.http.get(url + "/" + case.name))["results"]
        assert result["finalResults"]["available"] and result["quality"]["meshOk"]
        return result["quality"]

    assert not quality()["alerts"]
    path.write_text("300 part 30 100 50\n300 part 40 400 110\n")
    q = quality()
    assert q["yPlus"]["part"] == {"min": 40, "max": 400, "mean": 110}
    assert "part y+ mean 110" in " ".join(q["alerts"])
    for bad in ("299 part 30 100 70\n", "300 part 30 120 nan\n", "300 part 30 120 80", "300 part 60 40 20\n"):
        path.write_text(bad)
        assert "Missing final y+" in " ".join(quality()["alerts"])
    path.unlink()
    assert quality()["yPlus"] == {}

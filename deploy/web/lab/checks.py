# SPDX-License-Identifier: GPL-3.0-or-later
"""Extra Docker build targets and isolated acceptance tests for Web commits."""

import hashlib
import json
import math
import os
import re
import shutil
import signal
import subprocess as sp
import time
import urllib.error
import urllib.request
import uuid

# Extend the candidate's own stages. Never copy a Mac build, .git, or an operator home.
UNITS = """
FROM engine AS units
RUN apt-get update && apt-get install -y --no-install-recommends git catch2
COPY tests tests
RUN --mount=type=cache,target=/root/.cache/ccache \\
    cmake -S . -B build -DAEROCAD_BUILD_TESTS=ON \\
    && cmake --build build --parallel JOBS && ccache -s
COPY web/tests web/tests
COPY tools tools
COPY deploy/web deploy/web
RUN chown -R 10001:10001 build
ENV HOME=/tmp
USER 10001:10001
"""

BROWSER = """
FROM check AS browser
USER root
COPY --from=web /usr/local/bin/node /usr/bin/node
COPY --from=web /src/web/package*.json /check/web/
COPY --from=web /src/web/node_modules /check/web/node_modules
WORKDIR /check/web
ENV CI=1 PLAYWRIGHT_BROWSERS_PATH=/opt/browsers AEROCAD_PYTHON=/app/venv/bin/python AEROCAD_BIN=/app/bin
RUN node node_modules/@playwright/test/cli.js install --with-deps chromium --only-shell \\
    && apt-get update && apt-get install -y --no-install-recommends socat \\
    && mkdir -p /check/build && chown 10001:10001 /check/build
COPY --from=web /src/web /check/web
COPY --from=runtime /app/server /check/server
COPY --from=release /app/build.json /app/build.json
ENV HOME=/tmp
USER 10001:10001
CMD ["node", "node_modules/@playwright/test/cli.js", "test", "--workers=2"]
"""


def wind_image(job, src):
    compose = (src / "deploy/web/compose.yaml").read_text()
    solver = re.search(r"image: (opencfd/openfoam-default:\d+@sha256:[a-f0-9]{64})", compose)[1]
    extra = (
        UNITS.replace("JOBS", str(job.state["jobs"]))
        + f"""
FROM {solver} AS wind
USER root
RUN apt-get -o Dir::Etc::sourcelist=sources.list.d/ubuntu.sources -o Dir::Etc::sourceparts=- update \\
 && apt-get install -y --no-install-recommends libocct-modeling-algorithms-7.6t64 libocct-visualization-7.6t64
COPY --from=units /src/build/bin/test_cfd /src/build/bin/test_cfd_validation /usr/bin/
ENV HOME=/tmp
USER 10001:10001
WORKDIR /tmp
ENTRYPOINT []
CMD ["/usr/bin/test_cfd", "[openfoam]"]
"""
    )
    image = job.project + ":wind"
    job.build(src, "wind", image, extra)
    return image


def suites(job, src):
    with job.step("cpp-worker-integration"):
        image = job.project + ":units"
        job.build(src, "units", image, UNITS.replace("JOBS", str(job.state["jobs"])))
        run(*job.container(image, "python3", "-m", "unittest", "discover", "-s", "tests/tools"))
        # Discovery writes CTest files at run time.
        cmd = "ctest --test-dir build --output-on-failure --no-tests=error -LE 'gui|openfoam' -j 3"
        run(*job.container(image, "sh", "-ec", "build/bin/test_worker && " + cmd))
    if job.state["mode"] == "build":
        with job.step("openfoam-box"):
            image = wind_image(job, src)
            run(*job.container(image))
        with job.step("openfoam-ahmed"):
            run(*job.container(image, "/usr/bin/test_cfd_validation", "[validation]"))
    browser(job, src)


def browser(job, src, focused=False):
    with job.step("migration-browser" if focused else "chromium"):
        image = job.project + ":browser"
        extra = BROWSER
        if (src / "docs/web/physics/ahmed-pair.json").is_file():
            extra += "COPY docs/web/physics/ahmed-pair.json /check/docs/web/physics/\n"
        job.build(src, "browser", image, extra)
        if not (src / "web/tests/simulationAudit.spec.ts").is_file() and not focused:
            run(*job.container(image))
            return
        # Keep the temporary catalogue suite separate from the installed solver bridge.
        output = job.out / "browser" / "audit"
        output.mkdir(parents=True)
        output.chmod(0o777)
        tests = ["simulation"] if focused else []
        run(*job.container(image, "node", "node_modules/@playwright/test/cli.js",
                           "test", *tests, "--workers=2", "--output=/audit/results",
                           mounts=("-v", f"{output}:/audit")))


def run(*cmd, **kwargs):
    sp.run(cmd, check=True, **kwargs)


def require(ok, message):
    if not ok:
        raise RuntimeError(message)


# The release tool resets the subprocess environment for Compose. Preserve only the
# private endpoint via PATH. UID 0 here maps to the unprivileged lab user on the host.
INSTALL = """
import os,runpy,sys
script,project,*args=sys.argv[1:]
sys.argv=[script,*args]
entry=runpy.run_path(script)['main']
entry.__globals__['PROJECT']=project
raise SystemExit(entry())
"""


def exercise_solver(job, port, phase="", controls=False):
    suite = "migration.spec.ts" if phase else "simulation --grep 'a real run'"
    # The browser only sees a marker directory and the private Compose network.
    # A test can request a restart of this job's app, never issue Docker commands.
    bridge = job.out / "browser"
    bridge.mkdir(exist_ok=True)
    # The parent directory is private to the lab. Both mapped Chromium and the
    # controller must be able to create and remove restart markers.
    bridge.chmod(0o777)
    name = job.project + "-e2e"
    cmd = [
        "docker",
        "run",
        "--rm",
        "--label",
        f"aerolab={job.key}",
        "--name",
        name,
        "--network",
        job.project + "_aerocad",
        "--memory",
        "4g",
        "--pids-limit",
        "512",
        "-v",
        f"{bridge}:/bridge",
        "-e",
        f"AEROCAD_URL=http://127.0.0.1:{port}",
        "-e",
        "AEROCAD_SOLVER=1",
        "-e",
        f"AEROCAD_CFD_CONTROLS={int(controls)}",
        "-e",
        f"AEROCAD_MIGRATION={phase}",
        "-e",
        "AEROCAD_RESTART=touch /bridge/restart; timeout 60 sh -c 'while test -e /bridge/restart; do sleep .1; done'",
        job.project + ":browser",
        "sh",
        "-ec",
        (
            f"socat TCP-LISTEN:{port},bind=127.0.0.1,reuseaddr,fork TCP:app:8796 & "
            f"exec node node_modules/@playwright/test/cli.js test {suite} --output=/bridge/results{phase}"
        ),
    ]
    count = 0
    with sp.Popen(cmd) as child:
        try:
            while child.poll() is None:
                marker = bridge / "restart"
                if marker.exists():
                    run("docker", "restart", "gmk-" + job.project, timeout=55)
                    marker.unlink()
                    count += 1
                time.sleep(0.2)
            require(
                child.returncode == 0
                and count >= (2 if phase in ("", "upgrade") else 1)
                and (not controls or list(bridge.rglob("refinement.png")))
                and (phase or list(bridge.rglob("result.png"))),
                "OpenFOAM browser test did not complete with a restart and results",
            )
        finally:
            if child.poll() is None:
                child.kill()


def project_request(port, path, data=None):
    origin = f"http://127.0.0.1:{port}"
    binary = isinstance(data, bytes)
    request = urllib.request.Request(
        origin + "/api/v1/projects" + path,
        data=data if binary or data is None else json.dumps(data).encode(),
        headers={
            "Origin": origin,
            "Content-Type": "application/octet-stream" if binary else "application/json",
        },
    )
    with urllib.request.urlopen(request, timeout=30) as reply:
        return json.load(reply)


def lip_state(port, project):
    """Keep the exact browser mesh. BREP reload can change double coordinates below 1e-12 mm."""
    for part in project["parts"]:
        if part["kind"] != "body":
            continue
        url = (f"http://127.0.0.1:{port}/api/v1/projects/{project['id']}/parts/{part['id']}"
               f"/mesh?revision={project['revision']}&lod=0")
        with urllib.request.urlopen(url, timeout=30) as reply:
            length = int.from_bytes(reply.read(4), "little")
            layout = json.loads(reply.read(length))
            payload = reply.read()
        require(payload and layout["triangleCount"] == part["triangles"] > 0, "Incomplete lip mesh")
        part["meshSha256"] = hashlib.sha256(payload).hexdigest()
    return project


def seed(src, port, with_variants=False, red=False, *, check_display=False):
    """Saves a project with a scan. `with_variants`: also a lip made on it, with another thickness in a
    second variant, which the version before must still open after a rollback. `red`: the lip has lost its
    outline and is saved as a step that fails."""
    def post(path, data):
        return project_request(port, path, data)

    name = "Upgrade fixture"
    if with_variants:
        name = "Lost outline fixture" if red else "Lip variants fixture"
    project = "/" + post("", {"name": name})["id"]
    asset = post(
        project + "/assets?name=dome_scan.stl", (src / "tests/data/models/dome_scan.stl").read_bytes()
    )
    revision = 0

    def command(lost=False, **action):
        nonlocal revision
        body = {"expectedRevision": revision, "requestId": str(uuid.uuid4()), "command": action}
        state = post(project + "/commands", body)["project"]
        revision = state["revision"]
        failed = [f["name"] for f in state["timeline"]["features"] if f["status"] == "error"]
        require(bool(failed) == lost, f"Failed steps of the fixture: {failed}")
        return state

    scan = command(action="import", asset=asset["id"])["parts"][0]
    if with_variants:
        low, high = scan["bounds"]["min"], scan["bounds"]["max"]
        point = [(low[0] + high[0]) / 2, (low[1] + high[1]) / 2, high[2]]
        on = {"part": scan["id"], "point": point, "across": False}
        sketch = command(action="create_sketch", on=on)["timeline"]["features"][-1]["id"]
        for corner in ([-15, -10], [10, 10]):
            rectangle = {"type": "rectangle", "corner": corner, "width": 12, "height": 8}
            command(action="add_curves", sketch=sketch, curves=[rectangle])
        command(action="set_parameter", name="unused", expression="3 mm")
        command(action="set_parameter", name="lip", expression="2 mm")
        lip = {"sketch": sketch, "side": "outside", "points": [[-9, -6]]}

        def feature(thickness):
            return {"type": "part_on_surface", "params": lip | {"thickness": thickness}}

        made = command(action="add_feature", feature=feature(2))["timeline"]["features"][-1]["id"]
        command(action="duplicate_variant", name="Thicker")
        changed = command(action="edit_feature", id=made, feature=feature("lip * 2"))
        if check_display:
            # CAD-441. Leave B inactive at save so its display must survive in the project file.
            body, = (p["id"] for p in changed["parts"] if p["kind"] == "body")
            command(action="rename", part=body, name="Control lip B")
            command(action="set_color", part=body, color="#c94f45")
            changed = command(action="set_visible", part=scan["id"], visible=False)
            b = next(p for p in changed["parts"] if p["id"] == body)
            require(b["name"] == "Control lip B" and b["color"] == "#c94f45"
                    and not next(p["visible"] for p in changed["parts"] if p["id"] == scan["id"]),
                    "B display fixture did not take effect")
        thicker = lip_state(port, changed)
        active = command(action="toggle_variant")
        if check_display:
            a, = (p for p in active["parts"] if p["kind"] == "body")
            require(a["name"] != b["name"] and a["color"] != b["color"]
                    and next(p["visible"] for p in active["parts"] if p["id"] == scan["id"]),
                    "B display leaked into A")
        if red:
            active = command(lost=True, action="delete_curves", sketch=sketch, curves=[0, 1, 2, 3])
    post(project + "/save", {"expectedRevision": revision})
    if with_variants:
        return lip_state(port, active), thicker


def verify_lip(port, fixture, *, legacy=False, baseline=None):
    """Compare the pre-save states, including the inactive result, after an actual engine change."""
    active, thicker = fixture
    path = "/" + active["id"]
    actual = lip_state(port, project_request(port, path))
    require(not actual["dirty"] and not actual.get("recovery"), "Lip reopened with pending edits")
    require(actual["savedRevision"] == actual["revision"] == active["revision"], "Lip revision changed")

    def bounds(a, b):
        require(all(math.isclose(x, y, abs_tol=1e-9, rel_tol=0) for key in ("min", "max", "size")
                    for x, y in zip(a[key], b[key], strict=True)), f"Lip bounds changed: {a} vs {b}")

    def compare(expected, found, fields):
        for field in fields:
            require(found[field] == expected[field],
                    f"{active['name']} {field} changed: {found[field]} vs {expected[field]}")
        bounds(expected["bounds"], found["bounds"])
        for before, after in zip(expected["parts"], found["parts"], strict=True):
            # Compare imports and sketches exactly. For a rebuilt body the double-precision
            # digest can differ. Keep its full-resolution mesh bytes and all other metadata.
            if before["kind"] == "body":
                bounds(before["bounds"], after["bounds"])
                before, after = (dict(p) for p in (before, after))
                for p in (before, after):
                    del p["geometry"], p["bounds"]
            require(before == after, f"Lip part changed: {before} vs {after}")

    compare(active, actual, ("id", "name"))
    if baseline:
        require(actual["parts"] == baseline["parts"], "Saved lip changed between engine restarts")
    if legacy:
        print("Previous release read the saved lip with the same geometry and part metadata", flush=True)
        return  # The old engine must never edit an M6 project.
    require(actual["timeline"] == active["timeline"] and actual["variants"] == active["variants"],
            "Saved lip timeline or variants changed")
    if not baseline:
        return actual  # The first M6 reopen, before backup. No changes.
    require(active["parts"] != thicker["parts"], "The lip fixture must distinguish A and B")
    for wanted in (thicker, active):
        actual = project_request(port, path + "/commands", {
            "expectedRevision": actual["revision"], "requestId": str(uuid.uuid4()),
            "command": {"action": "toggle_variant"},
        })["project"]
        compare(wanted, lip_state(port, actual), ("timeline", "variants"))
    print(f"Verified A/B/A for {active['name']}, saved revision {active['revision']}", flush=True)


def rc1_history(port, before=None, *, phase, surface=False):
    """Keep one closed disposable solid and its RC1 solver files through the image cycle.
    `surface`: the version before knows the Surface profile too."""
    if before is None:
        path = "/" + project_request(port, "", {"name": "RC1 load control"})["id"]
        made = project_request(port, path + "/commands", {
            "expectedRevision": 0, "requestId": str(uuid.uuid4()),
            "command": {"action": "add_feature", "feature": {"type": "box", "params": {"size": [480, 200, 125]}}},
        })["project"]
        project_request(port, path + "/save", {"expectedRevision": made["revision"]})
    else:
        path = "/" + before["project"]["id"]
    project = lip_state(port, project_request(port, path))
    require(not project["dirty"] and not project.get("recovery"), "Unsaved RC1 fixture")
    saved = {k: project[k] for k in ("id", "parts", "timeline", "variants", "savedRevision")}
    if before:
        require(before["project"] == saved, "RC1 model or metadata changed")
    base = path + "/simulations"
    records = dict(before["runs"]) if before else {}
    if phase in ("original", "upgrade"):
        for _ in range(60):
            if project_request(port, base)["solver"]["available"]:
                break
            time.sleep(1)
        fixed = phase == "upgrade"
        request = {"expectedRevision": project["revision"], "part": project["parts"][0]["id"],
                   "requestId": str(uuid.uuid4()), "settings": {
                       "speed": 20, "flowDirection": "+X", "iterations": 300, "label": phase,
                       "mesh": "surface" if fixed else "coarse",
                       **({"fixedIterations": True} if fixed else {})}}
        started = project_request(port, base, request)
        for _ in range(300):
            history = project_request(port, base)["runs"]
            state = next(r["state"] for r in history if r["id"] == started["id"])
            if state not in ("queued", "running"):
                break
            time.sleep(1)
        require(state == "finished", f"RC1 fixture did not finish: {state}")
        records[phase] = {"id": started["id"], "request": request}
    for label, item in records.items():
        # A previous image cannot interpret the newly introduced Surface
        # profile. Only inspect the old solution on the old binary.
        if phase == "rollback" and label != "original" and not surface:
            continue
        detail = project_request(port, base + "/" + item["id"])
        r = detail["results"]
        require(r["finalResults"]["available"], f"Unusable {label} control in {phase}: {r['finalResults']}")
        signature = {key: r["summary"][key] for key in ("cd", "cl", "cs", "dragN", "sideN", "liftN", "iterations")}
        signature.update({k: r["conditions"][k] for k in ("geometryHash", "frame", "domain", "referenceArea")})
        require(signature == item.setdefault("signature", signature), "Changed solver history")
        if label == "upgrade":
            require(signature["iterations"] == 300 and r["quality"]["checks"]["iterationBudget"] == "passed",
                    "Incomplete fixed control")
            require(r["quality"]["prismLayers"].get("part", {}).get("requested") == 2, "Missing final layers")
        elif phase == "upgrade":
            # Replaying a pre-extension request with no new defaults must
            # recover the old id without starting a second case.
            require(project_request(port, base, item["request"])["id"] == item["id"], "RC1 request replay changed")
        print("GMK-COMPAT", json.dumps(dict(phase=phase, label=label, signature=signature,
              quality=r["quality"]["status"], layers=r["quality"].get("prismLayers"))), flush=True)
    if phase != "rollback":
        require(len(project_request(port, base)["runs"]) == len(records), "Unexpected solver case count")
    return {"project": saved, "runs": records}


def rehearse(job, src):
    bundle = job.out / "bundle"
    old = job.work / "previous"
    previous = job.state["previous"] or "c7cbc1cccd300d5b7b7e01b9f8e4074f2d9f60b6"
    if previous == src.name:
        previous = "50547099877f8efdcc58bfe673f0c4936782e8d6"
    job.update(previous=previous)
    job.package(job.source(previous), old)
    port = 19000 + int(job.key[-4:], 16) % 1000
    root = job.data / "installation"
    shim = job.work / "docker"
    shim.write_text(
        f'#!/bin/sh\nexport DOCKER_HOST="{os.environ["DOCKER_HOST"]}"\nexec /usr/bin/docker "$@"\n'
    )
    shim.chmod(0o700)

    def release(*args, tool=bundle, stderr=None, until=None):
        """`until` cuts the tool off, like a lost connection, as soon as that is true. Returns how it ended."""
        command = ["rootlesskit", "--net=host", "python3", "-I", "-B", "-c", INSTALL, tool / "aerocad_release.py",
                   job.project, "--root", root, "--port", str(port), *args]
        env = {**os.environ, "PATH": f"{job.work}:/usr/bin:/bin"}
        if until is None:
            return run(*command, stderr=stderr, env=env)
        started = sp.Popen(command, env=env, start_new_session=True)
        while started.poll() is None and not until():
            time.sleep(0.02)
        if started.returncode is None:
            os.killpg(started.pid, signal.SIGKILL)
        return started.wait()

    def verify(expected):
        manifest = json.loads((expected / "manifest.json").read_text())
        info = json.loads(sp.check_output(["docker", "inspect", "gmk-" + job.project]))[0]
        require(
            info["Image"] == manifest["imageId"]
            and info["Config"]["Labels"]["com.docker.compose.project"] == job.project
            and info["State"]["Health"]["Status"] == "healthy",
            "Unexpected running release",
        )

    migrate = (previous == "4ed31f87c5cb7c08b9a4ac7da654e91d894b55e4"
               and (src / "web/tests/migration.spec.ts").is_file())
    # Staging baselines need the guarded update even without the new CFD controls.
    from_rc1 = previous == "fb476d145ad4a0891d3fac7b049063f85ae6267d"
    from_rc2 = previous == "b5192ffb94d5e2ed449b676a3124dbcbaafe3c86"
    guarded = migrate or from_rc1 or from_rc2
    rc1 = (from_rc1 or from_rc2) and "fixedIterations" in (src / "server/aerocad_server/simulations.py").read_text()
    focused = job.state["mode"] == "migration"
    require(not focused or migrate, "Migration requires the deployed M4 SHA and the Web migration suite")
    with job.step("install"):
        release("deploy-staging", old, "--login", "none", *(["--solver", "on"] if guarded else []))
        verify(old)
        seed(src, port)
        if migrate:
            exercise_solver(job, port, "seed")
        if rc1:
            fixture = rc1_history(port, phase="original")
    with job.step("upgrade"):
        if guarded:
            # Configure the disposable repository first, then run the same guarded update
            # as the operator. It must restore its own backup before changing the image.
            release("backup", "--repository", job.data / "restic")
            release("update", bundle, "--previous", previous)
        else:
            release("deploy-staging", bundle, "--solver", "on")
        verify(bundle)
        if rc1:
            fixture = rc1_history(port, fixture, phase="upgrade")
        # Older candidates stored a single display for all variants.
        display = guarded and "displayDigest" in (src / "src/worker/Worker.cpp").read_text()
        lips = seed(src, port, with_variants=True, check_display=display)
    with job.step("openfoam"):
        if migrate:
            exercise_solver(job, port, "upgrade")
        exercise_solver(job, port, controls=rc1)
        verify(bundle)
        if guarded:
            saved_lip = verify_lip(port, lips)
    with job.step("backup-restore"):
        release("backup", "--repository", job.data / "restic")
        release("restore-check")
    with job.step("rollback"):
        # With the installed tool, as on the server: the bundle is gone there after an update. The
        # version before opens a copy of every project first.
        installed = root / "releases" / src.name
        # A version that does not know chosen outlines builds the lip that failed here, so it finds a part
        # more than was saved. That must not leave the operator without a way back.
        red = seed(src, port, with_variants=True, red=True)
        red_id = red[0]["id"]
        if migrate:
            run("docker", "restart", "gmk-" + job.project, timeout=55)
            for attempt in range(60):
                try:
                    verify(bundle)
                    break
                except RuntimeError:
                    if attempt == 59:
                        raise
                    time.sleep(1)
            saved_red = verify_lip(port, red)
        try:
            release("rollback", tool=installed, stderr=sp.PIPE)
        except sp.CalledProcessError as error:
            message = (error.stderr or b"").decode(errors="replace")
            print(message, flush=True)
            # Only the deliberately broken lip in this disposable lab may change part count.
            affected = re.findall(r"project (\w+): \{'parts':", message)
            if error.returncode != 1 or "rollback --accept-parts" not in message or affected != [red_id]:
                raise
            verify(bundle)
            release("rollback", "--accept-parts", tool=installed)
        else:
            require(not migrate, "M4 rollback unexpectedly accepted the lost outline without a refusal")
        verify(old)
        if rc1:
            rc1_history(port, fixture, phase="rollback", surface=from_rc2)
        if migrate:
            exercise_solver(job, port, "rollback")
        if guarded:
            verify_lip(port, lips, legacy=True, baseline=saved_lip)
        release("rollback", tool=installed)
        verify(bundle)
        if rc1:
            rc1_history(port, fixture, phase="return")
        if migrate:
            exercise_solver(job, port, "return")
        if guarded:
            verify_lip(port, lips, baseline=saved_lip)
        if migrate:
            verify_lip(port, red, baseline=saved_red)
    if guarded and "def restore(" in (src / "deploy/web/aerocad_release.py").read_text():
        with job.step("restore"):
            exercise_restore(job, port, root, release)
            verify(bundle)
    if (src / "deploy/web/https/aerocad_https.py").is_file():
        with job.step("https"):
            exercise_https(job, src, root, port)
            verify(bundle)
    # M4 refuses the copy with the deliberately broken lip, so an update from there ends before it could be cut off.
    if guarded and not migrate and "def check(" in (src / "deploy/web/aerocad_release.py").read_text():
        with job.step("interrupted-update"):
            release("rollback", "--accept-parts", tool=root / "releases" / src.name)
            verify(old)
            exercise_interruption(root, release, lambda: verify(bundle), bundle, src.name, previous)


def exercise_interruption(root, release, verify, bundle, commit, previous):
    """The connection drops while the update replaces the container; the operator repeats the command."""
    ended = release("update", bundle, "--previous", previous, until=lambda: "before" in json.loads(
        (root / "state.json").read_text()))
    require(ended != 0, "The update was finished before it could be cut off")
    require(json.loads((root / "state.json").read_text())["current"] == commit, "Cut off too early")
    try:
        release("check", commit, stderr=sp.PIPE)
    except sp.CalledProcessError as error:
        require(b"cut off" in error.stderr, "Refused for another reason")
    else:
        raise RuntimeError("An update that was cut off counts as installed")
    release("deploy-staging", bundle)
    release("check", commit)
    verify()
    state = json.loads((root / "state.json").read_text())
    require(state["previous"] == previous and "before" not in state, "The way back is lost")


def exercise_restore(job, port, root, release):
    """Backup beside a running solver, loss of a project with its history, and the way back."""
    def solve(project, part, revision, iterations):
        for _ in range(60):
            if project_request(port, project + "/simulations")["solver"]["available"]:
                break
            time.sleep(1)
        settings = {"speed": 20, "flowDirection": "+X", "mesh": "coarse", "iterations": iterations,
                    "fixedIterations": True, "label": f"{iterations} iterations"}
        return project + "/simulations/" + project_request(port, project + "/simulations", {
            "expectedRevision": revision, "part": part, "requestId": str(uuid.uuid4()), "settings": settings})["id"]

    def state(run):
        history = project_request(port, run.rsplit("/", 1)[0])["runs"]
        return next(r["state"] for r in history if r["id"] == run.rsplit("/", 1)[1])

    def until(run, states):
        for _ in range(300):
            if (now := state(run)) in states:
                return now
            time.sleep(0.3)
        raise RuntimeError(f"The run stays {now}")

    # As the operator does. Four projects with unsaved changes also leave no room for another one.
    waiting = ["/" + p["id"] for p in project_request(port, "")["projects"]]
    for _ in range(2 * len(waiting)):
        if not waiting:
            break
        path = waiting.pop(0)
        try:
            opened = project_request(port, path)
        except urllib.error.HTTPError as e:
            require(e.code == 503, f"A project does not open: {e}")
            waiting.append(path)  # its place comes free when one of the others is saved
            continue
        if opened["dirty"]:
            project_request(port, path + "/save", {"expectedRevision": opened["revision"]})
    require(not waiting, "Projects with unsaved changes stay open")
    project = "/" + project_request(port, "", {"name": "Restore fixture"})["id"]
    box = {"type": "box", "params": {"size": [480, 200, 125]}}
    made = project_request(port, project + "/commands", {
        "expectedRevision": 0, "requestId": str(uuid.uuid4()),
        "command": {"action": "add_feature", "feature": box}})["project"]
    project_request(port, project + "/save", {"expectedRevision": made["revision"]})
    part = made["parts"][0]["id"]
    kept = solve(project, part, made["revision"], 20)
    require(until(kept, ("finished", "failed")) == "finished", "The fixture did not finish")
    model, result = project_request(port, project), project_request(port, kept)["results"]["summary"]
    long = solve(project, part, made["revision"], 2000)
    until(long, ("running",))

    release("backup")
    snapshots = json.loads(sp.check_output(
        ["restic", "--repo", job.data / "restic", "--password-file", root / "config/restic.key",
         "--no-lock", "snapshots", "--json"]))
    newest = max(snapshots, key=lambda item: item["time"])["id"]
    try:
        release("restore", "--snapshot", newest, stderr=sp.PIPE)
    except sp.CalledProcessError as error:
        message = (error.stderr or b"").decode(errors="replace")
        require("is running. Restore when it has ended" in message, message)
    else:
        raise RuntimeError("A restore went on beside a running solver")
    require(state(long) == "running", "The refused restore disturbed the solver")
    project_request(port, long + "/cancel", {})
    until(long, ("cancelled", "failed"))

    later = project_request(port, "", {"name": "Made after the backup"})["id"]
    lost = [root / "data/projects" / project[1:], root / "jobs" / project[1:]]
    for path in lost:  # they belong to a mapped user
        run("rootlesskit", "test", "-d", path)
    run("rootlesskit", "rm", "-rf", *lost)

    release("restore", "--snapshot", newest)
    found = {p["id"] for p in project_request(port, "")["projects"]}
    require(project[1:] in found and later not in found, "Not the projects of the backup")
    back = project_request(port, project)
    require(back["parts"] == model["parts"] and back["timeline"] == model["timeline"], "Another model came back")
    require(project_request(port, kept)["results"]["summary"] == result, "Another result came back")
    runs = [r["id"] for r in project_request(port, project + "/simulations")["runs"]]
    require(runs == [kept.rsplit("/", 1)[1]], f"Unexpected history: {runs}")
    aside, = (root / "replaced").iterdir()
    run("rootlesskit", "test", "-f", aside / "data/catalogue.sqlite", "-a", "-d", aside / "jobs")
    again = solve(project, part, back["revision"], 20)
    require(until(again, ("finished", "failed")) == "finished", "The solver does not run after a restore")
    print(f"Restored {newest[:8]}: model, result and solver", flush=True)


def exercise_https(job, src, root, port):
    """The HTTPS container next to the installed version: install, update, refusal and removal."""
    folder, secure = job.data / "https", port + 1000
    wrap = INSTALL.replace("['PROJECT']=project", ".update(PROJECT=project+'-https',STAGING=project)")

    def tool(source, *args):
        return sp.run(
            ["rootlesskit", "--net=host", "python3", "-I", "-B", "-c", wrap, source / "aerocad_https.py", job.project,
             "--root", folder, "--staging", root, *args],
            env={**os.environ, "PATH": f"{job.work}:/usr/bin:/bin"}, text=True, capture_output=True)

    def ask(url, *more):
        return sp.run(["curl", "-sS", "-m", "10", "-o", "/dev/null", "-w", "%{http_code}", *more, url],
                      text=True, capture_output=True).stdout

    def served():
        return ask(f"https://127.0.0.1:{secure}/api/ready", "--cacert", folder / "root.crt")

    done = tool(src / "deploy/web/https", "install", "--port", str(secure))
    require(done.returncode == 0, done.stdout + done.stderr)
    status = tool(src / "deploy/web/https", "status")
    print(status.stdout, flush=True)
    require(status.returncode == 0 and json.loads(status.stdout)["ok"], "HTTPS is not healthy")
    require(served() == "200" and ask(f"https://127.0.0.1:{secure}/api/ready") == "000", "Trusted without its CA")
    ca = (folder / "root.crt").read_bytes()
    broken = job.work / "broken-https"
    shutil.copytree(src / "deploy/web/https", broken)
    (broken / "Caddyfile").write_text("{\n nonsense\n}\n")
    require(tool(broken, "install").returncode == 1 and served() == "200", "A failed update took HTTPS away")
    require(tool(broken, "install", "--new-ca").returncode == 1 and served() == "200", "The page is gone with its CA")
    (broken / "compose.yaml").write_text("nonsense: [")
    require(tool(broken, "install", "--new-ca").returncode == 1 and served() == "200", "No way back from a bad file")
    require((folder / "root.crt").read_bytes() == ca, "The CA changed without need")
    run("docker", "restart", "gmk-" + job.project, timeout=55)
    for _ in range(60):
        # Docker calls a restarted container healthy only after its next check.
        health = "{{.State.Health.Status}}"
        if served() == "200" and sp.check_output(
                ["docker", "inspect", "-f", health, "gmk-" + job.project], text=True).strip() == "healthy":
            break
        time.sleep(1)
    require(served() == "200", "HTTPS does not find the restarted application")
    require(tool(src / "deploy/web/https", "remove").returncode == 0 and served() == "000", "HTTPS is still there")
    require(ask(f"http://127.0.0.1:{port}/api/ready") == "200", "Removing HTTPS disturbed the page")


def compile_occt(recipe, jobs):
    """Rebuild the exact Ubuntu source package inside the pinned engine distribution."""
    match = re.search(r"^FROM (ubuntu:24\.04@sha256:[a-f0-9]{64}) AS engine$", recipe, re.MULTILINE)
    require(
        match and "WORKDIR /src\n" in recipe and "COPY --from=engine /app /app" in recipe,
        "Review the source build for this Dockerfile",
    )
    # Use the distro's patches, build flags and package layout. Keep source and the
    # compiler toolchain out of runtime. Docker caches the resulting binary packages.
    source = r"""
FROM BASE AS occt
ENV DEBIAN_FRONTEND=noninteractive
WORKDIR /packages
RUN sed -i 's/^Types: deb$/Types: deb deb-src/' /etc/apt/sources.list.d/ubuntu.sources \
 && apt-get update \
 && apt-get install -y --no-install-recommends build-essential dpkg-dev ccache \
 && apt-get build-dep -y --arch-only --no-install-recommends opencascade=7.6.3+dfsg1-7.1build1 \
 && apt-get source opencascade=7.6.3+dfsg1-7.1build1
RUN --mount=type=cache,target=/root/.cache/ccache,id=occt \
    cd opencascade-* && PATH=/usr/lib/ccache:$PATH DEB_BUILD_OPTIONS="nocheck nodoc noautodbgsym" \
      dpkg-buildpackage -B -us -uc --jobs=JOBS && ccache -s
"""
    overlay = r"""
RUN --mount=type=bind,from=occt,source=/packages,target=/packages \
    set -e; for deb in /packages/libocct-*_amd64.deb; do \
      pkg=$(dpkg-deb -f "$deb" Package); \
      if dpkg-query -W -f='${db:Status-Status}' "$pkg" 2>/dev/null | grep -qx installed; then \
        test "$(dpkg-query -W -f='${Version}' "$pkg")" = "$(dpkg-deb -f "$deb" Version)"; \
        dpkg-deb -x "$deb" /; echo "$pkg" >> /occt-rebuilt; \
      fi; \
    done; grep -q '^libocct-data-exchange-7' /occt-rebuilt; ldconfig
"""
    recipe = recipe.replace("WORKDIR /src\n", overlay + "WORKDIR /src\n", 1)
    recipe = recipe.replace("COPY --from=engine /app /app", overlay + "COPY --from=engine /app /app", 1)
    return source.replace("BASE", match[1]).replace("JOBS", str(jobs)) + recipe


def study(job, src):
    """Repeat the two public references without a release image or a staging project."""
    series = job.state.get("series") or "baseline"
    if series == "physics-report":
        with job.step("physics-report"):
            image = job.project + ":physics"
            job.build(src, "physics", image, """
FROM runtime AS physics
WORKDIR /tmp
COPY docs/web/physics/*.json /tmp/physics/
COPY docs/web/m5-m6-rc1.json deploy/web/lab/physics_report.py /tmp/
""")
            run(*job.container(image, "python", "-I", "physics_report.py"), timeout=90)
        return
    if series == "load-checks":
        with job.step("load-checks"):
            image = wind_image(job, src)
            native = sp.run(job.container(image, "/usr/bin/test_cfd", "[quality]"), timeout=180)
            tag = job.project + ":check"
            job.build(src, "gateway", tag, "FROM check AS gateway\nCOPY web/tests /check/web/tests\n")
            run(*job.container(tag, "python", "-m", "pytest", "-q", "-p", "no:cacheprovider",
                               "tests/test_simulations.py", "-k",
                               "invalid_final_physics or iteration_indicator or final_loads or load_integrity "
                               "or field_time or prism_layers or y_plus or fixed_budget or force_stop"))
            native.check_returncode()
        return
    if series.startswith("ahmed-"):
        return ahmed_sweep(job, src, series)
    if series == "baseline":
        ahmed_study(job, src)
    naca_study(job, src, series)


def ahmed_sweep(job, src, series):
    """Run one design per cgroup. The Web operator assigns four processes."""
    if series == "ahmed-domain":
        cases = [("medium", 25, scale, "") for scale in (1, 1, 1.5, 2)]
        cases.extend(("medium", 25, 1, probe) for probe in ("long", "omega", "road", "surface", "gap"))
    elif series == "ahmed-model":
        cases = [(level, 25, 1, "omega") for level in ("medium", "surface")]
        cases += [("surface", 25, 1, "layers"), ("surface", 25, 1.5, ""), ("surface", 25, 2, "")]
    elif series in ("ahmed-stop", "ahmed-fixed"):
        probes = ("long", "settle") if series == "ahmed-stop" else ("fixed",)
        cases = [(level, angle, 1, probe) for probe in probes
                 for level in ("medium", "surface") for angle in (25, 26)]
    elif series == "ahmed-aligned":
        cases = [(level, 25, scale, "aligned" if scale > 1 else "centred")
                 for level in ("medium", "surface") for scale in (1, 1.5, 2)]
    elif series == "ahmed-floor":
        cases = [("surface", 25, 1, probe) for probe in ("profile", "floor", "passage", "combined")]
    else:
        levels = ("fine",) if series == "ahmed-fine" else ("coarse", "medium", "surface", "medium", "surface")
        cases = [(level, angle, 1, "") for level in levels for angle in (25, 26)]
    with job.step("openfoam-ahmed"):
        image = wind_image(job, src)
        for level, angle, scale, probe in cases:
            cmd = ["env", "AEROCAD_VALIDATION_MESH=" + level, f"AEROCAD_VALIDATION_DOMAIN={scale}",
                   f"AEROCAD_VALIDATION_SLANT={angle}"]
            if probe:
                cmd.append("AEROCAD_VALIDATION_PROBE=" + probe)
            print("GMK-AHMED-INPUT", level, angle, scale, probe, flush=True)
            run(*job.container(image, *cmd, "/usr/bin/test_cfd_validation", "[validation]",
                               mounts=("--cpus", "4")), timeout=2400)


def ahmed_study(job, src):
    with job.step("openfoam-ahmed"):
        image = wind_image(job, src)
        for levels, scale in (("coarse,medium,medium", "1"), ("medium", "1.5")):
            run(*job.container(image, "env", "AEROCAD_VALIDATION_MESH=" + levels,
                               "AEROCAD_VALIDATION_DOMAIN=" + scale, "/usr/bin/test_cfd_validation", "[validation]"))
        validation = (src / "tests/cfd/test_cfd_validation.cpp").read_text()
        if "AEROCAD_VALIDATION_PROBE" in validation:
            probes = [("medium", "surface")]
            if '== "gap"' in validation:
                probes.append(("medium", "gap"))
            elif "useWallFunction" in validation:
                probes.append(("coarse,medium", "wall"))
            for levels, probe in probes:
                run(*job.container(image, "env", "AEROCAD_VALIDATION_MESH=" + levels,
                                   "AEROCAD_VALIDATION_PROBE=" + probe, "/usr/bin/test_cfd_validation", "[validation]"))


def naca_study(job, src, series):
    import concurrent.futures
    import gzip
    import io
    import zipfile

    with job.step("naca-grids"):
        # Only the pinned files are used. No archive paths become host paths.
        url = "https://www.nasa.gov/wp-content/uploads/2026/02/naca0012-grids.zip"
        with urllib.request.urlopen(url, timeout=90) as response:
            data = response.read(256 * 1024**2)
        require(len(data) < 256 * 1024**2, "Unexpected NASA archive size")
        with zipfile.ZipFile(io.BytesIO(data)) as archive:
            sizes = ["113-33", "225-65", "449-129"]
            if series in ("naca-grid", "naca-chord", "naca-domain", "naca-closure", "naca-confirm"):
                sizes.append("897-257")
            for size in sizes:
                name = "n0012_" + size + ".p2dfmt"
                entry = name + (".gz" if size in ("449-129", "897-257") else "")
                matches = [f for f in archive.infolist() if f.filename.split("/")[-1] == entry]
                require(len(matches) == 1 and matches[0].file_size < 16 * 1024**2, "Unexpected grid")
                raw = archive.read(matches[0])
                if entry.endswith(".gz"):
                    with gzip.GzipFile(fileobj=io.BytesIO(raw)) as stream:
                        raw = stream.read(16 * 1024**2)
                path = job.work / name
                path.write_bytes(raw)
                path.chmod(0o644)
    with job.step("openfoam-naca"):
        compose = (src / "deploy/web/compose.yaml").read_text()
        solver = re.search(r"image: (opencfd/openfoam-default:\d+@sha256:[a-f0-9]{64})", compose)[1]
        tag = job.project + ":naca"
        job.build(src, "naca", tag, f"""
FROM {solver} AS naca
USER root
RUN apt-get -o Dir::Etc::sourcelist=sources.list.d/ubuntu.sources -o Dir::Etc::sourceparts=- update \\
 && apt-get install -y --no-install-recommends python3
USER 10001:10001
WORKDIR /tmp
ENV HOME=/tmp
COPY deploy/web/lab/naca.py /tmp/naca.py
ENTRYPOINT ["/bin/bash","-c"]
""")
        cases = [("113-33", 4.04, ""), ("225-65", 4.04, ""), ("225-65", 10.12, ""), ("449-129", 4.04, "")]
        if "--fixed-steps" in (src / "deploy/web/lab/naca.py").read_text():
            # Same inputs, disable only residual termination to expose drift. Repeat
            # with a low-Re wall condition at the same cap as a separate sensitivity.
            cases[3:3] = [("225-65", 10.12, "--fixed-steps --steps 3200" + wall)
                          for wall in ("", " --low-re")]
        if "--reynolds" in (src / "deploy/web/lab/naca.py").read_text():
            # Match the measured Reynolds number in TM 4074 Table IX separately
            # from TMR's nominal value. Hold the iteration count across grids.
            fixed = "--fixed-steps --steps 3200"
            cases.extend([("225-65", 10.12, fixed + " --reynolds 5950000"),
                          ("113-33", 10.12, fixed), ("449-129", 10.12, fixed)])
        if series == "naca-axis":
            fixed = "--fixed-steps --steps 3200"
            cases = [("225-65", 10.12, fixed + " --trim " + str(trim)) for trim in (4, 8, 0)]
            cases += [("449-129", 10.12, fixed + " --stride-j 2")]
        if series == "naca-wake":
            fixed = "--fixed-steps --steps 3200 --wake"
            cases = [("225-65", 10.12, fixed), ("449-129", 10.12, fixed + " --stride-j 2"),
                     ("449-129", 10.12, fixed + " --stride-j 2 --low-re")]
        if series == "naca-grid":
            cases = [(size, 10.12, f"--wake --mesh-only --stride-j {stride}") for size, stride in
                     (("225-65", 1), ("449-129", 2), ("449-129", 1), ("897-257", 4), ("897-257", 2))]
        if series == "naca-fine":
            cases = [("449-129", 10.12, "--fixed-steps --steps 3200 --wake")]
        if series == "naca-model":
            fixed = "--fixed-steps --steps 3200 --wake --low-re"
            cases = [("225-65", 10.12, fixed + " --model " + model) for model in ("sst", "sa", "sustained")]
        if series == "naca-chord":
            fixed = "--fixed-steps --steps 3200 --wake"
            cases = [("897-257", 10.12, fixed + f" --stride-j {stride}") for stride in (4, 2)]
            cases += [("225-65", 4.04, fixed), ("897-257", 4.04, fixed + " --stride-j 4")]
            cases += [("225-65", 10.12, fixed), ("449-129", 10.12, fixed + " --stride-j 2")]
        if series == "naca-fields":
            cases = [("225-65", 10.12, "--fixed-steps --steps 100 --wake")]
        if series == "naca-domain":
            # Use the same normal rows as the original 225x65 trim controls.
            # The last two fifths on the untrimmed 897x65 grid still disagreed
            # at 3,200. Use the same increased budget for every control.
            fixed = "--fixed-steps --steps 4800 --wake --stride-j 4"
            cases = [("897-257", 10.12, fixed + option)
                     for option in ("", " --trim 16", " --trim 32", " --reynolds 5950000")]

        if series == "naca-closure":
            # Compare the same cold-start SST cases at twice the budget before
            # assigning the 3,200-step shift to grid spacing or closure.
            long = "--fixed-steps --steps 6400 --wake"
            cases = [("897-257", 10.12, long + " --stride-j 2")]
            fixed = "--fixed-steps --steps 3200 --wake --low-re"
            cases += [("897-257", 10.12, fixed + " --stride-j 2 --model sa"),
                      ("449-129", 10.12, long), ("897-257", 10.12, long + " --stride-j 4")]
            cases += [("897-257", angle, fixed + " --stride-j 4 --model sa") for angle in (4.04, 10.12)]
            cases += [("897-257", 10.12, fixed + " --stride-j 4")]
            cases += [("225-65", angle, fixed + " --model sa") for angle in (4.04, 10.12)]
        if series == "naca-budget":
            fixed = "--fixed-steps --steps 6400"
            cases = [(grid, 10.12, fixed) for grid in ("449-129", "225-65", "113-33")]
            cases += [("449-129", 10.12, fixed + " --wake --stride-j 2"),
                      ("225-65", 10.12, fixed + " --wake")]
        if series == "naca-confirm":
            fixed = "--fixed-steps --steps 9600 --wake --stride-j 2"
            cases = [("897-257", 10.12, fixed + option) for option in
                     ("", " --reynolds 5950000", " --trim 16", " --low-re --model sa")]
        four_cases = series in ("naca-domain", "naca-confirm")
        concurrent_runs = four_cases or series in ("naca-chord", "naca-closure", "naca-budget")
        memory = "2g" if four_cases else "3g"

        def execute(case):
            size, angle, options = case
            timeout = 2800 if size == "897-257" else 1300
            if "--steps 6400" in options or "--steps 9600" in options:
                timeout = 6800 if "--steps 9600" in options else 5000
            path = job.work / ("n0012_" + size + ".p2dfmt")
            proc = sp.run(["docker", "run", "--rm", "--label", "aerolab=" + job.key, "--network", "none",
                           "--cpus", "1" if concurrent_runs else "2", "--memory", memory, "--pids-limit", "384",
                           "-v", f"{path}:/tmp/{path.name}:ro", tag,
                           "source /usr/lib/openfoam/openfoam2506/etc/bashrc > /dev/null && "
                           f"python3 naca.py {path.name} --angle {angle} {options}"],
                          timeout=timeout,
                          stdout=sp.PIPE, stderr=sp.STDOUT, text=True)
            return proc

        # All C-grid solves are serial. Keep one queue slot. For the larger
        # family cap aggregate resources at four CPUs and nine GiB. Serialize
        # complete log records, even if a neighbouring case fails.
        workers = min(4 if four_cases else 3, job.state["jobs"]) if concurrent_runs else 1
        with concurrent.futures.ThreadPoolExecutor(max_workers=workers) as pool:
            requests = {pool.submit(execute, case): case for case in cases}
            failures = []
            for future in concurrent.futures.as_completed(requests):
                result = future.result()
                print("GMK-NACA-INPUT", *requests[future], flush=True)
                print(result.stdout, flush=True)
                if result.returncode:
                    failures.append(requests[future])
            require(not failures, f"Failed NACA runs: {failures}")

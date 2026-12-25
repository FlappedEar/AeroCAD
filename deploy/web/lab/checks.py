# SPDX-License-Identifier: GPL-3.0-or-later
"""Extra Docker build targets and isolated acceptance tests for Web commits."""

import json
import os
import re
import subprocess as sp
import time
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
ENV HOME=/tmp
USER 10001:10001
CMD ["node", "node_modules/@playwright/test/cli.js", "test", "--workers=2"]
"""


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
            run(*job.container(image))
        with job.step("openfoam-ahmed"):
            run(*job.container(image, "/usr/bin/test_cfd_validation", "[validation]"))
    with job.step("chromium"):
        image = job.project + ":browser"
        job.build(src, "browser", image, BROWSER)
        sp.run(job.container(image), check=True)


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


def exercise_solver(job, port):
    # The browser only sees a marker directory and the private Compose network.
    # A test can request a restart of this job's app, never issue Docker commands.
    bridge = job.out / "browser"
    bridge.mkdir()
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
        "AEROCAD_RESTART=touch /bridge/restart; timeout 60 sh -c 'while test -e /bridge/restart; do sleep .1; done'",
        job.project + ":browser",
        "sh",
        "-ec",
        (
            f"socat TCP-LISTEN:{port},bind=127.0.0.1,reuseaddr,fork TCP:app:8796 & "
            "exec node node_modules/@playwright/test/cli.js test simulation --grep 'a real run' --output=/bridge/results"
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
                child.returncode == 0 and count >= 2 and list(bridge.rglob("result.png")),
                "OpenFOAM browser test did not complete with a restart and results",
            )
        finally:
            if child.poll() is None:
                child.kill()


def seed(src, port, with_variants=False, red=False):
    """Saves a project with a scan. `with_variants`: also a lip made on it, with another thickness in a
    second variant, which the version before must still open after a rollback. `red`: the lip has lost its
    outline and is saved as a step that fails."""
    origin = f"http://127.0.0.1:{port}"

    def post(path, data):
        binary = isinstance(data, bytes)
        request = urllib.request.Request(
            origin + "/api/v1/projects" + path,
            data=data if binary else json.dumps(data).encode(),
            headers={
                "Origin": origin,
                "Content-Type": "application/octet-stream" if binary else "application/json",
            },
        )
        with urllib.request.urlopen(request, timeout=30) as reply:
            return json.load(reply)

    project = "/" + post("", {"name": "Upgrade fixture"})["id"]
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
        command(action="edit_feature", id=made, feature=feature("lip * 2"))
        command(action="toggle_variant")
        if red:
            away = feature(2)
            away["params"]["points"] = [[500, 500]]
            command(lost=True, action="edit_feature", id=made, feature=away)
    post(project + "/save", {"expectedRevision": revision})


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

    def release(*args, tool=bundle):
        run(
            "rootlesskit",
            "--net=host",
            "python3",
            "-I",
            "-B",
            "-c",
            INSTALL,
            tool / "aerocad_release.py",
            job.project,
            "--root",
            root,
            "--port",
            str(port),
            *args,
            env={**os.environ, "PATH": f"{job.work}:/usr/bin:/bin"},
        )

    def verify(expected):
        manifest = json.loads((expected / "manifest.json").read_text())
        info = json.loads(sp.check_output(["docker", "inspect", "gmk-" + job.project]))[0]
        require(
            info["Image"] == manifest["imageId"]
            and info["Config"]["Labels"]["com.docker.compose.project"] == job.project
            and info["State"]["Health"]["Status"] == "healthy",
            "Unexpected running release",
        )

    with job.step("install"):
        release("deploy-staging", old, "--login", "none")
        verify(old)
        seed(src, port)
    with job.step("upgrade"):
        release("deploy-staging", bundle, "--solver", "on")
        verify(bundle)
        seed(src, port, with_variants=True)
    with job.step("openfoam"):
        exercise_solver(job, port)
        verify(bundle)
    with job.step("backup-restore"):
        release("backup", "--repository", job.data / "restic")
        release("restore-check")
    with job.step("rollback"):
        # With the installed tool, as on the server: the bundle is gone there after an update. The
        # version before opens a copy of every project first.
        installed = root / "releases" / src.name
        # A version that does not know chosen outlines builds the lip that failed here, so it finds a part
        # more than was saved. That must not leave the operator without a way back.
        seed(src, port, with_variants=True, red=True)
        try:
            release("rollback", tool=installed)
        except sp.CalledProcessError:
            verify(bundle)
            release("rollback", "--accept-parts", tool=installed)
        verify(old)
        release("rollback", tool=installed)
        verify(bundle)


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

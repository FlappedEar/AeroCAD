#!/usr/bin/env python3
# SPDX-License-Identifier: GPL-3.0-or-later
"""Installs, updates, backs up and rolls back the staging container of AeroCAD Web.

Runs as root on the server, with only the standard library. It touches its own Compose project, its
own folder and its own backup repository, and nothing else. See docs/web/deployment.md.
"""

import argparse
import contextlib
import errno
import fcntl
import getpass
import ipaddress
import json
import os
import re
import secrets
import shutil
import socket
import sqlite3
import stat
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request
from hashlib import file_digest
from pathlib import Path

PROJECT = "aerocad-staging"
IMAGE = "aerocad-web"
UID = 10001
MARKER = ".aerocad-data"
GB = 10**9
KEEP_RELEASES = 3
KEEP_SNAPSHOTS = 3
RESERVE = 6 * 1024**3  # stays free when a backup is restored; the solver takes no run below 5 GiB
# A simulation in one of these states is never written again.
ENDED = ("finished", "failed", "cancelled", "interrupted")
# The parts of a mesh that each process worked on. OpenFOAM has put them together again in the run itself.
DECOMPOSED = re.compile(r"processor[0-9]+")
# What aerocad_server.verify says when a project opens with other parts than were saved.
PARTS_DIFFER = re.compile(
    r"""project \w+: \{'parts': (\d+), 'triangles': \d+\}, expected \{"parts": (?!\1,)\d"""
)


class Problem(Exception):
    """Something the operator has to know. Printed without a stack trace."""


def need(condition, message):
    if not condition:
        raise Problem(message)


def say(message):
    print(f"[{time.strftime('%H:%M:%S')}] {message}", flush=True)


def run(*command, timeout=300, codes=(0,), **kwargs) -> str:
    """The output. With another exit code than these, or with an error that says nothing, a Problem."""
    done = subprocess.run(
        [str(c) for c in command], check=False, capture_output=True, text=True, timeout=timeout, **kwargs
    )
    if done.returncode not in codes or (done.returncode and not done.stdout.strip()):
        raise Problem(f"{command[0]} {command[1]} failed: {(done.stderr + done.stdout).strip()[-1500:]}")
    return done.stdout


def write(path: Path, text: str, mode=0o600):
    """All or nothing, so an interrupted write never leaves half a file."""
    draft = path.with_name(f".{path.name}.{secrets.token_hex(4)}")
    fd = os.open(draft, os.O_WRONLY | os.O_CREAT | os.O_EXCL, mode)
    with os.fdopen(fd, "w") as f:
        f.write(text)
        f.flush()
        os.fsync(f.fileno())
    draft.replace(path)


def digest(path: Path) -> str:
    with path.open("rb") as f:
        return file_digest(f, "sha256").hexdigest()


class Release:
    """What `bundle` made from one commit: the image, the Compose file and what they contain."""

    def __init__(self, folder: Path):
        self.folder = folder
        self.manifest = json.loads((folder / "manifest.json").read_text())
        self.commit = self.manifest["commit"]
        need(re.fullmatch(r"[0-9a-f]{40}", self.commit), "The manifest names no commit")
        self.image = f"{IMAGE}:{self.commit}"


class Staging:
    def __init__(self, root: Path):
        need(root.is_absolute() and root.resolve() == root, f"{root} must be an absolute path without links")
        self.root = root
        self.data, self.config, self.jobs = root / "data", root / "config", root / "jobs"
        self.container = f"gmk-{PROJECT}"
        self.state_file = root / "state.json"
        self.known = self.state  # what this run decides by; `lock` makes sure that it still holds
        self.recall()

    # --- state ---------------------------------------------------------------------------

    @property
    def state(self) -> dict:
        if not self.state_file.is_file():
            return {"current": None, "previous": None, "history": []}
        return json.loads(self.state_file.read_text())

    def recall(self):
        """The choices of the last successful installation."""
        self.address = self.state.get("address", "127.0.0.1")
        self.login = self.state.get("login", True)
        self.port = self.state.get("port", 8796)
        self.solver = self.state.get("solver", False)

    def record(self, action: str, commit: str, **changes):
        state = self.state | changes
        state["history"] = [
            *state["history"],
            {"time": time.strftime("%FT%T%z"), "action": action, "commit": commit},
        ]
        self.write_state(state)

    def write_state(self, state: dict):
        write(self.state_file, json.dumps(state, indent=1), 0o644)
        self.known = self.state

    def release(self, commit: str) -> Release:
        return Release(self.root / "releases" / commit)

    @contextlib.contextmanager
    def lock(self, restoring=False):
        with (self.root / ".lock").open("w") as f:
            try:
                fcntl.flock(f, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                raise Problem("Another run of this tool is active") from None
            # Versions, address, port and login were read before anybody was kept out.
            need(self.state == self.known, "Another run changed the installation meanwhile. Start this again")
            need(restoring or "restoring" not in self.state, "A restore was cut off. Run it again first")
            yield

    def inspect(self, name="") -> dict | None:
        """Our container, or None. A foreign one under the same name stops everything."""
        name = self.container + name
        done = subprocess.run(
            ["docker", "container", "inspect", name], check=False, capture_output=True, text=True
        )
        if done.returncode:
            return None
        info = json.loads(done.stdout)[0]
        owner = info["Config"]["Labels"].get("com.docker.compose.project")
        need(owner == PROJECT, f"The container {name} belongs to something else")
        return info

    # --- checks --------------------------------------------------------------------------

    def listen_on(self, address: str):
        """One address of the private network. Never every interface, never a public address."""
        try:
            ip = ipaddress.IPv4Address(address)
        except ValueError:
            raise Problem(f"{address} is not an IPv4 address") from None
        need(ip.is_private and not ip.is_unspecified, f"{address} is not an address of a private network")
        self.address = address

    def preflight(self, release: Release):
        need(os.uname().machine == "x86_64" or os.environ.get("AEROCAD_REHEARSAL"), "The image is for x86_64")
        for tool in ("docker",):
            need(shutil.which(tool), f"{tool} is not installed")
        run("docker", "compose", "version")
        need(self.root.parent.is_dir(), f"{self.root.parent} does not exist")
        if self.root.exists():
            need(self.state_file.is_file(), f"{self.root} exists but was not made by this tool")
        if self.state["current"]:
            need((self.data / MARKER).is_file(), f"{self.data} has no {MARKER}: is the disk mounted?")

        ours = self.inspect()
        with socket.socket() as probe:
            probe.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
            try:
                probe.bind((self.address, self.port))
            except OSError as e:
                need(e.errno != errno.EADDRNOTAVAIL, f"This machine does not have the address {self.address}")
                need(ours, f"Port {self.port} is used by something else")

        info = json.loads(run("docker", "info", "--format", "{{json .}}"))
        # With the containerd image store, layers are not in Docker's own folder.
        containerd = "containerd.snapshotter" in json.dumps(info.get("DriverStatus") or "")
        images = Path("/var/lib/containerd") if containerd else Path(info["DockerRootDir"])
        wanted = 2 * release.manifest["imageBytes"] + 5 * GB
        self._space(images, wanted, "image storage")
        self._space(self.root.parent, 5 * GB, "projects")
        memory = dict(line.split(":") for line in Path("/proc/meminfo").read_text().splitlines())
        available = int(memory["MemAvailable"].split()[0]) * 1024
        say(f"Memory available: {available / GB:.1f} GB")
        need(available > 4 * GB, "Less than 4 GB of memory is available")
        for name, sha in release.manifest["files"].items():
            path = release.folder / name
            need(
                path.is_file() and digest(path) == sha,
                f"{name} is damaged or incomplete. Copy the bundle again",
            )
        say("Bundle complete, checksums match")

    @staticmethod
    def _space(path: Path, wanted: int, what: str):
        free = shutil.disk_usage(path).free
        say(f"Free for {what} ({path}): {free / GB:.1f} GB, needed {wanted / GB:.1f} GB")
        need(free > wanted, f"Not enough space in {path}")

    # --- running -------------------------------------------------------------------------

    def compose(self, release: Release, *command, timeout=300) -> str:
        env = {
            "PATH": os.environ["PATH"],
            "HOME": os.environ.get("HOME", "/root"),
            "AEROCAD_IMAGE": release.image,
            "AEROCAD_CONTAINER": self.container,
            "AEROCAD_ADDRESS": self.address,
            "AEROCAD_LOGIN": "1" if self.login else "0",
            "AEROCAD_PORT": str(self.port),
            "AEROCAD_ROOT": str(self.root),
            "AEROCAD_SOLVER": str(self.solver_folder(release)),
        }
        file = release.folder / "compose.yaml"
        return run("docker", "compose", "-p", PROJECT, "-f", file, *command, env=env, timeout=timeout)

    def start(self, release: Release):
        self.compose(release, "up", "-d", "--wait", "--wait-timeout", "120")
        info = self.inspect()
        need(info and info["State"]["Health"]["Status"] == "healthy", "The container is not healthy")
        need(
            info["Config"]["Labels"].get("org.opencontainers.image.revision") == release.commit,
            "The running container was made from another commit",
        )
        need(info["Image"] == self.check_image(release), "The running container uses another image")
        need(self.answers(), "The page does not answer")

    def url(self) -> str:
        """Where the running container listens; an older release may know only loopback."""
        info = self.inspect()
        bindings = info["HostConfig"]["PortBindings"] if info else {}
        address = bindings["8796/tcp"][0]["HostIp"] if bindings else self.address
        return f"http://{address}:{self.port}"

    def answers(self) -> bool:
        with contextlib.suppress(OSError, urllib.error.URLError):
            for path in ("/api/ready", "/"):
                with urllib.request.urlopen(self.url() + path, timeout=20) as answer:
                    if answer.status != 200:
                        return False
            return True
        return False

    def check_image(self, release: Release) -> str:
        """The image ID, after comparing the contents with the manifest. The ID itself depends on
        how Docker stores images, so it differs between machines."""
        image = json.loads(run("docker", "image", "inspect", release.image))[0]
        need(image["RootFS"]["Layers"] == release.manifest["layers"], "The image differs from the manifest")
        need(image["Architecture"] == "amd64", "The image is not for amd64")
        return image["Id"]

    def once(self, release: Release, *command, options=(), timeout=600, **kwargs) -> str:
        """A short-lived container without network and without access to the live data."""
        limits = [
            "--network",
            "none",
            "--read-only",
            "--cap-drop",
            "ALL",
            "--security-opt",
            "no-new-privileges",
            "--memory",
            "8g",
            "--pids-limit",
            "512",
            "--tmpfs",
            "/tmp:size=1g,mode=1777",
        ]
        return run(
            "docker", "run", "--rm", *limits, *options, release.image, *command, timeout=timeout, **kwargs
        )

    # --- commands ------------------------------------------------------------------------

    def check(self, commit: str):
        """The recorded version really runs. The state alone is written before the new container starts."""
        need("before" not in self.state, "The last update was cut off before it was finished")
        status = self.status()
        need(
            status["commit"] == status["imageCommit"] == commit
            and status["answers"]
            and status["health"] == "healthy",
            "Check status: the installed application differs from the verified update",
        )
        need(
            not self.solver or status["solver"] == "healthy",
            "The application was updated but the solver is not healthy. Check status and the solver log",
        )

    def need_idle(self, commit: str):
        need(
            self.state["current"] == commit and "before" not in self.state,
            f"Expected a completed installation of {commit}. Check status before continuing",
        )
        try:
            with urllib.request.urlopen(self.url() + "/api/ready", timeout=20) as response:
                ready = json.load(response)
        except (OSError, ValueError) as e:
            raise Problem(f"Cannot confirm readiness of the running server: {e}") from e
        need(
            ready.get("status") == "ready" and ready.get("build", {}).get("commit") == commit,
            f"The running server must be ready on {commit}",
        )
        need(ready["unsavedProjects"] == 0, "Save all projects and close all tabs before updating")
        queue = self.root / "jobs" / "queue"
        need(
            not self.solver_run() and not (queue.exists() and any(queue.iterdir())),
            "Wait for the solver and queue to be idle",
        )

    def update(self, bundle: Path, previous: str):
        """Operator update of a running installation. Keep one state token across all three locks."""
        release = Release(bundle)
        need(
            re.fullmatch(r"[a-f0-9]{40}", previous) and previous != release.commit,
            "Supply the distinct previous commit from the rehearsal",
        )
        self.need_idle(previous)
        self.preflight(release)
        snapshot = self.backup()
        self.restore_check(snapshot)
        self.deploy(bundle, [], previous=previous)
        need(self.state["previous"] == previous, "Check status: the way back is not the version before this update")
        self.check(release.commit)
        say(f"Verified {release.commit}, previous {previous}, backup {snapshot}")

    def deploy(self, bundle: Path, watch: list[str], previous: str | None = None):
        release = Release(bundle)
        old = self.known["current"]
        if old == release.commit:
            # Otherwise its image would replace the one to go back to.
            need(
                self.release(old).manifest["layers"] == release.manifest["layers"],
                f"{old[:7]} is installed from another build of the same commit. Make a new commit",
            )
        self.preflight(release)
        before = {url: http_status(url) for url in watch}
        neighbours = self.neighbours()
        self.create_folders()
        with self.lock():
            if previous is not None:
                self.need_idle(previous)
            say("Loading the image")
            run("docker", "load", "-i", release.folder / "image.tar.gz", timeout=900)
            say(f"Image {self.check_image(release)}")
            result = json.loads(
                self.once(release, "python", "-m", "aerocad_server.selftest", "/app/fixture/dome_scan.stl")
            )
            need(result.get("ok"), "The self-test failed")
            say("Self-test passed: import, rename, save, reopen")
            self.ensure_password(release)

            target = self.root / "releases" / release.commit
            if release.folder != target:
                target.mkdir(parents=True, exist_ok=True)
                # With this tool: `remote ship` deletes the bundle, and a way back must not need Git.
                for name in ("compose.yaml", "manifest.json", "solver.sh", "aerocad_release.py"):
                    write(target / name, (release.folder / name).read_text(), 0o644)
            release = Release(target)
            # What to return to. After an update that was cut off, that is the version before it.
            state = self.state
            before_update = state.get("before") or {k: v for k, v in state.items() if k != "history"}
            stable = before_update["current"]
            rollback_target = before_update["previous"] if stable == release.commit else stable
            choices = {
                "address": self.address,
                "login": self.login,
                "port": self.port,
                "solver": self.solver,
            }
            if old:
                self.need_readable_by(release)
                copy = self.snapshot()
                self.need_opened_by(release, copy)
                if previous is not None:
                    self.need_idle(previous)
                if old != release.commit:
                    choices["snapshot"] = copy.name  # kept until the next update
                # Before the start: cut off after it, `rollback` must return to this version.
                self.record(
                    "deploy",
                    release.commit,
                    current=release.commit,
                    previous=rollback_target,
                    before=before_update,
                    **choices,
                )
            say(f"Starting on {self.address}, {'with' if self.login else 'without'} a login")
            try:
                self.start(release)
            except (Problem, subprocess.TimeoutExpired) as e:
                self.show_log()
                if old:
                    say("That did not start. Going back")
                    if old != stable:  # the version that was cut off may have changed the data since
                        self.need_readable_by(self.release(stable))
                    was = before_update | {"history": state["history"]}
                    self.write_state({k: was[k] for k in state if k in was})  # the same file as before
                    self.recall()
                    self.go_back(self.release(stable), e)
                self.compose(release, "down")
                raise Problem(f"{e}. Nothing is running, the data is kept in {self.data}") from e
            if old:
                self.write_state({k: v for k, v in self.state.items() if k != "before"})
            else:
                self.record("deploy", release.commit, current=release.commit, previous=rollback_target, **choices)
            self.drop_old_releases()
            say(f"Running: commit {release.commit}, open {self.url()}")
            self.update_solver(release)
        self.report_neighbours(before, neighbours)

    def rollback(self, accept_parts: bool = False):
        with self.lock():
            state = self.state
            need(state["previous"], "There is no previous version")
            current, previous = self.release(state["current"]), self.release(state["previous"])
            self.check_image(previous)
            self.need_readable_by(previous)
            self.need_opened_by(previous, self.snapshot(), accept_parts)
            say(f"Going back from {current.commit[:7]} to {previous.commit[:7]}")
            try:
                self.start(previous)
            except (Problem, subprocess.TimeoutExpired) as e:
                self.show_log()
                self.go_back(current, e)
            self.write_state({k: v for k, v in state.items() if k != "before"})
            self.record("rollback", previous.commit, current=previous.commit, previous=current.commit)
        say(f"Running: commit {previous.commit}, open {self.url()}")

    # --- solver --------------------------------------------------------------------------

    def solver_folder(self, release: Release) -> Path:
        """Named after the content, so a new version of the app alone leaves the solver running."""
        script = release.folder / "solver.sh"
        return self.root / "solver" / (digest(script)[:16] if script.is_file() else "none")

    def solver_run(self) -> str:
        """The simulation going on now, or nothing."""
        with contextlib.suppress(OSError, ValueError):
            return json.loads((self.root / "jobs" / "solver.json").read_text())["run"]
        return ""

    @contextlib.contextmanager
    def no_new_run(self):
        """Keeps the solver from taking a run. Yields nothing only while this holds the lock and the solver has
        no run; otherwise what keeps it busy, and then it must be left alone. The same lock is held by
        solver.sh from before it takes a run until its result is written."""
        path = self.root / "jobs" / "claim.lock"
        with os.fdopen(os.open(path, os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW, 0o644)) as f:
            os.chown(path, UID, UID)
            for _ in range(50):
                try:
                    fcntl.flock(f, fcntl.LOCK_EX | fcntl.LOCK_NB)
                    break
                except BlockingIOError:
                    # Once: this run can end at any moment, and without the lock the next one is taken.
                    if busy := self.solver_run():
                        yield busy
                        return
                    time.sleep(0.1)  # it is just looking, or about to name the run
            else:
                yield "that was just taken"
                return
            # A solver that has ended can have left a name behind. One from before this lock (0aa162b)
            # works without holding it.
            info = self.inspect("-solver")
            yield self.solver_run() if info and info["State"]["Status"] == "running" else ""

    def update_solver(self, release: Release):
        """A run keeps the solver it started with: nothing here interrupts one."""
        info = self.inspect("-solver")
        up = info and info["State"]["Status"] == "running"
        if not self.solver:
            if info:
                with self.no_new_run() as busy:
                    need(
                        not busy,
                        f"The simulation {busy} is running. Turn the solver off when it has ended",
                    )
                    self.compose(release, "--profile", "solver", "rm", "--stop", "--force", "solver")
                say("Solver removed. The simulations are kept")
            return
        folder = self.solver_folder(release)
        folder.mkdir(parents=True, exist_ok=True)
        write(folder / "solver.sh", (release.folder / "solver.sh").read_text(), 0o755)
        wanted = self.compose(release, "--profile", "solver", "config", "--hash", "solver").split()[-1]
        if up and info["Config"]["Labels"].get("com.docker.compose.config-hash") == wanted:
            say("Solver unchanged")
            return
        try:
            say("Getting OpenFOAM. The first time, about 0.5 GB are downloaded")
            self.compose(release, "--profile", "solver", "pull", "--quiet", "solver", timeout=3600)
            # Only now, because a run can start while the image is downloaded.
            with self.no_new_run() as busy:
                if busy:
                    say(
                        f"The simulation {busy} is running and keeps its solver. Run this again when it has ended"
                    )
                    return
                self.compose(
                    release, "--profile", "solver", "up", "-d", "--no-deps", "--wait", "solver", timeout=300
                )
        except (Problem, subprocess.TimeoutExpired) as e:
            self.show_log("-solver")
            raise Problem(f"AeroCAD runs, but its solver did not start: {e}") from e
        say("Solver is waiting for simulations")

    def go_back(self, release: Release, cause: Exception):
        """Starts what ran before, with the settings it had, and reports why."""
        try:
            self.start(release)
        except (Problem, subprocess.TimeoutExpired) as e:
            self.show_log()
            raise Problem(f"{cause}. Going back to {release.commit[:7]} failed too: {e}") from cause
        raise Problem(f"{cause}. {release.commit[:7]} runs again at {self.url()}") from cause

    def need_readable_by(self, release: Release):
        """An older program must not open newer data. Such a way back goes through a backup."""
        with contextlib.closing(self.catalogue()) as db:
            data = db.execute("PRAGMA user_version").fetchone()[0]
        running = self.release(self.state["current"]).manifest
        need(
            release.manifest["catalogueFormat"] >= data
            and release.manifest["projectFormat"] >= running["projectFormat"],
            f"{release.commit[:7]} cannot read the present data (catalogue format {data}). Restore a backup "
            "from before the update into a new folder and start the old version there (docs/web/deployment.md)",
        )

    def need_opened_by(self, release: Release, folder: Path, accept_parts: bool | None = None):
        """Opens every saved project of a copy in the engine of that release. An older engine may build a
        step that failed in the newer one, and then finds another number of parts than was saved. Only
        that can be accepted, and only by a rollback; damage and projects that do not open cannot."""
        mount = f"type=bind,source={folder},target=/copy,readonly"
        result = json.loads(
            self.once(
                release,
                "python",
                "-m",
                "aerocad_server.verify",
                "/copy",
                options=["--mount", mount],
                timeout=3600,
                codes=(0, 1),
            )
        )
        name, problems = release.commit[:7], result["problems"]
        need(result.get("ok") is (not problems), f"Inconsistent verification result from {name}")
        parts = [p for p in problems if PARTS_DIFFER.match(p)]
        found = f"{name} cannot open this copy as it was saved: {'; '.join(problems)}"
        need(len(parts) == len(problems), found)
        need(
            accept_parts or not parts,
            f"{found}. Every project opens, but with other parts than were saved. Look at these projects"
            + (
                ". `rollback --accept-parts` goes back all the same, and the saved files stay as they are"
                if accept_parts is False
                else ", and save them again when a step that failed there now works"
            ),
        )
        for project in parts:
            say(f"Accepted: {name} opens {project}")
        for step in result.get("failing", []):
            say(f"Warning from {name}: {step}")
        say(
            f"{release.commit[:7]} opened the copy: {result['opened']} saved projects of {result['projects']}, "
            f"{result['files']} files with matching checksums"
            + (f", {result['runs']} simulations" if "runs" in result else "")
        )

    def status(self) -> dict:
        info, solver = self.inspect(), self.inspect("-solver")
        state = self.state
        image = info and json.loads(run("docker", "image", "inspect", info["Image"]))[0]
        return {
            "commit": state["current"],
            "previous": state["previous"],
            "container": info and info["Name"].lstrip("/"),
            "state": info and info["State"]["Status"],
            "health": info and info["State"].get("Health", {}).get("Status"),
            "restarts": info and info["RestartCount"],
            "image": info and info["Image"],
            "imageCommit": image and image["Config"]["Labels"].get("org.opencontainers.image.revision"),
            "address": self.url(),
            "login": self.login,
            "answers": self.answers(),
            "solver": solver and solver["State"].get("Health", {}).get("Status"),
            "simulation": self.solver_run() if solver else None,
            "snapshots": sorted(p.name for p in (self.root / "snapshots").glob("2*")),
            "lastActions": state["history"][-5:],
        }

    # --- installation details ------------------------------------------------------------

    def create_folders(self):
        first = not self.root.exists()
        for path, mode in [
            (self.root, 0o755),
            (self.config, 0o750),
            (self.root / "releases", 0o755),
            (self.root / "snapshots", 0o700),
            (self.root / "checks", 0o700),
            (self.root / "solver", 0o755),
        ]:
            path.mkdir(mode=mode, exist_ok=True)
        os.chown(self.config, 0, UID)
        jobs = self.root / "jobs"
        if not jobs.exists():
            jobs.mkdir(mode=0o700)
            os.chown(jobs, UID, UID)
        if first:
            self.record("install", "")
        if not self.data.exists():
            need(not self.state["current"], f"{self.data} has disappeared")
            self.data.mkdir(mode=0o700)
            (self.data / MARKER).touch()
            for path in (self.data, self.data / MARKER):
                os.chown(path, UID, UID)

    def ensure_password(self, release: Release, change=False):
        file = self.config / "password"
        if not self.login and not change:
            # The container mounts this file in any case. No password matches the placeholder.
            if not file.exists():
                write(file, "none\n", 0o640)
                os.chown(file, 0, UID)
            return
        if file.exists() and file.read_text().startswith("scrypt$") and not change:
            return
        say("Choose the password for the AeroCAD page (at least 12 characters)")
        password = getpass.getpass("Password: ")
        need(password == getpass.getpass("Again: "), "The passwords differ")
        need(len(password) >= 12, "The password needs at least 12 characters")
        hashed = self.once(
            release, "python", "-m", "aerocad_server.auth", "-", options=["-i"], input=password + "\n"
        )
        write(file, hashed, 0o640)
        os.chown(file, 0, UID)

    def set_password(self):
        need(self.login, "This installation has no login. Turn it on with deploy-staging --login password")
        with self.lock():
            release = self.release(self.state["current"])
            self.ensure_password(release, change=True)
            self.compose(release, "up", "-d", "--force-recreate", "--wait", "--wait-timeout", "120")
        say("Password changed. Every browser has to log in again")

    def drop_old_releases(self):
        """Removes only images this tool installed, by name. Never a general clean-up."""
        state = self.state
        order = [h["commit"] for h in state["history"] if h["commit"]]
        recent = list(dict.fromkeys(reversed(order)))
        keep = {state["current"], state["previous"], *recent[:KEEP_RELEASES]}
        for folder in (self.root / "releases").iterdir():
            if re.fullmatch(r"[0-9a-f]{40}", folder.name) and folder.name not in keep:
                subprocess.run(
                    ["docker", "image", "rm", f"{IMAGE}:{folder.name}"], check=False, capture_output=True
                )
                shutil.rmtree(folder)

    def show_log(self, name=""):
        done = subprocess.run(
            ["docker", "logs", "--tail", "30", self.container + name],
            check=False,
            capture_output=True,
            text=True,
        )
        print(done.stdout + done.stderr, file=sys.stderr)

    @staticmethod
    def neighbours() -> dict:
        """Every other container that is meant to run all the time."""
        ids = run("docker", "ps", "-q", "--no-trunc").split()
        found = {}
        for info in json.loads(run("docker", "inspect", *ids)) if ids else []:
            permanent = info["HostConfig"]["RestartPolicy"]["Name"] in ("always", "unless-stopped")
            if permanent and info["Config"]["Labels"].get("com.docker.compose.project") != PROJECT:
                found[info["Name"].lstrip("/")] = (info["Id"], info["State"]["StartedAt"])
        return found

    def report_neighbours(self, before: dict, containers: dict):
        now = self.neighbours()
        changed = [n for n, v in containers.items() if now.get(n) != v]
        for url, status in before.items():
            after = http_status(url)
            say(f"{url}: {status} before, {after} after")
            if after != status:
                changed.append(url)
        say(
            f"WARNING, changed meanwhile: {', '.join(changed)}"
            if changed
            else f"The {len(containers)} other permanent containers were not touched"
        )

    # --- backups -------------------------------------------------------------------------

    def catalogue(self) -> sqlite3.Connection:
        db = sqlite3.connect(f"file:{self.data / 'catalogue.sqlite'}?mode=ro", uri=True, timeout=20)
        db.row_factory = sqlite3.Row
        return db

    def snapshot(self) -> Path:
        """A consistent copy next to the data while the server runs. Saved revisions and uploads
        never change, so they are linked and take no space; the catalogue is copied by SQLite."""
        need((self.data / MARKER).is_file(), f"{self.data} has no {MARKER}: is the disk mounted?")
        while (folder := self.root / "snapshots" / time.strftime("%Y%m%d-%H%M%S")).exists():
            time.sleep(0.2)  # a command that was repeated within the same second
        for attempt in range(3):
            draft = Path(tempfile.mkdtemp(prefix=".draft-", dir=folder.parent))
            try:
                with (
                    contextlib.closing(self.catalogue()) as live,
                    contextlib.closing(sqlite3.connect(draft / "catalogue.sqlite")) as copy,
                ):
                    live.backup(copy)
                    copy.row_factory = sqlite3.Row
                    projects = copy.execute("SELECT id FROM projects").fetchall()
                    saves = copy.execute("SELECT project, file FROM revisions").fetchall()
                    uploads = copy.execute("SELECT id, name FROM assets").fetchall()
                for project in projects:  # also those without a save yet
                    (draft / "projects" / project["id"]).mkdir(parents=True)
                files = [Path("projects", r["project"], r["file"]) for r in saves]
                files += [Path("assets", r["id"], r["name"]) for r in uploads]
                for file in files:
                    (draft / file).parent.mkdir(parents=True, exist_ok=True)
                    os.link(self.data / file, draft / file)
                known = {p["id"] for p in projects}
                copies = self.link_copies(draft, known)
                runs = self.link_runs(draft, known)
                (draft / MARKER).touch()
                choices = {k: self.state.get(k) for k in ("previous", "address", "port", "login", "solver")}
                about = {"commit": self.state["current"], "settings": choices, "copies": copies} | runs
                write(draft / "release.json", json.dumps(about))
                # The files are links and have their owner; an engine that checks the copy reads the rest.
                for path in [draft, *draft.rglob("*")]:
                    os.chown(path, UID, UID)
                draft.replace(folder)
                break
            except FileNotFoundError as e:
                # The server dropped an old revision after the catalogue was copied.
                shutil.rmtree(draft)
                need(attempt < 2, f"A file of the catalogue is missing: {e.filename}")
            except BaseException:
                shutil.rmtree(draft, ignore_errors=True)
                raise
        pinned = self.state.get("snapshot")
        others = [p for p in sorted((self.root / "snapshots").glob("2*")) if p.name != pinned]
        for old in others[:-KEEP_SNAPSHOTS]:
            shutil.rmtree(old)
        say(
            f"Snapshot {folder.name}: {len(files)} files, {copies} copies of unsaved work, {runs['runs']} "
            f"simulations with {runs['runBytes'] / GB:.2f} GB"
            + (f", without {len(runs['unfinished'])} that have not ended" if runs["unfinished"] else "")
        )
        return folder

    def link_copies(self, draft: Path, projects: set) -> int:
        """Unsaved work, as the server copied it last. It replaces and drops these files at any time;
        each is complete under its name, so one that has gone is no loss."""
        (draft / "autosave").mkdir()
        count = 0
        for file in (self.data / "autosave").glob("*.aerocad"):
            if ".tmp-" in file.name or file.name.split(".")[0] not in projects:
                continue
            with contextlib.suppress(FileNotFoundError):
                os.link(file, draft / "autosave" / file.name, follow_symlinks=False)
                count += 1
        return count

    def link_runs(self, draft: Path, projects: set) -> dict:
        """Simulations that have ended, with everything the page shows of them. One that waits or runs is
        left out: the solver still writes it, and a restored server would start it again."""
        count = size = 0
        unfinished = []
        for request in sorted(self.jobs.glob("*/*/request.json")):
            source = request.parent
            if source.is_symlink() or source.parent.is_symlink() or source.parent.name not in projects:
                continue
            try:
                ended = json.loads((source / "solver.json").read_text())["state"] in ENDED
            except (OSError, ValueError, LookupError, TypeError):
                ended = False
            if not ended:
                unfinished.append(source.name)
                continue
            for path, folders, names in os.walk(source):
                if Path(path) == source:
                    folders[:] = [f for f in folders if not DECOMPOSED.fullmatch(f)]
                target = draft / "jobs" / Path(path).relative_to(self.jobs)
                target.mkdir(parents=True)
                for name in names:
                    info = os.lstat(Path(path, name))
                    if stat.S_ISREG(info.st_mode):  # a link could lead anywhere
                        os.link(Path(path, name), target / name, follow_symlinks=False)
                        size += info.st_size
            count += 1
        return {"runs": count, "runBytes": size, "unfinished": unfinished}

    def configure_backup(self, repository: str, rclone: Path | None, to_restore=False):
        """Under the lock: a second key would shut out whoever makes the repository with the first."""
        file = self.config / "backup.json"
        settings = {"repository": repository, "rclone": str(rclone) if rclone else None, "id": None}
        if file.exists():
            known = json.loads(file.read_text())
            need(known["repository"] == repository, f"Backups already go to {known['repository']}")
            return
        key = self.config / "restic.key"
        if to_restore:
            need(key.is_file(), f"Put the key of that repository into {key} first")
            # Only a repository that exists and opens with this key is remembered, and none is made.
            with self.restic(settings):
                return
        if not key.exists():
            write(key, secrets.token_urlsafe(32) + "\n")
        write(file, json.dumps(settings))

    @contextlib.contextmanager
    def restic(self, existing: dict | None = None):
        """`existing`: a repository that this installation does not know yet."""
        file = self.config / "backup.json"
        need(existing or file.is_file(), "No backup target. Run backup with --repository first")
        settings = existing or json.loads(file.read_text())
        with tempfile.TemporaryDirectory(prefix="aerocad-restic-") as private:
            env = {
                "PATH": os.environ["PATH"],
                "HOME": private,
                "RESTIC_CACHE_DIR": f"{private}/cache",
                "RESTIC_REPOSITORY": settings["repository"],
                "RESTIC_PASSWORD_FILE": str(self.config / "restic.key"),
            }
            if settings["rclone"]:
                # A copy, because rclone may rewrite its configuration and this one is shared.
                shutil.copyfile(settings["rclone"], f"{private}/rclone.conf")
                os.chmod(f"{private}/rclone.conf", 0o600)
                env["RCLONE_CONFIG"] = f"{private}/rclone.conf"

            def call(*command, **kwargs):
                return run("restic", *command, env=env, timeout=3600, **kwargs)

            if existing:
                settings["id"] = json.loads(call("cat", "config")).get("id")
                need(settings["id"], "The backup repository has no identity")
                write(file, json.dumps(settings))
                say(f"Backup repository {settings['id']}")
            if settings["id"] is None:
                # restic itself refuses to initialise over an existing repository. An earlier first
                # backup may have been interrupted after it made this one: then the key of this
                # installation opens it, and only then.
                refused = None
                try:
                    call("init")
                except Problem as e:
                    refused = e
                try:
                    known = call("cat", "config")
                except Problem as e:
                    raise refused or e from None
                settings["id"] = json.loads(known).get("id")
                need(settings["id"], "The backup repository has no identity")
                write(file, json.dumps(settings))
                say(
                    f"New backup repository. Keep a copy of {self.config / 'restic.key'} somewhere else: "
                    "without it the backups cannot be read"
                )
            need(
                json.loads(call("cat", "config"))["id"] == settings["id"], "This is another backup repository"
            )
            yield call

    def backup(self, repository: str | None = None, rclone: Path | None = None) -> str:
        with self.lock():
            if repository:
                self.configure_backup(repository, rclone)
            with self.restic() as restic:
                folder = self.snapshot()
                output = restic("backup", "--json", "--host", PROJECT, "--tag", PROJECT, ".", cwd=folder)
                try:
                    summary = json.loads(output.splitlines()[-1])
                    snapshot = summary["snapshot_id"]
                    need(
                        summary.get("message_type") == "summary" and re.fullmatch("[0-9a-f]{64}", snapshot),
                        "Invalid backup summary",
                    )
                except (IndexError, ValueError, KeyError, TypeError) as e:
                    raise Problem("No backup summary with a snapshot ID") from e
                restic("check", "--read-data-subset", "10%")
                stored = json.loads(restic("snapshots", "--json", snapshot))
                need(len(stored) == 1 and stored[0]["id"] == snapshot, "The new backup was not found")
        say(f"Backup {snapshot} of {stored[0]['time'][:19]} stored and checked")
        return snapshot

    def restore_check(self, snapshot: str = "latest"):
        """Restore a specified backup or the newest staging backup into a fresh folder."""
        need(snapshot == "latest" or re.fullmatch("[0-9a-f]{64}", snapshot), "Invalid snapshot ID")
        with self.lock(), self.restic() as restic:
            shutil.rmtree(self.fetch(restic, snapshot))
        say(f"Verified restore of {snapshot} backup")

    def fetch(self, restic, snapshot: str) -> Path:
        """A backup in a fresh folder, after the installed engine opened every project in it."""
        scope = ("--host", PROJECT, "--tag", PROJECT)
        # restic itself looks for a mistyped ID for minutes.
        known = {stored["id"] for stored in json.loads(restic("snapshots", "--json", *scope))}
        need(known and snapshot in {"latest", *known}, f"The repository holds no backup {snapshot}")
        size = json.loads(restic("stats", "--json", "--mode", "restore-size", *scope, snapshot))["total_size"]
        self._space(self.root, size + RESERVE, "the restored backup")
        folder = Path(tempfile.mkdtemp(prefix="restore-", dir=self.root / "checks"))
        try:
            restic("restore", snapshot, *scope, "--target", folder, "--verify")
        except BaseException:
            shutil.rmtree(folder, ignore_errors=True)  # a part of a backup proves nothing
            raise
        say(f"The backup is in {folder}. It stays there when a check of it fails")
        for path in [folder, *folder.rglob("*")]:
            need(not path.is_symlink(), "Unexpected link in backup")
            os.chown(path, UID, UID, follow_symlinks=False)
        need((folder / MARKER).is_file(), "Missing data marker")
        self.need_opened_by(self.release(self.state["current"]), folder)
        return folder

    def restore(self, snapshot: str, repository: str | None = None, rclone: Path | None = None):
        """Puts a backup in the place of the present projects and simulations. Nothing is deleted: what
        was there is kept in `replaced`, and comes back when the restored data does not start."""
        need(re.fullmatch("[0-9a-f]{64}", snapshot), "Name the backup by its full snapshot ID")
        with self.lock(restoring=True):
            release = self.release(self.state["current"])
            if kept := self.state.get("restoring"):
                say("The last restore was cut off. Putting back what was there before it")
                self.compose(release, "--profile", "solver", "stop")
                self.put_back(self.root / "replaced" / kept)
                # What follows takes long and can fail. The page works meanwhile, as in every restore.
                self.start(release)
                self.update_solver(release)
            if repository:
                self.configure_backup(repository, rclone, to_restore=True)
            busy_with = "The simulation {} is running. Restore when it has ended"
            with self.no_new_run() as busy:
                need(not busy, busy_with.format(busy))
            target = self.config / "backup.json"
            known = json.loads(target.read_text()) if target.is_file() else {"id": True}
            with self.restic(None if known["id"] else known) as restic:  # makes no repository
                folder = self.fetch(restic, snapshot)
            about = json.loads((folder / "release.json").read_text())
            # A backup from before simulations were part of it says nothing about them.
            names = ("jobs", "data") if "runs" in about else ("data",)
            failed = None
            with self.no_new_run() as busy:
                if busy:
                    shutil.rmtree(folder)
                    raise Problem(busy_with.format(busy))
                while (kept := self.root / "replaced" / time.strftime("%Y%m%d-%H%M%S")).exists():
                    time.sleep(0.2)  # never the folder of another restore: its data would come back
                try:
                    if "jobs" in names:
                        runs = folder / "jobs"
                        runs.mkdir(exist_ok=True)
                        os.chmod(runs, 0o700)  # as an installation makes it, whatever the backup says
                        os.chown(runs, UID, UID)
                    kept.mkdir(parents=True, mode=0o700)
                    self.compose(release, "--profile", "solver", "stop")
                    self.write_state(self.state | {"restoring": kept.name})
                    for name in names:
                        (self.root / name).rename(kept / name)
                        (folder / "jobs" if name == "jobs" else folder).rename(self.root / name)
                    (self.data / "release.json").unlink()
                    self.start(release)
                except (Problem, OSError, subprocess.TimeoutExpired) as e:
                    failed = e
                    self.show_log()
                    with contextlib.suppress(Problem, subprocess.TimeoutExpired):
                        self.compose(release, "stop")
                    self.put_back(kept)
                    shutil.rmtree(folder, ignore_errors=True)  # where it was not put in place
            if failed:
                try:
                    self.go_back(release, failed)
                finally:
                    self.update_solver(release)
            self.write_state({k: v for k, v in self.state.items() if k != "restoring"})
            self.record("restore", release.commit)
            say(
                f"Restored all projects and {about['runs']} simulations, as {about['commit'][:7]} left them"
                if "runs" in about
                else f"Restored all projects, as {about['commit'][:7]} left them. This backup holds no "
                "simulations, so the present ones stay"
            )
            say(f"What was there before is kept in {kept}")
            self.update_solver(release)

    def put_back(self, kept: Path):
        """Undoes a restore, however far it came. The restored data is kept as well."""
        for name in ("jobs", "data"):
            if (kept / name).exists():
                if (self.root / name).exists():
                    (self.root / name).rename(kept / f"{name}-restored")
                (kept / name).rename(self.root / name)
        if "restoring" in self.state:
            self.write_state({k: v for k, v in self.state.items() if k != "restoring"})


def http_status(url: str) -> int | str:
    try:
        with urllib.request.urlopen(url, timeout=8) as answer:
            return answer.status
    except urllib.error.HTTPError as e:
        return e.code
    except OSError as e:
        return type(e).__name__


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--root", type=Path, default=Path("/srv/apps") / PROJECT)
    parser.add_argument("--port", type=int, help="port of the page, 8796 at first; remembered")
    commands = parser.add_subparsers(dest="command", required=True)
    for name in ("preflight", "deploy-staging"):
        sub = commands.add_parser(name)
        sub.add_argument("bundle", type=Path)
        sub.add_argument(
            "--watch", action="append", default=[], help="address of a service that must not change"
        )
        sub.add_argument("--address", help="address of this machine to listen on; remembered")
        sub.add_argument("--login", choices=["password", "none"], help="whether the page asks; remembered")
        sub.add_argument("--solver", choices=["on", "off"], help="whether simulations can run; remembered")
    sub = commands.add_parser("update")
    sub.add_argument("bundle", type=Path)
    sub.add_argument("--previous", required=True, help="exact commit used for the upgrade rehearsal")
    sub = commands.add_parser("backup")
    sub.add_argument("--repository", help="restic repository, needed the first time")
    sub.add_argument("--rclone-config", type=Path)
    sub = commands.add_parser("rollback")
    sub.add_argument(
        "--accept-parts",
        action="store_true",
        help="go back although projects open there with another number of parts",
    )
    sub = commands.add_parser("restore-check")
    sub.add_argument("--snapshot", default="latest", help="full restic snapshot ID")
    sub = commands.add_parser("restore", help="replace the present data with a backup")
    sub.add_argument("--snapshot", required=True, help="full restic snapshot ID")
    sub.add_argument("--repository", help="on a new server, whose config folder has the restic.key")
    sub.add_argument("--rclone-config", type=Path)
    for name in ("status", "set-password"):
        commands.add_parser(name)
    sub = commands.add_parser("check", help="whether this version is installed completely and runs")
    sub.add_argument("commit")
    args = parser.parse_args()
    os.umask(0o022)
    try:
        need(os.geteuid() == 0, "Run this with sudo")
        staging = Staging(args.root)
        if args.port:
            staging.port = args.port
        if getattr(args, "address", None):
            staging.listen_on(args.address)
        if getattr(args, "login", None):
            staging.login = args.login == "password"
        if getattr(args, "solver", None):
            staging.solver = args.solver == "on"
        if args.command == "preflight":
            staging.preflight(Release(args.bundle.resolve()))
            say("Preflight passed. Nothing was changed")
            return 0
        if args.command == "deploy-staging":
            staging.deploy(args.bundle.resolve(), args.watch)
            return 0
        need(staging.state["current"], "AeroCAD staging is not installed")
        if args.command == "status":
            print(json.dumps(staging.status(), indent=1))
        elif args.command == "check":
            staging.check(args.commit)
            say(f"{args.commit} is installed and runs")
        elif args.command == "update":
            staging.update(args.bundle.resolve(), args.previous)
        elif args.command == "backup":
            staging.backup(args.repository, args.rclone_config)
        elif args.command == "restore-check":
            staging.restore_check(args.snapshot)
        elif args.command == "restore":
            staging.restore(args.snapshot, args.repository, args.rclone_config)
        elif args.command == "rollback":
            staging.rollback(args.accept_parts)
        else:
            getattr(staging, args.command.replace("-", "_"))()
        return 0
    except (Problem, OSError, subprocess.TimeoutExpired) as e:
        print(f"\nSTOPPED: {e}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())

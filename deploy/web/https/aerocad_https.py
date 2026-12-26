#!/usr/bin/env python3
# SPDX-License-Identifier: GPL-3.0-or-later
"""HTTPS for the staging page of AeroCAD Web, in the private network only.

Runs as root on the server, with only the standard library, Docker and openssl. It adds one container
next to the staging installation and changes nothing in it, so the page also stays reachable over HTTP
and `remove` is a complete way back. See docs/web/https.md.
"""

import argparse
import contextlib
import fcntl
import ipaddress
import json
import os
import re
import shutil
import socket
import ssl
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request
from pathlib import Path

PROJECT = "aerocad-https"
STAGING = "aerocad-staging"
UID = 10001
CA_DAYS = 3650
FILES = ("Caddyfile", "compose.yaml")


class Problem(Exception):
    """Something the operator has to know. Printed without a stack trace."""


def need(condition, message):
    if not condition:
        raise Problem(message)


def say(message):
    print(f"[{time.strftime('%H:%M:%S')}] {message}", flush=True)


def run(*command, timeout=300, **kwargs) -> str:
    done = subprocess.run(
        [str(c) for c in command], check=False, capture_output=True, text=True, timeout=timeout, **kwargs
    )
    if done.returncode:
        raise Problem(f"{command[0]} {command[1]} failed: {(done.stderr + done.stdout).strip()[-1500:]}")
    return done.stdout


class Https:
    def __init__(self, root: Path, staging: Path):
        for path in (root, staging):
            need(path.is_absolute() and path.resolve() == path, f"{path} must be an absolute path without links")
        self.root, self.ca = root, root / "ca"
        self.container = f"gmk-{PROJECT}"
        file = staging / "state.json"
        need(file.is_file(), f"No AeroCAD staging installation in {staging}")
        page = json.loads(file.read_text())
        need(page.get("current"), "AeroCAD staging is not installed")
        self.address, self.page_port = page.get("address", "127.0.0.1"), page.get("port", 8796)
        ip = ipaddress.IPv4Address(self.address)
        need(ip.is_private and not ip.is_unspecified, f"{ip} is not an address of a private network")
        self.settings = root / "settings.json"
        self.port = json.loads(self.settings.read_text())["port"] if self.settings.is_file() else 8443

    @property
    def url(self) -> str:
        return f"https://{self.address}:{self.port}"

    @contextlib.contextmanager
    def lock(self):
        self.root.mkdir(mode=0o755, exist_ok=True)
        with (self.root / ".lock").open("w") as f:
            try:
                fcntl.flock(f, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                raise Problem("Another run of this tool is active") from None
            yield

    def inspect(self) -> dict | None:
        done = subprocess.run(
            ["docker", "container", "inspect", self.container], check=False, capture_output=True, text=True
        )
        if done.returncode:
            return None
        info = json.loads(done.stdout)[0]
        owner = info["Config"]["Labels"].get("com.docker.compose.project")
        need(owner == PROJECT, f"The container {self.container} belongs to something else")
        return info

    def compose(self, *command, timeout=300) -> str:
        env = {
            "PATH": os.environ["PATH"],
            "HOME": os.environ.get("HOME", "/root"),
            "AEROCAD_CONTAINER": self.container,
            "AEROCAD_ADDRESS": self.address,
            "AEROCAD_PORT": str(self.page_port),
            "AEROCAD_HTTPS_PORT": str(self.port),
            "AEROCAD_HTTPS_ROOT": str(self.root),
            "AEROCAD_APP": f"gmk-{STAGING}:8796",
            "AEROCAD_NETWORK": f"{STAGING}_aerocad",
        }
        file = self.root / "compose.yaml"
        return run("docker", "compose", "-p", PROJECT, "-f", file, *command, env=env, timeout=timeout)

    # --- certificates --------------------------------------------------------------------

    def certificate(self, *ask, text=None) -> str:
        source = [] if text else ["-in", self.root / "root.crt"]
        return run("openssl", "x509", "-noout", *ask, *source, input=text).strip()

    def ensure_ca(self, new=False):
        """A CA that can vouch for this one address and nothing else. A browser that trusts it refuses
        every certificate it could make for a web site or for another machine."""
        if (self.root / "root.crt").is_file() and (self.ca / "root.key").is_file():
            allowed = re.findall(r"IP:([0-9.]+)/255\.255\.255\.255\b", self.certificate("-ext", "nameConstraints"))
            fits = allowed == [self.address]
            if fits and not new:
                return
            say("The address has changed" if not fits else "A new CA was asked for")
        with tempfile.TemporaryDirectory(dir=self.root, prefix=".ca-") as draft:
            draft = Path(draft)
            (draft / "ca.cnf").write_text(
                "[req]\ndistinguished_name=dn\nprompt=no\nx509_extensions=ca\n"
                f"[dn]\nCN=AeroCAD at {self.address} ({time.strftime('%F')})\n"
                "[ca]\nbasicConstraints=critical,CA:TRUE,pathlen:1\nkeyUsage=critical,keyCertSign,cRLSign\n"
                "subjectKeyIdentifier=hash\n"
                # A name below .invalid never exists, so with it no DNS name is permitted at all.
                f"nameConstraints=critical,permitted;IP:{self.address}/255.255.255.255,"
                "permitted;DNS:none.invalid\n"
            )
            run(
                "openssl", "req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes",
                "-sha256", "-days", CA_DAYS, "-config", draft / "ca.cnf",
                "-keyout", draft / "root.key", "-out", draft / "root.crt",
            )  # fmt: skip
            shutil.copyfile(draft / "root.crt", draft / "public.crt")
            os.chmod(draft / "public.crt", 0o644)
            for path, mode in ((draft / "root.crt", 0o444), (draft / "root.key", 0o400)):
                os.chmod(path, mode)
                os.chown(path, UID, UID)
            fresh = draft / "ca"
            fresh.mkdir(mode=0o700)
            os.chown(fresh, UID, UID)
            for name in ("root.crt", "root.key"):
                (draft / name).rename(fresh / name)
            # Computers trust the CA before until this one has served the page, so it can come back.
            aside = self.root / ".before"
            aside.mkdir(mode=0o700)
            for name in ("root.crt", "data", "ca"):
                if (self.root / name).exists():
                    (self.root / name).rename(aside / name)
            fresh.rename(self.ca)
            (draft / "public.crt").replace(self.root / "root.crt")
        say("New CA. Every computer that opens the page has to trust it once: trust-mac.sh")

    def old_ca_back(self):
        """After an install that failed or was cut off."""
        aside = self.root / ".before"
        for name in ("ca", "data", "root.crt"):
            if (aside / name).exists():
                there = self.root / name
                if there.is_dir():
                    shutil.rmtree(there)
                (aside / name).rename(there)
        shutil.rmtree(aside, ignore_errors=True)

    # --- commands ------------------------------------------------------------------------

    def install(self, source: Path, port: int | None, new_ca: bool):
        with self.lock():
            ours = self.inspect()
            if port:
                need(1024 <= port <= 65535 and port != self.page_port, "Choose another port above 1023")
                self.port = port
            before = {n: (self.root / n).read_text() for n in (*FILES, "settings.json") if (self.root / n).is_file()}
            bound = ours and ours["HostConfig"]["PortBindings"]["8443/tcp"][0]
            if not bound or (bound["HostIp"], bound["HostPort"]) != (self.address, str(self.port)):
                with socket.socket() as probe:
                    probe.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
                    try:
                        probe.bind((self.address, self.port))
                    except OSError as e:
                        raise Problem(f"Port {self.port} on {self.address} cannot be used: {e.strerror}") from e
            run("docker", "network", "inspect", f"{STAGING}_aerocad")
            self.old_ca_back()
            try:
                self.ensure_ca(new_ca)
                data = self.root / "data"
                data.mkdir(mode=0o700, exist_ok=True)
                os.chown(data, UID, UID)
                for name in FILES:
                    self.write(name, (source / name).read_text())
                self.write("settings.json", json.dumps({"port": self.port}))
                self.write("aerocad_https.py", Path(__file__).read_text())
                self.compose("pull", "--quiet", timeout=900)
                self.compose("up", "-d", "--force-recreate", "--wait", "--wait-timeout", "60")
                self.check()
            except (Problem, OSError, subprocess.TimeoutExpired) as e:
                print(self.log(), file=sys.stderr)
                # Not with `compose down`: the new compose.yaml can be what is wrong.
                if self.inspect():
                    run("docker", "rm", "--force", self.container)
                self.old_ca_back()
                if "compose.yaml" in before:
                    for name, text in before.items():
                        self.write(name, text)
                    self.port = json.loads(before["settings.json"])["port"]
                    self.compose("up", "-d", "--wait", "--wait-timeout", "60")
                    raise Problem(f"{e}. The HTTPS configuration from before runs again") from e
                raise Problem(f"{e}. HTTPS was taken down again. The page works over HTTP as before") from e
            if (self.root / ".before").exists():  # under another name first: a rest of it is never put back
                shutil.rmtree(self.root / ".replaced", ignore_errors=True)
                (self.root / ".before").rename(self.root / ".replaced")
            shutil.rmtree(self.root / ".replaced", ignore_errors=True)
            say(f"Running: {self.url}")

    def write(self, name: str, text: str):
        draft = self.root / f".{name}.new"
        draft.write_text(text)
        os.chmod(draft, 0o644)
        draft.replace(self.root / name)

    def ask(self, path: str, origin: str | None = None) -> tuple[int, bytes]:
        """As a browser that trusts only this CA."""
        context = ssl.create_default_context(cafile=str(self.root / "root.crt"))
        request = urllib.request.Request(self.url + path, headers={"Origin": origin} if origin else {})
        if origin:
            request.data, request.method = b"{}", "POST"
        opener = urllib.request.build_opener(
            urllib.request.ProxyHandler({}), urllib.request.HTTPSHandler(context=context)
        )
        try:
            with opener.open(request, timeout=20) as answer:
                return answer.status, answer.read()
        except urllib.error.HTTPError as e:
            return e.code, e.read()

    def check(self) -> dict:
        """What a browser meets: the certificate, the page, and requests from here and from elsewhere."""
        status, body = self.ask("/api/ready")
        need(status == 200, f"The page does not answer over HTTPS (HTTP {status})")
        # An empty project is refused for its name when the origin is accepted, so nothing is made.
        need(self.ask("/api/v1/projects", self.url)[0] in (401, 422), "The page refuses its HTTPS address")
        need(self.ask("/api/v1/projects", "https://example.com")[0] == 403, "Another site is not refused")
        return json.loads(body)

    def expiry(self) -> dict:
        context = ssl.create_default_context(cafile=str(self.root / "root.crt"))
        with (
            socket.create_connection((self.address, self.port), timeout=10) as raw,
            context.wrap_socket(raw, server_hostname=self.address) as tls,
        ):
            found = tls.getpeercert()
            chain = [ssl.DER_cert_to_PEM_cert(c) for c in getattr(tls, "get_verified_chain", list)()]
        left = {"certificate": ssl.cert_time_to_seconds(found["notAfter"])}
        for name, pem in zip(("intermediate", "ca"), chain[1:], strict=False):
            left[name] = ssl.cert_time_to_seconds(self.certificate("-enddate", text=pem).split("=")[1])
        return {f"{k}Days": round((v - time.time()) / 86400, 2) for k, v in left.items()}

    def log(self) -> str:
        done = subprocess.run(
            ["docker", "logs", "--tail", "30", self.container], check=False, capture_output=True, text=True
        )
        return done.stdout + done.stderr

    def status(self) -> dict:
        """`ok` only when a browser would be served. Certificates renew themselves; one that is close to
        its end means that this has stopped."""
        info = self.inspect()
        report = {"ok": False, "address": self.url, "container": info and info["State"]["Status"]}
        if not info:
            return report
        report["health"] = info["State"].get("Health", {}).get("Status")
        report["caFingerprint"] = self.certificate("-fingerprint", "-sha256").split("=")[1]
        try:
            report |= self.expiry()
            report["page"] = self.check().get("status")
            soon = [k for k, limit in (("certificateDays", 2), ("intermediateDays", 5), ("caDays", 90))
                    if report.get(k, limit) < limit]  # fmt: skip
            report["ok"] = not soon
            if soon:
                report["problem"] = f"Not renewed in time: {', '.join(soon)}"
        except (Problem, OSError, ValueError) as e:
            report["problem"] = str(e)
        return report

    def remove(self, forget: bool):
        with self.lock():
            if self.inspect():
                self.compose("down")
            if forget:
                for path in (self.ca, self.root / "data", self.root / ".before"):
                    shutil.rmtree(path, ignore_errors=True)
                (self.root / "root.crt").unlink(missing_ok=True)
        say("HTTPS removed. The page works over HTTP as before")
        say("The CA is deleted. Remove it from the computers too: trust-mac.sh --remove" if forget else
            "The CA is kept: after another install nobody has to trust anything again")  # fmt: skip


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--root", type=Path, default=Path("/srv/apps") / PROJECT)
    parser.add_argument("--staging", type=Path, default=Path("/srv/apps") / STAGING)
    commands = parser.add_subparsers(dest="command", required=True)
    sub = commands.add_parser("install", help="also updates an installation")
    sub.add_argument("--port", type=int, help="8443 at first; remembered")
    sub.add_argument("--new-ca", action="store_true", help="every computer has to trust it again")
    commands.add_parser("status")
    commands.add_parser("log")
    sub = commands.add_parser("remove")
    sub.add_argument("--forget-ca", action="store_true")
    args = parser.parse_args()
    os.umask(0o022)
    try:
        need(os.geteuid() == 0, "Run this with sudo")
        https = Https(args.root, args.staging)
        if args.command == "install":
            https.install(Path(__file__).resolve().parent, args.port, args.new_ca)
        elif args.command == "remove":
            https.remove(args.forget_ca)
        elif args.command == "log":
            print(https.log())
        else:
            report = https.status()
            print(json.dumps(report, indent=1))
            return 0 if report["ok"] else 1
        return 0
    except (Problem, OSError, subprocess.TimeoutExpired) as e:
        print(f"\nSTOPPED: {e}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())

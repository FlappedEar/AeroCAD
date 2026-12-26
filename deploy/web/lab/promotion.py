# SPDX-License-Identifier: GPL-3.0-or-later
"""Promotion checks. Only the image bytes are copied between accounts, on GMK."""

import hashlib
import json
import re
import shlex
import subprocess as sp
import sys
from pathlib import Path

FILES = ("compose.yaml", "solver.sh", "aerocad_release.py")
REQUIRED = {
    "checkout",
    "gateway",
    "cpp-worker-integration",
    "openfoam-box",
    "openfoam-ahmed",
    "chromium",
    "install",
    "upgrade",
    "openfoam",
    "backup-restore",
    "rollback",
}


def validate(state, commit, manifest):
    previous = state.get("previous") or ""
    releases = {"release-" + commit[:10], "release-" + previous[:10]}
    if (
        state["mode"] != "build"
        or state["status"] != "passed"
        or state["commit"] != commit
        or not re.fullmatch("[a-f0-9]{40}", previous)
        or previous == commit
        or not (REQUIRED | releases) <= state["tests"].keys()
        or set(state["tests"].values()) != {"passed"}
    ):
        raise ValueError("A completed full build of this exact commit is required")
    if hashlib.sha256(manifest).hexdigest() != state["manifest"]:
        raise ValueError("Changed manifest")
    data = json.loads(manifest)
    if (
        data["commit"] != commit
        or data["imageId"] != state["imageId"]
        or not re.fullmatch("sha256:[a-f0-9]{64}", data["imageId"])
        or set(data["files"]) != {*FILES, "image.tar.gz"}
        or any(not re.fullmatch("[a-f0-9]{64}", v) for v in data["files"].values())
    ):
        raise ValueError("Unexpected image or bundle files")
    return data


def export(job, commit, image):
    folder = job.out / "bundle"
    manifest = (folder / "manifest.json").read_bytes()
    data = validate(job.state, commit, manifest)
    for name, expected in data["files"].items():
        with (folder / name).open("rb") as f:
            if hashlib.file_digest(f, "sha256").hexdigest() != expected:
                raise ValueError(f"Changed {name}")
            if image and name == "image.tar.gz":
                import shutil

                f.seek(0)
                shutil.copyfileobj(f, sys.stdout.buffer)
    if not image:
        print(json.dumps([job.state, manifest.decode()]))


def ship(host, call, commit, apply, *, prepare=False):
    if apply and prepare:
        raise ValueError("Preparing and applying a bundle are separate operations")
    state, manifest = json.loads(sp.check_output(["ssh", "-T", host, call]))
    data = validate(state, commit, manifest.encode())
    # Never run an installer supplied by the lab account with host privileges.
    here = Path(sys.argv[0]).resolve().parent

    def blob(name):
        return sp.check_output(["git", "-C", here, "cat-file", "blob", f"{commit}:deploy/web/{name}"])

    trusted = {name: blob(name) for name in FILES}
    for name, content in trusted.items():
        if hashlib.sha256(content).hexdigest() != data["files"][name]:
            raise ValueError(f"{name} does not match local Git")
    rehearsed = state.get("previous") or "an unnamed version"
    print("Verified", state["job"], commit, state["imageId"], state["manifest"], "update from", rehearsed)
    if not (apply or prepare):
        print("Dry run. No staging access.")
        return
    if apply:
        installed = json.loads(sp.check_output(["ssh", "-T", host, "cat /srv/apps/aerocad-staging/state.json"]))[
            "current"
        ]
        if installed not in (commit, rehearsed):
            raise ValueError(
                f"The update was rehearsed from {rehearsed}, but {installed} is installed. "
                f"Build again with --previous {installed}"
            )
    prefix = f"aerocad-{commit[:10]}-" if prepare else "/var/tmp/aerocad-"
    folder = sp.check_output(
        ["ssh", host, f"umask 077; mktemp -d {prefix}XXXXXXXXXX"], text=True
    ).strip()
    if not re.fullmatch(re.escape(prefix) + "[a-zA-Z0-9]{10}", folder):
        raise ValueError("Unexpected temporary path")
    keep = False
    try:
        # Keep the image on the server. Rehash the copy before asking for sudo.
        for name, content in {**trusted, "manifest.json": manifest.encode()}.items():
            sp.run(["ssh", "-T", host, f"cat >{folder}/{name}"], input=content, check=True)
        cmd = f"set -e; {call} --image >{folder}/image.tar.gz; cd {folder}; sha256sum -c -"
        checksums = {**data["files"], "manifest.json": state["manifest"]}
        sums = "".join(f"{h}  {n}\n" for n, h in checksums.items())
        sp.run(
            ["ssh", "-T", host, cmd],
            input=sums.encode(),
            check=True,
        )
        if prepare:
            # The operator owns this directory. The lab account can neither install nor replace its files.
            listed = sp.check_output(
                ["git", "-C", here, "ls-tree", "--name-only", commit, "https/", "backup/"], text=True
            ).split()
            more = {name: blob(name) for name in listed}
            more["receipt.json"] = (json.dumps(state, indent=2) + "\n").encode()
            more["install"] = blob("install.sh")
            sums += "".join(f"{hashlib.sha256(c).hexdigest()}  {n}\n" for n, c in more.items())
            more["SHA256SUMS"] = sums.encode()
            sp.run(["ssh", "-T", host, f"mkdir {folder}/https {folder}/backup"], check=True)
            for name, content in more.items():
                sp.run(["ssh", "-T", host, f"cat >{folder}/{shlex.quote(name)}"], input=content, check=True)
            sp.run(["ssh", "-T", host, f"cd {folder} && chmod 700 install && ./install --verify"], check=True)
            keep = True
            print(f"Prepared ~/{folder} on {host}. No staging access.")
            print("SHA256 of SHA256SUMS", hashlib.sha256(sums.encode()).hexdigest())
            print(f"Operator command: ssh -t {host} './{folder}/install --apply'")
            print("With HTTPS and the scheduled backups: --all in place of --apply")
            return
        deploy = shlex.join(
            ["sudo", "python3", "-I", folder + "/aerocad_release.py", "deploy-staging", folder]
        )
        sp.run(["ssh", "-t", host, deploy], check=True)
    finally:
        if not keep:
            sp.run(["ssh", host, f"rm -rf -- {folder}"], check=True)

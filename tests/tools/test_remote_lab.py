# SPDX-License-Identifier: GPL-3.0-or-later
"""The lab client and promotion boundary, without SSH or a Docker daemon."""

import contextlib
import hashlib
import importlib.machinery
import importlib.util
import io
import json
import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

WEB = Path(__file__).resolve().parents[2] / "deploy/web"
KEY = "20261224T120000-0123456789"
SHA = "1" * 40


def module(name, path):
    loader = importlib.machinery.SourceFileLoader(name, str(path))
    spec = importlib.util.spec_from_loader(name, loader)
    result = importlib.util.module_from_spec(spec)
    loader.exec_module(result)
    return result


lab = module("remote", WEB / "remote")
promotion = module("promotion", WEB / "lab/promotion.py")


class Lab(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        base = Path(tmp.name)
        change = patch.object(lab, "BASE", base)
        change.start()
        self.addCleanup(change.stop)
        self.job = lab.Job(KEY)
        (base / "logs").mkdir()
        self.job.log.touch()
        self.job.out.mkdir(parents=True)
        self.job.update(
            job=KEY,
            status="passed",
            mode="build",
            tests=dict.fromkeys(promotion.REQUIRED | {"release-" + SHA[:10], "release-" + "a" * 10}, "passed"),
            commit=SHA,
            previous="a" * 40,
            imageId="sha256:" + "2" * 64,
        )
        self.files = {name: "3" * 64 for name in (*promotion.FILES, "image.tar.gz")}

    def manifest(self):
        data = json.dumps({"commit": SHA, "imageId": self.job.state["imageId"], "files": self.files}).encode()
        self.job.update(manifest=hashlib.sha256(data).hexdigest())
        return data

    def test_only_full_sha_before_ssh(self):
        for args in (
            ["quick", "HEAD"],
            ["study", "main"],
            ["study", SHA, "--previous", "a" * 40],
            ["screenshot", KEY, "--view", "../../other"],
            ["build", SHA[:10]],
            ["build", SHA, "--previous", SHA],
            ["build", SHA, "--jobs", "100"],
            ["build", SHA, "--previous", "other"],
            ["ship", KEY, SHA, "--apply", "--prepare"],
        ):
            with (
                self.subTest(args=args),
                patch("sys.argv", ["remote", "example", *args]),
                contextlib.redirect_stderr(io.StringIO()),
                self.assertRaises(SystemExit) as result,
            ):
                lab.cli()
            self.assertEqual(result.exception.code, 2)

    def test_no_path_traversal_or_cross_job_cleanup(self):
        for key in ("../data", "latest", KEY + "/", KEY + "\n"):
            with self.assertRaises(RuntimeError):
                lab.Job(key)
        other = lab.Job(KEY[:-1] + "a")
        self.assertNotEqual(other.project, self.job.project)
        self.assertNotEqual(other.out, self.job.out)

    def test_retention_ignores_active_jobs_and_foreign_paths(self):
        self.job.update(status="running")
        other = lab.BASE / "logs/another.json"
        other.write_text("not a job")
        os.utime(self.job.path, (0, 0))
        lab.expire()
        self.assertTrue(self.job.out.exists())
        self.job.update(status="failed")
        os.utime(self.job.path, (0, 0))
        with patch.object(lab, "run") as call:
            lab.expire()
        self.assertEqual(call.call_args.args[-1], self.job.out)
        self.assertTrue(other.exists())
        self.assertFalse(self.job.log.exists())

    def test_dead_units_are_reaped_once_without_shared_images(self):
        for state, load, code in (
            ("inactive", "not-found", 4),
            ("failed", "loaded", 0),
            ("inactive", "loaded", 0),
        ):
            with self.subTest(state=state, load=load):
                self.job.update(status="running", boot="current")
                reply = lab.sp.CompletedProcess(
                    [], code, f"ActiveState={state}\nLoadState={load}\nMainPID=0\n"
                )
                with (
                    patch.object(lab, "boot_id", return_value="current"),
                    patch.object(lab.sp, "run", return_value=reply) as query,
                    patch.object(lab.Job, "cleanup", autospec=True) as cleanup,
                ):
                    lab.expire()
                    lab.expire()
                    cleanup.assert_called_once()
                    self.assertFalse(cleanup.call_args.args[0].images)
                    self.assertIn(self.job.unit + ".service", query.call_args.args[0])
                    self.assertEqual(lab.Job(KEY).state["status"], "failed")
                    self.assertTrue(self.job.out.exists())

    def test_unknown_or_live_unit_never_authorizes_cleanup(self):
        for state, pid, code in (
            ("active", 0, 0),
            ("activating", 0, 0),
            ("deactivating", 0, 0),
            ("reloading", 0, 0),
            ("inactive", 99, 0),
            ("failed", 0, 1),
            ("", 0, 0),
            ("inactive", 0, 4),
        ):
            self.job.update(status="preparing", boot="current")
            reply = lab.sp.CompletedProcess(
                [], code, f"LoadState=loaded\nMainPID={pid}\nActiveState={state}\n"
            )
            with (
                self.subTest(state=state, pid=pid, code=code),
                patch.object(lab, "boot_id", return_value="current"),
                patch.object(lab.sp, "run", return_value=reply),
                patch.object(lab.Job, "cleanup") as cleanup,
            ):
                lab.expire()
                cleanup.assert_not_called()
                self.assertEqual(lab.Job(KEY).state["status"], "preparing")

    def test_completion_during_probe_and_unreachable_manager(self):
        def completed(*args, **kwargs):
            self.job.update(status="passed")
            return lab.sp.CompletedProcess([], 0, "LoadState=not-found\nActiveState=inactive\nMainPID=0\n")

        with (
            patch.object(lab, "boot_id", return_value="current"),
            patch.object(lab.Job, "cleanup") as cleanup,
        ):
            self.job.update(status="running", boot="current")
            with patch.object(lab.sp, "run", side_effect=lab.sp.TimeoutExpired("systemctl", 5)):
                lab.expire()
            self.assertEqual(lab.Job(KEY).state["status"], "running")
            with patch.object(lab.sp, "run", side_effect=completed):
                lab.expire()
            cleanup.assert_not_called()
            self.assertEqual(lab.Job(KEY).state["status"], "passed")

    def test_submitting_or_mismatched_job_is_left_alone(self):
        self.job.update(status="queued", boot="current")
        with (
            patch.object(lab, "boot_id", return_value="current"),
            patch.object(lab.sp, "run") as query,
            patch.object(lab.Job, "cleanup") as cleanup,
        ):
            with self.job.log.open("a") as handle:
                lab.fcntl.flock(handle, lab.fcntl.LOCK_EX)
                lab.expire()
            self.job.update(job=KEY[:-1] + "a")
            lab.expire()
            query.assert_not_called()
            cleanup.assert_not_called()

    def test_reboot_and_same_boot_cleanup_use_only_job_labels(self):
        self.job.update(status="queued", boot="previous")
        self.job.work.mkdir(parents=True)
        other = lab.Job(KEY[:-1] + "a")
        other.work.mkdir()
        with (
            patch.object(lab, "boot_id", return_value="current"),
            patch.object(
                lab,
                "read",
                side_effect=[
                    "",
                    "",
                    "",
                    f"{self.job.project}:units {other.project}:units aerocad-web:{SHA}",
                ],
            ) as read,
            patch.object(lab, "run") as run,
        ):
            lab.expire()
            self.assertEqual(lab.Job(KEY).state["status"], "failed")
            self.assertTrue(other.work.exists())
            self.assertFalse(self.job.work.exists())
            run.assert_called_once_with("docker", "image", "rm", "--no-prune", self.job.project + ":units")
            self.assertIn("label=aerolab=" + KEY, read.call_args_list[0].args)
            for call in read.call_args_list[1:3]:
                self.assertIn("label=com.docker.compose.project=" + self.job.project, call.args)

    def test_failure_retains_the_step_and_log(self):
        with contextlib.redirect_stdout(io.StringIO()), self.assertRaises(ValueError), self.job.step("unit"):
            raise ValueError()
        self.assertEqual(lab.Job(KEY).state["tests"]["unit"], "failed")
        self.assertTrue(self.job.log.exists())

    def test_preflight_refuses_system_docker(self):
        with (
            patch.object(lab, "read", return_value='{"DockerRootDir":"/var/lib/docker"}'),
            patch.object(os.path, "ismount", return_value=True),
            patch.object(os, "uname") as uname,
        ):
            uname.return_value.machine = "x86_64"
            with self.assertRaisesRegex(RuntimeError, "Wrong Docker"):
                lab.preflight()

    def test_promotion_requires_full_success_on_exact_commit(self):
        data = self.manifest()
        self.assertEqual(promotion.validate(self.job.state, SHA, data)["files"], self.files)
        for override in (
            {"status": "running"},
            {"status": "cancelled"},
            {"mode": "quick"},
            {"mode": "test"},
            {"tests": {"gateway": "passed"}},
            {"tests": dict.fromkeys(promotion.REQUIRED, "passed")},
            {"previous": "b" * 40},
            {"previous": None},
            {"commit": "a" * 40},
            {"imageId": "sha256:" + "a" * 64},
            {"manifest": "0" * 64},
            {"tests": {**self.job.state["tests"], "openfoam": "skipped"}},
        ):
            with self.subTest(override=override), self.assertRaises(ValueError):
                promotion.validate({**self.job.state, **override}, SHA, data)

    def test_unexpected_path_is_refused_even_with_a_new_digest(self):
        self.files["../unexpected"] = "a" * 64
        with self.assertRaises(ValueError):
            promotion.validate(self.job.state, SHA, self.manifest())

    def test_corruption_after_success_is_refused(self):
        folder = self.job.out / "bundle"
        folder.mkdir()
        (folder / "manifest.json").write_bytes(self.manifest())
        (folder / "compose.yaml").write_text("changed")
        with self.assertRaisesRegex(ValueError, "Changed compose.yaml"):
            promotion.export(self.job, SHA, False)

    def test_occt_uses_pinned_ubuntu_for_compiler_and_runtime(self):
        checks = module("checks", WEB / "lab/checks.py")
        recipe = checks.compile_occt((WEB / "Dockerfile").read_text(), 4)
        self.assertIn("apt-get source opencascade=7.6.3+dfsg1-7.1build1", recipe)
        self.assertIn("dpkg-buildpackage -B -us -uc --jobs=4", recipe)
        self.assertEqual(recipe.count("--mount=type=bind,from=occt"), 2)
        with self.assertRaises(RuntimeError):
            checks.compile_occt("FROM ubuntu", 5)

    def test_apply_copies_image_only_on_remote_host(self):
        self.files.update({name: hashlib.sha256(name.encode()).hexdigest() for name in promotion.FILES})
        data = self.manifest()
        receipt = json.dumps([self.job.state, data.decode()]).encode()
        with (
            patch.object(
                promotion.sp,
                "check_output",
                side_effect=[
                    receipt,
                    *[name.encode() for name in promotion.FILES],
                    json.dumps({"current": SHA}).encode(),
                    "/var/tmp/aerocad-abcdefghij",
                ],
            ),
            patch.object(promotion.sp, "run") as call,
            contextlib.redirect_stdout(io.StringIO()),
        ):
            promotion.ship("example", "lab ship JOB SHA --apply", SHA, True)
        commands = [args.args[0][-1] for args in call.call_args_list]
        self.assertTrue(any("--image >/var/tmp/" in cmd and "sha256sum -c" in cmd for cmd in commands))
        self.assertEqual(sum("deploy-staging" in cmd for cmd in commands), 1)
        self.assertFalse(any("buildx" in cmd for cmd in commands))

    def test_prepared_operator_bundle_is_offline_and_pins_the_rehearsed_update(self):
        image = b"image"
        self.files.update({name: hashlib.sha256((WEB / name).read_bytes()).hexdigest() for name in promotion.FILES})
        self.files["image.tar.gz"] = hashlib.sha256(image).hexdigest()
        manifest = self.manifest()
        folder = "aerocad-" + SHA[:10] + "-abcdefghij"
        listed = [f"{d}/{p.name}" for d in ("https", "backup") for p in (WEB / d).iterdir() if p.is_file()]
        asked, package = [], self.job.out / "package"

        def answer(cmd, **_):
            asked.append(str(cmd[-1]))
            if "ls-tree" in cmd:
                return "\n".join(listed)
            if cmd[0] == "git":
                commit, name = cmd[-1].split(":deploy/web/")
                self.assertEqual(commit, SHA)
                return (WEB / name).read_bytes()
            return folder if "mktemp" in cmd[-1] else json.dumps([self.job.state, manifest.decode()]).encode()

        def keep(cmd, input=None, **_):
            asked.append(cmd[-1])
            if cmd[-1].startswith("cat >"):
                (package / cmd[-1].removeprefix(f"cat >{folder}/")).write_bytes(input)

        for name in ("https", "backup"):
            (package / name).mkdir(parents=True)
        (package / "image.tar.gz").write_bytes(image)
        with (
            patch.object(promotion.sp, "check_output", side_effect=answer),
            patch.object(promotion.sp, "run", side_effect=keep),
            contextlib.redirect_stdout(io.StringIO()) as said,
        ):
            promotion.ship("example", "lab ship JOB SHA --prepare", SHA, False, prepare=True)
        self.assertFalse(any("state.json" in cmd or "--apply" in cmd or "rm -rf" in cmd for cmd in asked))
        self.assertIn("./install --verify", asked[-1])
        self.assertEqual(json.loads((package / "receipt.json").read_text())["previous"], "a" * 40)
        sums = (package / "SHA256SUMS").read_bytes()
        self.assertIn(hashlib.sha256(sums).hexdigest(), said.getvalue())
        packed = {str(p.relative_to(package)) for p in package.rglob("*") if p.is_file()}
        named = {line.split("  ")[1] for line in sums.decode().splitlines()}
        self.assertEqual(named, packed - {"SHA256SUMS"})
        check = ["sh", package / "install", "--verify"]
        promotion.sp.run(check, check=True, capture_output=True)
        for name in ("image.tar.gz", "https/aerocad_https.py", "backup/install.py", "receipt.json"):
            before = (package / name).read_bytes()
            (package / name).write_bytes(b"something else")
            self.assertNotEqual(promotion.sp.run(check, capture_output=True).returncode, 0, name)
            (package / name).write_bytes(before)

    def test_untrusted_installer_never_reaches_sudo(self):
        data = self.manifest()
        with (
            patch.object(
                promotion.sp,
                "check_output",
                side_effect=[json.dumps([self.job.state, data.decode()]).encode(), b"changed"],
            ),
            patch.object(promotion.sp, "run") as call,
            self.assertRaises(ValueError),
        ):
            promotion.ship("example", "lab ship JOB SHA", SHA, True)
        call.assert_not_called()

    def test_apply_needs_a_rehearsal_from_the_installed_version(self):
        self.files.update({name: hashlib.sha256(name.encode()).hexdigest() for name in promotion.FILES})
        self.job.update(previous="a" * 40)
        data = self.manifest()
        receipt = json.dumps([self.job.state, data.decode()]).encode()

        def answer(cmd, **_):
            last = str(cmd[-1])
            if cmd[0] == "git":
                return last.rsplit("/", 1)[-1].encode()
            if "state.json" in last:
                return json.dumps({"current": "b" * 40, "previous": None}).encode()
            if "mktemp" in last:
                return "/var/tmp/aerocad-abcdefghij"
            return receipt

        with (
            patch.object(promotion.sp, "check_output", side_effect=answer),
            patch.object(promotion.sp, "run") as call,
            contextlib.redirect_stdout(io.StringIO()),
            self.assertRaisesRegex(ValueError, "rehearsed"),
        ):
            promotion.ship("example", "lab ship JOB SHA --apply", SHA, True)
        call.assert_not_called()

    def test_solver_skip_cannot_be_promoted(self):
        with (
            contextlib.redirect_stdout(io.StringIO()),
            self.assertRaises(RuntimeError),
            self.job.step("openfoam-ahmed"),
        ):
            self.job.log.write_text("test cases: 1 | 1 skipped\n")
        self.assertEqual(self.job.state["tests"]["openfoam-ahmed"], "failed")

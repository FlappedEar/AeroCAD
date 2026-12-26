# Build and test AeroCAD Web on GMK

Use the lab for Web development and review. The Mac needs Git, Python 3.9+ and OpenSSH.
Push the intended commit to FlappedEar/AeroCAD. Run these commands from a trusted checkout
with the lab client. The job can target another Web branch without checking it out.

```bash
lab=deploy/web/remote
sha=$(git rev-parse --verify 'origin/claude/CAD-327-import-queue^{commit}')  # choose your pushed ref
"$lab" gmk build "$sha"
```

Copy the returned job ID. Use your own ID even when two jobs have the same commit.

```bash
"$lab" gmk status
"$lab" gmk status "$job"
"$lab" gmk logs "$job" -f
"$lab" gmk logs "$job" -n 500
"$lab" gmk screenshot "$job" > result.png
"$lab" gmk screenshot "$job" --view comparison > comparison.png
"$lab" gmk cancel "$job"
```

Submission returns after systemd accepts the job. A successful submission says nothing about
the result. Wait for `status: passed`. Ctrl-C leaves the log viewer. Only `cancel` stops the job.
A disconnected SSH client can reconnect with the same commands. A host reboot interrupts running
work. Submit a fresh job after inspecting the logs.

On the next queue sweep, the controller reconciles unfinished receipts with the user systemd
manager. A stopped, failed or collected service with no main PID is marked failed after cleanup.
A reboot also ends transient units. An unreachable manager, a job still being submitted, an active
or changing unit, or a changed receipt is left alone. Status reads never trigger cleanup. The sweep
uses job-specific labels, tags and scratch paths. It preserves logs, artifacts and shared release
tags for inspection. Check the recorded reason before resubmitting.

| Command before the SHA | Coverage |
|---|---|
| `study` | Ahmed 25° sensitivity and NACA 0012 checks at two incidences using public NASA C-grids. Lab evidence only, without a release bundle. |
| `migration` | Focused Web CFD suite and installed migration rehearsal. Requires the M4 SHA below and the M6 migration tests. This mode cannot be promoted. |
| `quick` | Native release, compiled frontend, worker self-test, bundle, Linux gateway pytest including release, integration and solver-script tests |
| `test` | Quick plus headless CTest, worker, tool tests and Playwright in Chromium |
| `build` | All of the above plus real OpenFOAM box and Ahmed body tests, install, upgrade, Chromium with the real solver, application restart, restic backup and restore, rollback and return |

The default compiler limit is five jobs. Pass `--jobs 3` after the SHA for a smaller build.
The standard workflow uses the same Ubuntu OCCT binaries as the repository Dockerfile.
Add `--compile-occt` to rebuild Ubuntu's patched Open CASCADE 7.6.3 packages on GMK.
The compiler stage and the runtime then use the rebuilt packages. Its first run is expensive.
The lab serializes source preparation separately so that other Web changes can still build.
An older release used for upgrade testing keeps its standard dependencies.

For a migration, supply `--previous FULL_SHA` to `build`. The default reference is CAD-327
(`c7cbc1c`), or its parent when testing that exact commit. The installer loads both bundles in
a new lab project. The test saves a dome scan with the first version, checks the upgrade, runs the
solver and checks saved projects through backup and rollback. It uses a fresh restic repository per
job. When CAD-333 is present in the selected commit, the gateway check also requires restic,
rclone and its scheduled-backup test module. The lab installs no backup timers on the host.

To reproduce the M6 migration check on this branch, use the same controller as the tested commit.

```bash
previous=4ed31f87c5cb7c08b9a4ac7da654e91d894b55e4
deploy/web/remote gmk migration "$sha" --previous "$previous"
# Full release checks, including this rehearsal
deploy/web/remote gmk build "$sha" --previous "$previous"
```

With this previous version and the migration suite present, M4 finishes a real solver run on the
saved dome before upgrade. M6 reopens it, saves a named B with a deflector, solves the assembly,
restarts, checks A and B and saves the active B again. A separate project exercises matching and
restart during a solve. The backup covers saved revisions and assets. The comparison of run records
and surface field bytes uses the surviving lab job directory. Rollback opens B in M4 without editing
it. The return to M6 verifies both variants and both historical runs. The RC1 path in [Physics studies](#physics-studies) adds a separate solver history control.
Other upgrade baselines keep the standard seed workflow.

The lab keeps the M4 project ID separate from two modelling projects. One holds two
lip thicknesses and participates in the backup. The second loses a selected outline
after the backup. The M4 rehearsal must first refuse the part-count difference for that
second project alone. An unexpected success or mismatch stops the rehearsal. Only the
isolated lab may retry automatically. M4 opens the saved lip read-only. On return the
lab switches A/B/A in both modelling projects and compares their geometry, metadata,
timelines, variants and the failed step with the states captured before saving.

For candidates with per-variant display settings, the M4 and RC1 rehearsals save the
lip project with A shown. B has its own part name and colour and hides the scan.
The older release only reads A. Saving from that release can erase B's display settings.
After the return, the current release must reproduce the saved A/B/A states including the
mesh bytes and display settings. Both staging baselines exercise the guarded update even
when the candidate lacks the fixed-iteration CFD option.

The standalone Chromium suite skips the installed migration and solver scenarios. Full builds run that case
separately against the deployed lab image. The test closes the browser, restarts the server
and checks the original run survived exactly once. M6 also runs a matched second variant.
Retrieve each public PNG with `screenshot JOB --view NAME`. Valid names are `tunnel`, `result`,
`residuals`, `pressure`, `velocity`, `tracks`, `loads` and `comparison`. The M6 audit adds `legacy`,
`history`, `assembly`, `restored`, `refusal`, `narrow`, `scale`, `limits`, `records` and `loading`.
Only the original reproduction job has `stale`. The combined suite also captures `outline`.
For a failed browser job, `deploy/web/remote gmk logs "$job" --browser-errors` prints
the retained Playwright page context for up to ten cases from the public lab fixtures.
The browser requests restarts via a marker file. It has no Docker socket.
An example from the public fixture on CAD-327 follows.

![Chromium after reconnecting to a completed OpenFOAM run on the lab server](../images/web-gmk-lab.png)

Keep the Linux and macOS desktop CI jobs. Interactive desktop checks, fine-mesh validation
studies and the Mac browser performance benchmark remain separate acceptance work.
A software-rendered Chromium result on Linux cannot establish the Mac's frame rate.

## Physics studies

Use the shared queue on the dedicated lab host. Pick one series, review its receipt
and check headroom before starting another expensive study. Each calculation uses the
published source and the pinned OpenFOAM image. All projects are disposable.

```bash
lab=deploy/web/remote
sha=$(git rev-parse HEAD)
"$lab" gmk status
"$lab" gmk study "$sha" --jobs 4 --series naca-grid
# Copy the returned job ID to job, then inspect the receipt and reduction lines.
"$lab" gmk status "$job"
"$lab" gmk logs "$job" -n 18000 | grep -E '^GMK-(MESH|NACA|AHMED|CONTROL|REPORT) '
```

| Series | Purpose |
|---|---|
| `baseline` (default) | Historical RC1 matrix, including flagged grids. Use the original commit to reproduce the original protocol. |
| `load-checks` | Native quality tests and focused gateway regressions |
| `ahmed-domain` | Four-process repeats, two domain changes, extended iteration, closure, road, surface and gap probes |
| `ahmed-pair` | Coarse, Medium and Surface slant pairs. Repeat the last two pairs independently. |
| `ahmed-fine` | Fine 25° and 26° cost and sensitivity |
| `ahmed-model` | Standard k–ω on two grids, layer count and Surface domain sensitivity |
| `ahmed-stop` | Full-budget and delayed three-axis force stopping on two meshes and both designs |
| `ahmed-fixed` | Repeat both pairs with the Web fixed-budget setting and demand the actual final iteration |
| `ahmed-floor` | Read cell velocities upstream and in the gap at 500 steps, then vary floor prisms and passage refinement |
| `ahmed-aligned` | Centred tunnel and extended clearances with a fixed lattice origin modulo whole cells |
| `naca-axis`, `naca-wake`, `naca-grid` | Far trims, tangential refinement, wake redistribution and checkMesh set locations |
| `naca-fields` | 100-step pressure integration smoke case only |
| `naca-fine`, `naca-chord`, `naca-domain` | Refined grids, two incidences, farfield and Reynolds controls |
| `naca-model`, `naca-closure` | SST, low-Re walls, SA, 6,400-step continuation controls and a negative SST sustainment probe |
| `naca-budget` | Repeat the original 10.12° RC1 grids at double budget. Record the exact 3,200-step checkpoint. |
| `naca-confirm` | 9,600-step SST, Reynolds, trimmed farfield and SA controls with checkpoints at 3,200 and 6,400 |
| `physics-report` | Re-evaluate the retained reductions and generate tables, SVGs and A/B results in the lab |

To verify both historical paths with the same application, use the two build
commands below. They run in separate lab installations. The M4 path includes
the saved, edited second variant. The RC1 path checks the original loads
through upgrade, replay, rollback and return. It also checks four new,
fixed-budget runs in an installed browser against the exported comparison.

```bash
"$lab" gmk build "$sha" --jobs 4 --previous 4ed31f87c5cb7c08b9a4ac7da654e91d894b55e4
"$lab" gmk build "$sha" --jobs 4 --previous fb476d145ad4a0891d3fac7b049063f85ae6267d
```

The large NACA groups use up to three one-CPU containers with 3 GiB each. The 4,800-step
domain group and the 9,600-step confirmation group use up to four one-CPU containers
with 2 GiB each. All runs stay inside
one queued study. Every Ahmed sweep container runs one four-process case.
A passed job means the procedure ran and its assertions held. The [accuracy study](m6-physics.md)
retains divergent and flagged cases with separate numerical verdicts. Do not mix
them into the experimental validation set. To regenerate the plots, use the JSON
`content` value of each `GMK-REPORT` record as the named UTF-8 file in
`docs/web/physics/`. The report reads the reductions already committed at that SHA.

## Desktop regression on GitHub Actions

Run `gh workflow run ci.yml --ref <pushed-branch> -f desktop_gui=true` to exercise all tests
labelled `gui`, including the solver-backed reset, one at a time on Xvfb at 1600 × 1000 and
96 DPI. Check the run SHA against the lab receipt and download the `desktop-gui` artifact for
screenshots and the CTest log. The ordinary PR checks run separately and retain browser screenshots
from public fixtures in `browser-evidence`. Neither workflow deploys a release.

## Release gate

```bash
deploy/web/remote gmk ship "$job" "$sha"
```

This command verifies the completed full job, manifest hash, exact SHA, tested image ID,
archive checksum and the three deployment files against the local Git objects. By default
it stops there. An explicitly authorized update of existing staging adds `--apply`. Review the
commit and its installer before doing this. It requires the operator's usual interactive sudo.
The image travels between accounts on GMK. Only code, receipts and checksums cross SSH.
The installer uses the existing staging settings, checks the image layers and verifies the
running revision and image against the loaded image. Docker's containerd and overlay2 stores
may display different identifiers for the same archive. Keep the original job receipt.

For a durable operator handoff, add `--prepare` to the verification command above.
It copies the image on GMK and takes the deployment files from trusted Git objects.
The private directory contains the tested bundle, the HTTPS and backup installers, the receipt and
a script with checksums of all of them. Preparation runs only `install --verify`. See the [operator procedure](deployment.md#prepared-m5-and-m6-update)
before using the printed command. Preparation does not use sudo on staging and cannot
be combined with `ship --apply`.

A different build of the same installed SHA can conflict with rollback protection.
Use a new commit. If an artifact has expired, test again and record the replacement job.
The [staging guide](deployment.md) describes the preflight, backup and recovery rules.

## One-time provisioning

The installer targets Ubuntu amd64 with cgroup v2, user systemd, a dedicated mounted
`/srv/lab`, Docker Engine with rootless extras, Compose, Buildx, Git, Python 3.12+ and restic.
It installs uidmap and slirp4netns if needed. Run from the trusted lab checkout.

```bash
scp deploy/web/lab/install gmk:aerocad-lab-install && ssh -t gmk 'sudo bash "$HOME/aerocad-lab-install"'
```

The installer shows the existing Docker inventory and leaves the system daemon running.
It creates a locked `aerocad-lab` account with subordinate IDs, enables its user manager at
boot and starts a second rootless daemon. To configure limits repeat the command using
`sudo env LAB_CPUS=4 LAB_MEMORY_GIB=12 bash "$HOME/aerocad-lab-install"` on the server.
Defaults are six CPU equivalents and 14 GiB across the entire lab, zero swap and 4096 tasks.
Verify the reported limits after provisioning. The operator does not join the Docker group.

### Trust boundary

The only password-free sudo rule is for the named SSH operator to run
`/usr/local/bin/aerocad-lab` **as the lab user**. The operator can supply controller code
and effectively controls that account, its rootless Docker socket, all lab results and its
files. The controller digest keeps running versions independent. It does not authenticate
untrusted code. Access to the system Docker socket would give host-level control.
Never expose it, a staging mount, operator SSH keys or production credentials to the lab.

Use this shared account only for trusted first-party commits and agents. Review changes to
the Dockerfile, Compose, release scripts and controller before running them. The release
tool runs as mapped UID 0 inside a user namespace for its ownership checks. It can act with
the lab account's authority. Separate job directories and locks prevent accidental collisions
among cooperating agents. They do not isolate mutually hostile users. Never wire this service
to automatic builds of arbitrary pull requests.

### Storage, limits and recovery

All persistent paths below are relative to `/srv/lab/aerocad`.

| Path | Purpose |
|---|---|
| `control/` | SSH operator's content-addressed client snapshots, read-only to the lab |
| `builds/` | Job checkouts and locks. Git fetches a full published SHA from the fixed repository and checks it out detached |
| `cache/docker/` | Dedicated overlay2 image store and embedded BuildKit, including build layers, dependency layers and ccache mounts |
| `cache/tmp/`, `home/` | Docker and job temporary storage, Docker CLI settings and user services |
| `test-data/JOB/` | Disposable app, solver, checks and restic repository |
| `artifacts/JOB/` | Bundle, manifest and browser evidence |
| `logs/JOB.log`, `logs/JOB.json` | Output, status, timings, tests and resource samples |

The daemon uses its own socket under the lab user's runtime directory. The embedded
builder is called `default` **on this daemon only**. The lab uses classic overlay2 to keep
layer storage under the lab root. System Docker instead uses the host's separate containerd
store. Check the actual lab socket, rootless flag, driver, mount and limits before troubleshooting.
Job temporary storage lives under the lab mount. Runtime sockets and cgroup metadata live
under `/run` and `/sys`. The host journal remains managed by systemd.

The lab refuses work with 22 GiB or less free, available RAM at or below its configured
memory limit plus 4 GiB, or one-minute load at least 75% of the logical CPU count.
Each rehearsal has a unique Compose project and a loopback port in 19000–19999.
The installer refuses an occupied port. Resource samples cover the whole lab slice,
including page cache and any simultaneous OCCT preparation. Disk growth is measured on
the lab filesystem. Queue time is separate.

Jobs remove their own sandbox, containers, network and temporary image tags on exit.
The release archive survives independently. Each new job expires artifacts after seven
days or 24 completed jobs, whichever comes first. Logs and receipts last 30 days.
`deploy/web/remote gmk clean` also expires unused BuildKit cache older than seven days
on the private builder and shows what the lab uses. It refuses to compete with an active job.
When a job ends with "Insufficient disk", `clean --keep 55` also trims that cache to 55 GB; what was
used last stays. Never prune the host daemon.

If a job is interrupted by a power failure, inspect its exact systemd unit, receipt, labels
and log before recovery. Never promote an incomplete job. To retire the infrastructure,
first stop new submissions, finish or cancel outstanding jobs, preserve required artifacts,
then disable only the lab user service and linger, remove its specific sudo rule, wrapper
and slice override, and archive the lab directory before removing the dedicated account.
The system Docker service and staging are independent of this procedure.

## Mac retirement checklist

1. Confirm all Web users have moved and rerun a full pinned job while local Colima and
   Lima are stopped. Keep any VM currently in use running until its owner releases it.
2. Record `colima list`, `limactl list`, Docker contexts, running containers and volumes.
   Inspect Colima's separate disk list with `LIMA_HOME="$HOME/.colima/_lima" limactl disk list`.
   Use `du -sk` on each disk and VM directory. Sparse disk capacity can exceed allocated bytes.
3. Identify other projects, detached disks, private models, unsaved work and local-only
   backups. Preserve and test any required exports. Recheck `brew uses --installed --recursive lima`
   and the same command for Colima.
4. Obtain the owner's separate approval before deleting anything. After approval, target
   only the confirmed profile with Colima's profile-specific delete and explicit data option.
   Remove Colima and then Lima through Homebrew only after every consumer has migrated.
   Keep unrelated contexts, disks and Docker tools. Review obsolete local bundle directories
   separately. Avoid recursive removal of shared configuration or global cleanup.

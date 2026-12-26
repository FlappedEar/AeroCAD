# AeroCAD Web: staging deployment

The container `gmk-aerocad-staging` (Compose project `aerocad-staging`, service `app`) with its own network, folder
and backup repository, and optionally `gmk-aerocad-staging-solver` for simulations ([Solver](solver.md)). There is no production deployment yet, and nothing here touches other services.

Open `http://<address of the server>:8796` in the private network and log in. The address is given once with
`--address` and remembered; it has to be a private one of that machine. Without it the page listens on loopback only.

The page asks for a password unless it was installed with `--login none`, which is remembered too. Then **everybody in
that network** can open and change every project; requests started by other web sites are still refused.
`--login password` turns the login on again.

This port is plain HTTP: everything crosses the private network unencrypted, and Chrome holds back exported files
(CAD-454). [HTTPS](https.md) adds a second address without both. Leave browser protection enabled, and do not forward
either port to the internet.

## Install or update

Use the [GMK lab](remote.md) for all routine builds and tests. Push the reviewed Web commit.
The SSH client can run from a separate worktree. Record the job ID and wait for the full result.

```bash
deploy/web/remote gmk build "$sha"
deploy/web/remote gmk status "$job"
deploy/web/remote gmk ship "$job" "$sha"   # verification only
```

For an explicitly authorized update of existing staging use the same ship command with
`--apply`. This reuses the tested archive on the server and asks for operator sudo.
For first installation or settings changes an operator can still run the release tool directly
with `--address`, `--login`, `--solver` and `--watch`. The original `bundle` and `ship` scripts
remain available for compatibility. The release tool runs these checks and actions.

1. **Preflight**: architecture, Docker and Compose, a free port, free space where Docker really keeps images
   (twice the image plus 5 GB) and for projects (5 GB), 4 GB of available memory, the marker of the data
   folder, checksums of the bundle. Nothing is changed when it fails.
2. Load the image and compare its layers with the manifest.
3. Self-test in a throw-away container without network: import, rename, save, reopen, compare.
4. The first time with a login: ask for the password of the page. It is stored as a hash.
5. Snapshot of the data; the new version has to open every saved project of that copy. Steps of a timeline
   that it cannot rebuild are listed as warnings. The snapshot is kept until the next update. The update is
   recorded before the new version starts, so `rollback` finds the version from before also when the tool was
   cut off. Then start and wait until the container is healthy. The commit and the image of the running container are compared with the
   bundle.
6. When that does not start, the version that ran before is started again with its address, port and login, also
   when only one of these was to change. Only a first installation is taken down.
7. Report whether watched addresses and other permanent containers are as before.

Save open projects first: an update, a rollback and `set-password` restart the server. Unsaved
changes are copied and offered again. After an update from `8e521ff` too, which drops the copy of a fit or an import
when it is only restarted (CAD-329).

Only one run of the tool works at a time. One that finds the installation changed since it started stops before it
changes anything.

Running it again with the same bundle keeps the container and the data; it only takes another snapshot. Another
build of the installed commit is refused, because its image would replace the one to go back to.

## Prepared M5 and M6 update

Use the reviewed, combined Web commit and its full build from the installed version. Since the
evening of 26 December 2026 that is RC2, `b5192ff`. `status` tells; `ship --apply` refuses a build that was rehearsed from another one.
Run `deploy/web/remote gmk ship "$job" "$sha"` first. Add `--prepare` to keep a private
copy under the operator's home directory on GMK. Both commands leave staging untouched.
The preparation prints the installer checksum and a single operator command for that copy.
`install --apply` updates the application only. `install --all` then also installs [HTTPS](https.md) and the
[scheduled backups](automated-backup.md), each as described there, and stops at the first failure. Every step
can be repeated on its own (`--https`, `--backups`). `--verify` checks the files and changes nothing.
The package survives lab cleanup. Keep it private and retain the independent release receipt.

Schedule a quiet window. Everyone saves and closes their tabs and stops submitting work.
Keep a separate copy of irreplaceable solver jobs. Confirm the configured off-host restic
target and the separately stored key. Avoid another deployment until this one finishes.
Run from a persistent terminal with interactive sudo.

The installer checks the package, exact previous commit, API readiness, unsaved count,
solver and queue. It takes a fresh backup and restores **that snapshot ID** into a new
folder. It opens the saved projects in the installed engine. It rechecks the installation,
verifies a copy with the new engine and checks for new work before switching images.
It preserves the address, login and solver settings. These are point-in-time checks.
Do not reopen tabs until the operator has checked the result.

On success confirm the commit, previous version, image and solver health, then reload
the application. Check the existing run inventory and make a disposable smoke-test project.
After an interruption run the same `install` command again. It asks `check` whether the recorded version
really runs, and finishes an update that was cut off before it goes on. If that fails too, look at `status`:
the new image may already be running. Use the installed candidate tool for rollback. M4 must open M5/M6 variants
read-only. Keep the saved revisions and solver job directory in place for the return.
Review every reported discrepancy. The command never opts into `--accept-parts`.

## Update to M5, step by step

The person at the server does this; nobody else may restart staging. `<new>` is the audited commit,
`<job>` its passed `build` with the installed version as `--previous`, `<old>` the installed commit.

1. Ask everybody to save and to close their tabs. Run the commands in `tmux`, so a lost connection does not
   end them.
2. Back up and prove the backup. This is not optional: snapshots lie on the same disk. Versions before
   this one left no tool on the server, so take the one of the installed version from Git once more:

   ```bash
   git show <old>:deploy/web/aerocad_release.py | ssh <server> 'cat > aerocad-backup.py'
   ssh -t <server> 'sudo python3 -I aerocad-backup.py backup && sudo python3 -I aerocad-backup.py restore-check'
   ```
3. `deploy/web/remote gmk ship <job> <new>` and compare the commit and the version that the update was
   rehearsed from. It refuses `--apply` when staging runs another one.
4. `deploy/web/remote gmk ship <job> <new> --apply`.
5. `sudo python3 -I /srv/apps/aerocad-staging/releases/<new>/aerocad_release.py status`: `commit` and
   `imageCommit` are both `<new>`, `health` is `healthy`.
6. Reload every open tab. Open a project from before the update, look at it, and save a copy of a test
   project. Do not change projects of others for the test.

To go back: everybody saves, then
`sudo python3 -I /srv/apps/aerocad-staging/releases/<new>/aerocad_release.py rollback`, `status`, and every tab is
loaded again. What M4 does with a project that was saved by M5:

- Projects with several variants open; M4 shows the active one and keeps the others.
- Lips, fins and trims show their saved shape. When only some outlines were chosen (`points`), M4 refuses to edit
  the step, and would use **all** outlines if it has to compute it again, for example after an edit of the
  sketch. Do not edit such steps before M5 is back.
- Names and visibility that belong to one variant (`display`, CAD-441) mean nothing to M4 and to `fb476d1`: they show
  those of the active variant. A project that they **save** loses them for the other variants; the parts themselves stay.
- The file of a saved revision is never changed, so M5 finds it as it was.
- A lip, fin or trim that lost its outline fails in M5, but M4 builds it from all outlines and finds more
  parts than were saved. The rollback then stops and names the projects. Look at them; repair the step, or
  go back all the same with `rollback --accept-parts`. Damaged files and projects that do not open still stop it.

After an update that was cut off, run `status`. Then either repeat the update, which returns to `<old>` when
`<new>` does not start, or run `rollback`.

## Other commands

The tool is kept with each installed version, so it is there after `remote ship` has deleted its bundle.
On the server, with the installed commit (versions before 2026-12-25 have no copy; use the newest one that has):

```bash
sudo python3 -I /srv/apps/aerocad-staging/releases/<commit>/aerocad_release.py <command>
```

| Command | Effect |
|---|---|
| `preflight <bundle>` | Only the checks |
| `status` | Commit, image, health, restarts, snapshots, last actions as JSON |
| `update <bundle> --previous <SHA>` | Guarded update with backup, verified restore by ID and post-start checks |
| `backup` | Snapshot, store in restic, verify the returned ID and report that full ID |
| `restore-check [--snapshot <ID>]` | Restore and verify that snapshot, defaulting to the latest staging backup, in a **new** folder. Open every saved project in the engine. After a failure the folder stays in `checks/` |
| `restore --snapshot <ID> [--repository … --rclone-config …]` | Put that backup in the place of the present projects and simulations. What was there is kept in `replaced/`. See [Bring a backup back](automated-backup.md#bring-a-backup-back) |
| `rollback` | Snapshot, let the previous version open every saved project of that copy, then start it. A second rollback returns. `--accept-parts` goes back although projects open there with another number of parts |
| `set-password` | Change the password of the page and log every browser out |

The first backup names the target: `backup --repository rclone:<remote>:<folder> --rclone-config <file>`. The
repository gets a key of its own in `config/restic.key`. **Keep a copy of that key elsewhere**, without it the
backups cannot be read. When the first backup is interrupted, run it again: it goes on with the repository it made, and
refuses one that this key does not open. For daily backups and weekly restore checks, install the
[optional systemd timers](automated-backup.md) separately.

## Folders on the server

| Path in `/srv/apps/aerocad-staging` | Content |
|---|---|
| `data/` | Catalogue, saved revisions, uploads. Owner 10001, marker `.aerocad-data` |
| `data/autosave/` | Copies of unsaved changes, one per open project and those not decided about. In snapshots and backups as they are at that moment |
| `jobs/` | Simulations, shared with the solver. Those that have ended are in snapshots and backups, without `processor*/` |
| `solver/` | The script of the solver, one folder per version |
| `config/` | Password hash, backup target and key |
| `releases/<commit>/` | Compose file, manifest and release tool of installed versions, the last three |
| `snapshots/` | The one from before the last update and the last three others. Saved files are hard links, so they cost no space and are **no** backup |
| `replaced/<time>/` | What a `restore` took out of use. Nothing removes it; delete it by hand |
| `state.json` | Current and previous version, history |

A snapshot, and so every backup, also holds the empty folders of projects that were never saved. The check of a copy
reports missing or changed files, projects that do not open, and a last save the catalogue does not know.

A missing marker stops the start: an unmounted disk must not look like an empty installation.

## Going back

`rollback` refuses when the older version cannot read the present data. Then:

1. Restore the backup from before the update into a new folder: `restic restore <id> --target <new folder>`.
2. Check it: run `python -m aerocad_server.verify` of the old image on that folder.
3. Decide which data to keep. With the older version installed, `restore --snapshot <id>` puts that backup in place and
   keeps the present data in `replaced/`.

## Limits of the container

Read-only file system, user 10001, no capabilities, no Docker socket, 8 GB of memory, 4 CPUs, 512 processes,
logs of 3 × 10 MB. Every worker is limited to 6 GB and is the first to end when memory runs out.

## Settings

| Variable | Default | Meaning |
|---|---|---|
| `AEROCAD_ORIGINS` | localhost and 127.0.0.1 on 8796 | Addresses the browser may use, separated by commas |
| `AEROCAD_DATA`, `AEROCAD_WORKER`, `AEROCAD_WEB` | `/data`, `/app/bin/aerocad-worker`, `/app/web` | Paths |
| `AEROCAD_LOGIN` | 1 | 0 works without a password |
| `AEROCAD_PASSWORD_FILE` | none, required with a login | Password hash |
| `AEROCAD_BIND`, `AEROCAD_PORT` | `127.0.0.1`, `8796` | Listening address |
| `AEROCAD_MAX_UPLOAD`, `AEROCAD_MIN_FREE` | 2 GiB, 2 GiB | Upload limit, free space that is never used |
| `AEROCAD_MAX_WORKERS`, `AEROCAD_WORKER_MEMORY` | 4, 6 GiB | Open projects, memory of each |
| `AEROCAD_JOBS` | none in a plain start, `/jobs` in the container | Folder shared with the solver; without it there are no simulations |
| `AEROCAD_SOLVER_PROCESSES` | 4 | OpenFOAM processes of a run |
| `AEROCAD_AUTOSAVE` | 50 | Seconds until unsaved changes are copied; 0 copies only when the server stops |
| `AEROCAD_COMMAND_TIMEOUT`, `AEROCAD_KEEP_REVISIONS` | 600 s, 20 | Longest operation, saves kept per project |
| `AEROCAD_REQUIRE_MARKER` | 1 | Refuse a data folder without the marker |

## What has been checked

`server/tests/test_release.py` runs with every change: failed updates and changes of settings, going back, snapshots
of a running server, the first save on a restored copy. Docker is a stand-in there; the engine is real.

2026-12-23 on the server: preflight, first installation, update, self-test in the image, the other services unchanged.
In the browser, with a scan of 3.2 million triangles: import, preview, rename, undo, redo, verified save (1.8 s) and
reopening in a new browser, 60 frames per second. The server sends the whole mesh (58 MB) in 0.1 to 0.5 s; over a VPN
with 0.5 MB/s the first picture takes 10 to 13 s and full detail about two minutes. These are figures from before the
[mesh buffers were compressed](client.md#loading-time).

2026-12-24 on the server, from `0aa162b` to `8e521ff`: all 5 saved projects opened in the new version before it was
started, 12 other containers untouched, the application restarted during a simulation (see [Solver](solver.md)). In a new test project with a model of the
repository: import and surface fit as background tasks, verified save.

Later that day, from `8e521ff` to `90c43dc`: all 6 saved projects opened before the start and 12 other containers
untouched. A backup of these projects, one with a scan of 3.2 million triangles, was stored on another device, checked,
restored into a new folder and opened there.

Not checked on the server: a crash while somebody works, and a rollback.

2026-12-23, in a local Linux virtual machine (arm64, the amd64 image emulated):

- install, repeat, update, rollback and return, with another container that was not touched;
- refusals: port or container name taken, incomplete bundle, missing marker, older data format, two runs at once;
- a version that does not become healthy: the previous one runs again;
- copying and installing over SSH with `ship`, and a backup through rclone;
- backup to a local restic repository, restore into a new folder, a damaged saved file and a damaged repository
  are both found;
- all browser tests against the installed container, including a restart, a killed container and a killed worker.

A scan of 3.2 million triangles needed at most 0.8 GB of memory in the container.

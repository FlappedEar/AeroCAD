# AeroCAD Web scheduled backups and recovery

This is an optional installation for the existing staging service. It does not configure a target,
initialise restic, start the application, switch images or restart Compose. Keep a separate, tested
copy of the restic key, repository ID, NAS access details and a compatible release bundle off the host.
Losing the only key can make every snapshot unreadable.

## What runs

All times use the server's local clock. The defaults leave two hours after the other services' 03:15
start. Verify their actual duration and the host time zone before enabling the timers. The release
lock coordinates AeroCAD only. It cannot prevent unrelated NAS traffic.

| Timer | Schedule | Success condition |
| --- | --- | --- |
| `aerocad-backup.timer` | Daily 05:15 | Take the release tool's consistent SQLite and file snapshot, upload, run `restic check --read-data-subset 10%` and find the exact new snapshot ID |
| `aerocad-restore-check.timer` | Sunday 07:15 | Restore the newest staging snapshot by full ID with `--verify`, check it in the installed engine, then remove only this successful drill |
| `aerocad-backup-status.timer` | Hourly at :45 | A successful backup at most 36 hours old and a successful drill at most 8 days old, with no newer failed or incomplete attempt |

Persistent timers catch up after downtime. The daily recovery point target is 24 hours when runs
succeed. The alert threshold allows 12 hours of delay. Recovery time depends on repository size,
network throughput and project opening time. Measure it with the weekly drill.
The 10% sample does not provide complete repository coverage.

The backup includes the catalogue, all referenced saved revisions and uploads, empty project folders,
the data marker, the simulations that have ended (`jobs/`), the last copies of unsaved work (`autosave/`)
and `release.json` with the commit, the settings and the counts. It keeps the release tool's host and tag
`aerocad-staging`.
The consistent copy uses hard links on the data filesystem in a private scratch tree so the release
tool's normal rotation cannot remove existing local rollback snapshots. A change saved after the
SQLite copy waits for the next run. A simulation that waits or runs is left out and named under
`unfinished` in `release.json`: the solver still writes it. The next backup takes it when it has ended.
See [data and capacity](#data-and-capacity) for the sizes and what stays outside.

## Install or update

Use a separately authorised maintenance window. Enabling a persistent timer can start a missed job.
The [manual setup](deployment.md#other-commands) must already have succeeded. Confirm that
`/srv/apps/aerocad-staging/config/backup.json` identifies the intended dedicated repository and
contains its full ID, and that the nonempty `restic.key` is readable only by root. Resolve first setup
separately with the release tool containing the CAD-330 fix. The scheduler never supplies
`--repository` or creates a key. Verify the mount, data marker and a compatible installed image.

Requirements on Ubuntu 24.04 include systemd, Python 3.12, Docker, restic and rclone in
`/usr/bin` or `/bin`. The staging root, snapshot and check directories, backup configuration, key,
rclone configuration and their parents must be root-owned, without symlinks or group/other write
permission. Keep the rclone configuration in a permanent protected location outside temporary
directories. Check any external helpers it references. Do not change ownership of the app's
`data/` or `jobs/`. A failed trust check requires a separate operator review of the installation.

From the development clone, package the exact reviewed revision, including its release helper.
Use a trusted channel to transfer the tar file and verify its SHA-256 against the independently
recorded value. The installer is separate from the application bundle.

```bash
revision=$(git rev-parse HEAD)
git archive --format=tar -o "backup-$revision.tar" "$revision" deploy/web/backup deploy/web/aerocad_release.py
shasum -a 256 "backup-$revision.tar"
```

On the server, as root, place the verified archive at `/root/backup.tar`. Extract into a fresh
private directory. Never execute a privileged installer or service from a checkout or upload folder.

```bash
set -eu
src=$(mktemp -d /root/aerocad-backup.XXXXXXXX)
umask 077
tar --no-same-permissions --no-same-owner -xf /root/backup.tar -C "$src"
cd "$src/deploy/web/backup"
systemd-analyze verify ./aerocad-backup@backup.service ./*.timer
/usr/bin/python3 -I -S -B install.py install
systemctl list-timers 'aerocad-*'
```

Repeat with the reviewed archive after release-tool changes. Keep the extracted directory for
removal. The installer replaces only managed files under `/usr/local/lib/aerocad-backup` and
`/etc/systemd/system`, reloads unit definitions and enables the three timers. Running jobs must
finish first. Services use the installed copies with isolated Python, a fixed PATH and private
temporary storage. Root is needed for the key, file ownership and Docker. Docker access remains
privileged despite the service's filesystem restrictions.

After installation, in the authorised window, establish both success records. Check the first
command's journal before proceeding. A timer may already have run it.

```bash
systemctl start aerocad-backup@backup.service
systemctl start aerocad-backup@restore-check.service
/usr/bin/python3 -I -S -B /usr/local/lib/aerocad-backup/automated_backup.py status
journalctl -u 'aerocad-backup@*.service' --since '2 days ago' -o cat
```

To remove automation, run `/usr/bin/python3 -I -S -B install.py uninstall` from the protected source
directory. This stops and disables only the three timers. If a job is still active, let it finish
and repeat. Repeating removal is safe. Staging data, configuration, receipts, failed drills,
journals and the repository remain in place.

## Monitoring and failure handling

Each command emits one JSON result to stdout. Systemd sends it to journald. The local
`status` command works without NAS access. It returns 0 only for a healthy pair of records.
Check `ok`, then `backup` and `restore-check` separately. Each shows `result`, `health`,
`ageSeconds`, `limitSeconds` and `lastSuccess` with snapshot ID, snapshot time, repository ID,
bytes, installed commit and completion time. Backup age starts at snapshot time. Drill age starts
at successful completion. A changed repository ID, a future timestamp or a missing record fails
the check. Until both jobs succeed the status remains unhealthy. Manual release-tool runs do not
create scheduler receipts. A local status check cannot prove the NAS is currently reachable.

Each job atomically records its attempt in `/var/lib/aerocad-backup/` before using restic. If the
process dies, `incomplete` remains. It can also indicate a run still in progress. Check the service
state. Use the journal for lock contention or failure to write a receipt. The previous success
survives a failed operation. When known, `attemptedSnapshotId` identifies the failed snapshot.
JSON includes a phase and error code without raw command output,
credentials or project names. Monitor failed systemd units and missing timer runs externally.
This package does not send notifications.

| Symptom | Action |
| --- | --- |
| `release_busy` | An update, rollback or another run holds the release lock, or the installed state changed while starting. Wait for it. Never break the lock. |
| `configuration_failed` | Check ownership, paths, key, configured repository ID, installation and data marker. Never reinitialise a missing target. |
| `repository_failed`, `timeout` or `upload_failed` | Check NAS reachability, authentication, ID, locks, quota and logs. A repository open failure or timeout and a busy release return 75. The scheduled command makes up to three attempts with a 15-minute pause between them. The release lock is free during each pause. Manual commands run once. |
| `insufficient_space` | Check free space and inodes on staging, temporary storage and NAS. Local checks reserve 2 GiB beyond the catalogue, and 6 GiB beyond the estimated restore size, because the solver takes no run below 5 GiB. Concurrent writes, WAL growth and cache use can still exhaust space. Inspect failed drills before making room. |
| `repository_check_failed` | An uploaded snapshot may exist. It earns no successful backup receipt. Investigate with a read-only check before relying on it. |
| `restore_failed`, `image_failed` or `verification_failed` | Compare the release image and manifest, then examine the isolated `checks/weekly-*` directory if created. Record the failure and try a known good ID in another empty directory. Never point a drill at live data. |

Each timer starts one service with automatic restarts and start rate limits disabled.
The hourly check runs once even on stale receipts. It can also run manually between ticks.
Only scheduled backup and restore checks retry a busy lock or a failed repository open.
An upload or restore timeout stops immediately because it can leave partial work.
A one-hour repository timeout on every attempt ends after 3 h 30 min including both pauses.

Other handled failures return 1. Each restic subprocess has a one-hour timeout and systemd limits
the whole invocation, pauses included, to four hours. Unexpected termination can leave scratch directories or a repository lock.
Confirm all writers are gone before operator intervention. No automatic unlock, repair or pruning runs.

## Retention preview

```bash
/usr/bin/python3 -I -S -B /usr/local/lib/aerocad-backup/automated_backup.py retention-dry-run
```

This is the only retention action. It always runs `forget --dry-run` with both host and tag filters,
grouping by host because snapshot paths vary. It proposes 7 daily, 4 weekly and 12 monthly points.
Read `keep` and the full IDs in `wouldRemove`. Restic can retain extra boundary points.
There is no timer, apply option or prune command. Space use will keep growing with unique data.

## Bring a backup back

The release tool puts a backup in the place of the present data. It needs a full snapshot ID, from the output of
`backup`, a scheduler receipt or `restic snapshots`:

```bash
sudo python3 -I ./aerocad_release.py restore --snapshot '<full snapshot ID>'
```

1. It refuses while a simulation runs. Cancel it or wait.
2. It checks that the disk has room for the backup and 6 GiB more, restores into a new folder with `--verify`, and lets
   the installed engine open every project, every copy of unsaved work and every simulation result. The page works
   meanwhile, and nothing has changed up to here.
3. It stops the application and the solver, moves the present `data/` and `jobs/` to `replaced/<time>/`, puts the
   restored folders in their place, and starts again.
4. If that does not start, the data from before comes back at once. When the command is cut off, repeat it: it first puts
   the data from before back and starts the page. Until then every other command stops with a message.

A backup made before simulations were part of it replaces only `data/`. The present simulations stay.

Nothing is deleted and backups are never merged: what was made after the backup is only in `replaced/<time>/`. Remove
that folder by hand when nobody misses anything. The folder takes no part in backups.

### After the loss of the server

1. Install the same release or a newer one with `deploy-staging` ([deployment](deployment.md)), with its address, login
   and solver choice. `release.json` in the backup names the commit and those settings.
2. Copy the escrowed key to `/srv/apps/aerocad-staging/config/restic.key`, owned by root with mode 0600.
3. Run `restore` with the repository as well. It never makes a repository or a key: a mistyped path or a missing key
   stops it. It compares nothing with an earlier ID, because there is none here: check the printed ID against the
   escrowed one.

```bash
sudo python3 -I ./aerocad_release.py restore --snapshot '<full snapshot ID>' \
  --repository '<repository from escrow>' --rclone-config /root/recovery/rclone.conf
```

4. Set the login password again, check a project and a simulation in the browser, make a new backup and install the
   timers and, if used, [HTTPS](https.md).

To look at a backup without touching the installation, use `restore-check --snapshot '<full snapshot ID>'`. For a
repository that this tool refuses, work on a separate machine: `restic restore` into an empty folder, then
`python -m aerocad_server.verify /copy` in the release image without network and with the copy mounted read-only.

## Data and capacity

| Data | In the backup | Size |
| --- | --- | --- |
| Saved projects, uploads, catalogue | Yes | An upload is stored once. Every save adds what restic finds new in it |
| Simulations that have ended | Yes: request, case, mesh, last fields, logs and forces. Without `processor*/`, the solver's own copy of the same fields per process | On disk, with `processor*/`, small bodies took 26 MB coarse, 61 MB medium and 803 MB fine; without it the medium run is 35 MB. Results never change, so each is uploaded once |
| Simulations that wait or run | No, named in `release.json` | The next backup takes them |
| Unsaved work | Yes, as the server copied it last | One project file for each project with unsaved changes |
| Address, port, login choice, solver choice | Yes, in `release.json` | |
| Passwords, restic key, rclone configuration | **No.** Keep them outside the server | |
| Mouse and view choices of a browser | No, they are in the browser | |
| The certificate authority of [HTTPS](https.md) | No. A new installation makes a new one | |

Local snapshots are hard links, so they add nothing for uploads, saves or simulations as long as the originals exist.
A restore needs the full size of the backup on the staging disk, and the data from before stays until somebody
removes it. Thirty fine runs of the size above need at most 24 GB on the NAS before compression.
The NAS retention is not changed by any of this: nothing is ever forgotten or pruned, so watch its free space.
A second independent offline copy protects against losing both server and NAS.

## Isolated verification

With a [headless worker](../building.md#without-qt-engine-aerocad-cmd-aerocad-worker), server test
dependencies, restic and rclone installed, run `cd server && python -m pytest -q tests/test_automated_backup.py`.
The tests use disposable local repositories, including an rclone local backend, the real worker
and a Docker stand-in. They never use the installed target. CI and the Docker check stage provide
both binaries. Run the systemd verification command above separately on Ubuntu.

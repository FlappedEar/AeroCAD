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
the data marker and `release.json`. It keeps the release tool's host and tag `aerocad-staging`.
The consistent copy uses hard links on the data filesystem in a private scratch tree so the release
tool's normal rotation cannot remove existing local rollback snapshots. A change saved after the
SQLite copy waits for the next run. See [additional data](#additional-data-and-capacity) for exclusions.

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
| `insufficient_space` | Check free space and inodes on staging, temporary storage and NAS. Local checks reserve 2 GiB beyond the catalogue or estimated restore size. Concurrent writes, WAL growth and cache use can still exhaust space. Inspect failed drills before making room. |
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

## Disaster recovery

1. Stop promotion. Preserve the affected data, failed checks and logs. Work on a separate recovery
   host with private storage and no live service mounts. Obtain the escrowed key, known repository
   ID, rclone credentials and compatible image and manifest. A backup may predate the current
   project or catalogue format.
2. In a root shell, set the three variables below from protected recovery material. Compare the ID
   from `cat config` with the independently recorded ID. Choose a full snapshot ID from the last
   successful drill or a later checked backup. Record the expected recovery point and available
   space. If the ID or contents differ, stop.
3. Restore only into a new empty directory. The commands below assume the offline image has
   already been checked against its release manifest. Set `IMAGE` to its immutable local image ID.

```bash
set -eu
umask 077
export RESTIC_REPOSITORY='<dedicated repository from escrow>'
export RESTIC_PASSWORD_FILE=/root/recovery/restic.key
export RCLONE_CONFIG=/root/recovery/rclone.conf
restic cat config
restic snapshots --host aerocad-staging --tag aerocad-staging
# Continue only after verifying the ID and selecting the recovery point.
ID='<full snapshot ID>'
IMAGE='sha256:<verified image ID>'
restic stats --mode restore-size "$ID"
df -h /srv/recovery
copy=$(mktemp -d /srv/recovery/aerocad.XXXXXXXX)
restic restore "$ID" --target "$copy" --verify
test -f "$copy/.aerocad-data"
test -z "$(find "$copy" -type l -print -quit)"
cat "$copy/release.json"
chown -R --no-dereference 10001:10001 "$copy"
docker run --rm --pull=never --network none --read-only --cap-drop ALL \
  --security-opt no-new-privileges --tmpfs /tmp:size=1g,mode=1777 \
  --mount "type=bind,source=$copy,target=/copy,readonly" \
  "$IMAGE" python -m aerocad_server.verify /copy
```

4. Require exit 0 and `ok: true`. The verifier checks SQLite integrity, every referenced file's hash
   and the latest saved revision of each project in the engine. A project with no save has nothing
   to open. Compare project and file counts with expectations. On failure retain evidence and
   repeat with an older ID or another compatible release.
5. On a separate writable copy, start an isolated test installation without the solver, recreate
   access settings and check login, geometry, save and reopen after a restart. Confirm how much
   work would be lost and obtain cutover authorisation. Only then drain writes, preserve the
   original directory, switch to a verified replacement and check readiness, image and projects.
   If verification fails, isolate the replacement and return to the preserved compatible
   installation. Never merge catalogues or overwrite a live data directory during recovery.
   Re-establish the timers and rehearse a new backup after recovery.

## Additional data and capacity

These recommendations do not extend the current snapshot format. Estimates use decimal MB/GB
before compression or deduplication. No private project data or NAS inventory is needed.

| Data | Current scope and recommendation | Example incremental budget |
| --- | --- | --- |
| CFD | `jobs/` is excluded. Archive completed run inputs, request, geometry digest, image/version, final solver report, force traces and summaries as one immutable set. Opt in to full fields for accepted A/B studies or expensive runs. Exclude active cases, queues, heartbeats, locks and cancellation markers. Restore as read-only history so nothing is requeued. | [Measured small case](solver.md#what-has-been-checked) at 17/66/803 MB per coarse/medium/fine run. Thirty new fine runs add about 24.1 GB. Ten full fine A/B pairs add about 16.1 GB. Budget compact records from measured trace sizes separately. |
| Settings | Project data in saved revisions is covered. Host settings, credentials and browser-local navigation preferences are outside the snapshot. Export a small allowlist of non-secret settings and release identifiers on change. Escrow secrets separately, recreate login and check bind addresses before access. Never put the only key in its own repository. | At an assumed 100 KB per changed configuration, 30 versions add 3 MB. Image bundles and secret escrow require separate space. |
| Unsaved work | `data/autosave/` is excluded. Offer opt-in, short-lived recovery archives of complete published copies, with project ID, revision and timestamp. Coordinate with the gateway during file replacement and discard. Keep separate from committed saves and require explicit recovery. A nightly copy misses intraday edits. | At an assumed 150 MB per changed archive, 5 projects once daily for 7 days add 5.25 GB. Capturing 24 versions daily would add 126 GB in the same week. |

Keep the default focused on saved data. Prioritise settings and compact CFD records, then measure
copy churn before enabling any extra tier. With deletion disabled, a seven-day example describes
growth over seven days, not a storage cap. Budget the initial protected data plus unique additions,
repository overhead and a safety margin on the NAS. Measure representative increments before
approving retention. Keep local headroom for a full restore, any failed drills, scratch and the
2 GiB reserve. A second independent offline copy protects against losing both server and NAS.

## Isolated verification

With a [headless worker](../building.md#without-qt-engine-aerocad-cmd-aerocad-worker), server test
dependencies, restic and rclone installed, run `cd server && python -m pytest -q tests/test_automated_backup.py`.
The tests use disposable local repositories, including an rclone local backend, the real worker
and a Docker stand-in. They never use the installed target. CI and the Docker check stage provide
both binaries. Run the systemd verification command above separately on Ubuntu.

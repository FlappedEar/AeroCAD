# AeroCAD Web M5 and M6 RC3

## Scope and decision

**GO for an update of staging from RC2 by Arek**, with HTTPS and the scheduled backups as separate steps of the
same package. **NO-GO for main, production, absolute CFD approval or an automated ranking of variants.**

RC3 is `09a06cb81019743669c92d51754e08b0e791c47f` on `claude/CAD-307-rc3`. It starts from [RC2](m5-m6-rc2.md) (`b5192ff`, documentation `2e55468`), which
staging has run since the evening of 26 December 2026. It holds fixes for what a review and an acceptance of RC2 in a
real browser found, HTTPS (CAD-454), and backups with simulations and a restore (CAD-333). The solver, its settings and
the numerical checks are those of RC2.

Claude wrote RC3 and tested it. Another agent has not reviewed it yet: CAD-333, CAD-386, CAD-418, CAD-431 and CAD-454
stay in *Pending AI* until then.

## What changed since RC2

| Area | Change | Issue |
|---|---|---|
| Export | A variant whose name starts with the separator no longer gives its file the name of another one | CAD-431 |
| Holes | A hole made by a click stays on its face when an earlier dimension moves that face. If the face is gone, the step fails with a message | CAD-418 |
| Picked faces and edges | The place that was clicked still wins when the body grows somewhere else | CAD-418 |
| Big scans | Without a graphics card a big scan is drawn with a lighter mesh while the view moves. *Show less detail* leads back from full detail | CAD-386 |
| Fins | All fins of a step and all tries of a root fillet share one search index of the scan | CAD-457 |
| Scan after undo | Undo no longer loads an unchanged scan again. A fit, a hidden fin and a lost sketch explain themselves | CAD-307 |
| Keyboard | The variant controls keep the focus after a switch | CAD-307 |
| Backups | Ended simulations and unsaved copies are part of a backup. `restore` brings back a whole installation and keeps what it replaces | CAD-333 |
| HTTPS | A small proxy with an own CA that can vouch for one address only. See [HTTPS](https.md) | CAD-454 |
| Package | `install --all` updates, sets up HTTPS and the backup timers, and stops at the first failure. Run again, it finishes an update that was cut off | CAD-307 |

## Review

Claude read the changes of Codex from `17848f5` to `b5192ff`, the integration of M5 with the physics branch and the ten
fixes of #322 (CAD-360 to CAD-365 and CAD-367 to CAD-370). One defect was confirmed there: the name of an
exported file in CAD-431. A second reading of RC3 itself, without the author's notes, found nine defects, eight of them in
the tools for restore and HTTPS. All were fixed before the builds below. The complete gateway tests then found one more: the
gateway refused an edit of a hole that sends back the parameters it had read. A partial selection of tests had missed it.

A third reading, limited to the scripts that run as root, found one more serious defect in the prepared package of `0c724bc`:
after an update that was cut off, a repeated `install --all` took the new version for installed and ended without an error
while the old one could still run. `install` now asks the running installation and finishes the update first.

These jobs count for nothing here. Each led to a new commit and a new run of everything:

| Job | Commit | Why it was dropped |
|---|---|---|
| `20261226T214345-1abeba3d93` | `0b9d37a` | The lab did not wait for the container that it had restarted for the HTTPS trial |
| `20261226T220041-fc9ed4adef` | `45d6c29` | A test still expected the former contents of the package |
| `20261226T220228-0be6330dbb` | `a90da20` | The rehearsal of `restore` left four unsaved projects open, which is the limit |
| `20261226T222348-14ca148278` | `0c724bc` | Passed, replaced because of the defect above |
| `20261226T224952-25c73385e0` | `971a1cd` | The new cut-off rehearsal does not fit an update from M4 |

## Release receipt

All of it ran on GMK on this one commit. The [sanitised receipts](m5-m6-rc3.json) hold times, resources and checksums.

| Job | Contents | Result |
|---|---|---|
| `20261226T225530-7c2c372f5c` | Full build with the update from RC2 | 16 of 16 stages |
| `20261226T225531-c50e0230f2` | Migration from M4 | 11 of 11 stages |
| `20261226T225532-c70b907c7c` | Checks of forces and moments | 257 assertions, 18 tests |
| `20261226T231701-28b5540724` | Report of the reference cases | passed |

The full build ran 626 native tests, 47 worker cases with 1959 assertions, 155 browser tests (2 skipped), 276 gateway
tests, the box and Ahmed controls and 2 browser runs with the installed OpenFOAM. It took 18 minutes, at most 14.0 GiB
of memory and 2.4 GiB of disk.

A first attempt at the last job, `20261226T225533-a321b5217b`, never started: the lab had less than 22 GiB free. Its own build
cache was trimmed as [described](remote.md); nothing else was removed.

| Artifact | SHA-256 |
|---|---|
| Image | `f84dbe4d11324fceea586b2a3b19af0ad39f9a5a920f5cd42759010ab011b809` |
| Manifest | `65b7f383920b209aa19622813c17a37c22eb48ef2bde2e77c5a2417a690a4caf` |
| `SHA256SUMS` of the prepared package | `e4eb512bd1ffe38dec0efebb2ca18b08f1c2708a7e377beca16d9814415ace7d` |

Not run by anybody yet: the systemd timers, the real backup target and the real `sudo` on the server. The tests put
stand-ins in their place.

### Reproduction

```sh
lab=deploy/web/remote
sha=09a06cb81019743669c92d51754e08b0e791c47f
"$lab" gmk build "$sha" --jobs 4 --previous b5192ffb94d5e2ed449b676a3124dbcbaafe3c86
"$lab" gmk migration "$sha" --jobs 4 --previous 4ed31f87c5cb7c08b9a4ac7da654e91d894b55e4
"$lab" gmk study "$sha" --series load-checks
"$lab" gmk study "$sha" --series physics-report
"$lab" gmk ship 20261226T225530-7c2c372f5c "$sha"
```

## Acceptance in a browser

Chrome 159 on a Mac (M2 Pro, 1600 × 900 at two pixels per point) over the VPN, with an isolated copy of a private scan of
3,186,851 triangles. The run on RC2 covered import, checks, measuring, sections, fitting, sketches with constraints and
expressions, a lip, a splitter, fins, variants A to D, edits of earlier steps, reordering, undo, saving, reopening,
STL and STEP with their import, and the wind tunnel. The process works from end to end. No picture or measure of
that scan is part of this repository.

| Measured with a graphics card | Result |
|---|---:|
| First picture of the scan (373,820 triangles) | 3.6–3.8 s, 1.5 s from the cache |
| 1,356,995 triangles | 14–15 s |
| Full detail, 3,186,851 triangles, after that | 26.6 s |
| One frame while turning or zooming, 95th percentile | 16.8 ms |
| Selecting a part | 14–17 ms, at most 75 ms |
| Switching the variant | 0.07–0.27 s |
| Changing an earlier dimension | 0.9 s |
| Saving | 1.5–1.6 s |
| STL and STEP out and in again, difference in size | 0.0000 mm |

The Mac figures were taken on RC2 and on an early RC3, not on the final commit. The time to load is mostly the VPN.

| Turning without a graphics card (SwiftShader), median / 95th percentile | RC2 | RC3 |
|---|---:|---:|
| 460,800 triangles | 80 / 84 ms | 24 / 82 ms |
| 1,445,000 triangles | 117 / 180 ms | 24 / 81 ms |
| 2,976,800 triangles | 115 / 179 ms | 24 / 81 ms |

These two tables cannot be compared with each other.

## Recovery

The full build rehearses the way that the operator goes: RC2 with projects and solver histories, a backup, the check of
that exact backup, the update, a rollback and the return. New in RC3 is the loss of a project: a project with its runs is
deleted and `restore` brings it back while the replaced files are kept. An update is also killed while it replaces the
container, and then finished. The restore was done once more on an installation with a
copy of the private project, on an earlier commit of this branch.

**What is not backed up:** a simulation that waits or runs (the next backup takes it), the CA of HTTPS and the
application image, which the package holds.

## Wind tunnel

The box controls and the public Ahmed 25° case pass on this commit. The Ahmed body
gives Cd 0.462 and Cl 0.294 on the coarse mesh and Cd 0.321 and Cl 0.261 on the medium one: still a matter of the mesh.
Three coarse runs of the acceptance ended with warnings about their mesh, and the page said so. They are no
aerodynamic result. What [RC2](m5-m6-rc2.md#wind-tunnel) says about mesh dependence and the limits of comparisons holds
without change.

## Operator limits

1. Save everything, close the tabs, let running simulations end. The update refuses unsaved projects.
2. `install --apply` accepts RC2 as the only version to start from. Keep the terminal open to the end.
3. After an interruption run the same command again. A return to RC2 keeps all data. RC2 does not know the note about the
   face of a hole and drills at the point that was clicked, so do not save projects with holes from RC3 there.
4. HTTPS needs one confirmation on each computer. The script for the Mac asks; nobody else changes the trust settings.
5. Open: independent review by Codex, a real part, Safari and Firefox, touch, projects and runs cannot be deleted in the
   page (CAD-458), small gaps on a phone (CAD-459).

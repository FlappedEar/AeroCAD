# AeroCAD Web M5 and M6 RC2

## Scope and decision

**GO for a controlled staging trial by Arek from RC1.** The active staging server still
reported `fb476d145ad4a0891d3fac7b049063f85ae6267d` on 26 December 2026.
The install command was left with the operator. **NO-GO for normal Chrome downloads
over HTTP, main, production, absolute CFD approval or automated ranking.**

The release branch is `codex/CAD-307-m5-m6-rc2`. This report is maintained separately so that the
release branch can stay at the exact tested commit. Use the job and image in the receipt below.
The [workflow](deployment.md#prepared-m5-and-m6-update) requires a quiet window and operator approval.

## Review and reproductions

Codex reviewed the deltas from `7c08824` to [Claude's M5 completion](m5-completion.md)
(`2716cdcd34a2e95d34eae7fbb692355717fd8a27`) and the [CFD branch](m6-physics.md)
(`52aedc91b773f699de70a3b0001df28b016ac453`), then reviewed both sides of
[the integration](https://github.com/FlappedEar/AeroCAD/commit/17848f5b777e9589da65add22f47792f4b39239e).
The release controller keeps the guarded update independent of the CFD capability check.
RC1 uses its original run, the new Surface run and request replay. M4 uses the installed
historical migration suite. Both paths save A with a distinct B inactive, compare body mesh
bytes, and verify B after the return. The solver settings, numerical checks and report controls
from the physics branch survived integration. The additional variant tests in the merge exercise
new files. A separate RC1 fixture exposed a gap for older files.

| Finding | Evidence on the incoming revision | Correction |
|---|---|---|
| CAD-441, rapid switch | Full GMK build `20261226T180944-ed6fc019b7` stopped with 150 Chromium passes, two installed-only skips and one failure. B remained active. The server had accepted a visibility change while the tab was waiting for its reply. | Disable variant controls while local writes are pending. Keep the revision and session guards. The regression holds the HTTP reply after the commit. |
| CAD-441, first switch | GMK `20261226T182126-262a0012f2` saved an RC1 project with a visible scan and Body1. Renaming, recolouring and hiding in A before opening B also changed B. | Capture the shared settings when the project opens. A new import starts visible in other variants. Explicit per-variant settings still win. |
| CAD-431 | The same probe produced `Lip - Road - Track.stl` twice, from Lip in Road - Track and Lip - Road in Track. A literal name could also look like a numbered fallback. | Reserve the numbered form and number ambiguous separators. Exercise both downloads, sanitisation, mixed case and the 225-byte names from comment 14079. |
| CAD-444 | Only edge midpoints and triangle centres are sampled before repair. The panel presented the sample as a global bound. | Label the largest sampled deviation. The 0.1 mm limit applies to the mesher request. Keep the measured large-cylinder regression. |
| CAD-454 | Full Chrome on GMK `20261226T182147-47b9646a0c` received an HTTP response but blocked the download. | Warn about the limitation without recommending an exception. Normal delivery remains open. |
| CFD report | The first strict comparison `20261226T182059-db2cc1d7ae` stopped at drag.svg. The next comparison found exactly one missing final LF on five SVGs and one JSON file. The Markdown matched. | Emit each file with one final newline. No measurements or chart data changed. |

The initial M4 migration `20261226T181700-1154a5e45d`, load checks `20261226T181937-bef82a35fb`
and report replay `20261226T182026-8237c23fae` passed. The failed full build was never eligible
for packaging. The original scan trial `20261226T182231-4d403141b2` requested a visible scan in C
and then expected it hidden. The repeat changes visibility after creating D.

## Release receipt

- Application [b5192ffb94d5e2ed449b676a3124dbcbaafe3c86](https://github.com/FlappedEar/AeroCAD/commit/b5192ffb94d5e2ed449b676a3124dbcbaafe3c86)
- Image `sha256:bc0e590dbdf86d991d3c32000cc6856dc3535208794aced341d111df7d81b633`
- Manifest SHA-256 `e02cf3fd1704e69777694ec38246433442e751ba0646b6ec615d192b350df6f0`
- Image archive 212399075 bytes, SHA-256 `240e93dd94e910200eee192468344b1fe107ac6fcd5fe1293f51335e090bb613`
- Prepared installer SHA-256 `57d9e497bb0cd7bbff9bd63e194de83857e30f649fb116fc07c349e7ae7b2e89`
- [Machine-readable receipts, checks, measurements and backup IDs](m5-m6-rc2.json)

The official jobs ran sequentially under the same controller. Supplemental studies
also ran individually on the GMK lab queue, with separate QA code. Their receipts
identify the controller. Only the full job qualified for the dry promotion check
and the private installer. Both checked the three deployment files against the
release Git objects. Preparation also validated the copied archive, manifest and receipt.

| GMK job | Scope | Result |
|---|---|---|
| `20261226T182429-e11e5a39fd` | Full from RC1 | 13/13. 28 tool tests, 623 native, 47 worker (1,949 assertions), two raw-field controls, one Ahmed regression, 152 Chromium, two installed Chromium and 248 gateway. |
| `20261226T184142-7db4781d44` | M4 migration | 9/9. 13 focused browser cases plus five installed test executions across seed, upgrade, solver, rollback and return. |
| `20261226T184418-a5573708b8` | Load checks | 12 native cases (257 assertions) and 18 focused gateway cases. 22 deselected. |
| `20261226T184501-52dc3db279` | Physics replay | 96 stored records including repeats. Seven generated outputs. |
| `20261226T184524-c23108c182` | Independent probes | Seven byte comparisons, installed sensitivity, history, RC1 first switch and file names passed. |
| `20261226T184657-b9508a0482` | Full Chrome | Five UI scenarios passed. The sixth captured the HTTP download block. |
| `20261226T184722-baf868436a` | Traced shutdown and exports | 25 passed, 164 deselected. |
| `20261226T184820-d1c6484036` | Private copy | Fresh catalogue, two solver histories, copied job files and file exchange. |

The full temporary run skipped two installed-only tests. The focused run skipped one.
Their installed phases ran against actual Web and solver containers. Starlette issued
one TestClient deprecation in each gateway suite. Two preliminary Chrome scripts
(`20261226T184546-13aa17453c`, `20261226T184632-14f682cad6`) stopped on a second alert for missing WebGL and
on reading SVG as HTML. The repeat used ANGLE SwiftShader, the file-specific alert and
SVG text. Both earlier trials also recorded the blocked download.

Peak lab cgroup memory during the full run was 15,032,238,080 bytes, close to the
14 GiB limit. Peak recorded disk growth was 3,172,024,320 bytes. Keep the queue serial.

### Reproduction

From a clean checkout of the application commit, submit one job at a time. Review its final
receipt and remaining capacity before submitting the next. The promotion check takes only the
full RC1 build ID.

```sh
lab=deploy/web/remote
sha=b5192ffb94d5e2ed449b676a3124dbcbaafe3c86
"$lab" gmk status
"$lab" gmk build "$sha" --jobs 4 --previous fb476d145ad4a0891d3fac7b049063f85ae6267d
"$lab" gmk migration "$sha" --jobs 4 --previous 4ed31f87c5cb7c08b9a4ac7da654e91d894b55e4
"$lab" gmk study "$sha" --series load-checks
"$lab" gmk study "$sha" --series physics-report
"$lab" gmk ship 20261226T182429-e11e5a39fd "$sha"
```

## Model and file acceptance

| Ticket | Observation |
|---|---|
| CAD-431 | The gateway checked name collisions on actual downloads, cancellation while waiting, retention of a valid approval during preview and rejection after edits. Round trips include position, orientation and volume. The separate RC1 fixture now produces two distinct download names. |
| CAD-440 | With A visible, Delete on the scan listed the dependency in inactive B. Enter left both parts intact. Chromium also exercised deliberate removal and one undo. |
| CAD-441 | On an imported STEP plus a 20 mm cube, hide the import and rename the cube in B. A kept the import visible and the old name. B kept both edits. A legacy shared display also survived a first edit before switching. Imported names remain shared. |
| CAD-442 | Move B's timeline back one step. The comparison showed 1 → 0, then 0 → 1 when reversed. The native and browser suites covered order and renames. |
| CAD-443 | The geometry suite measured the worst individual outline, approximately half missing near (155, 65) mm, and an entirely unsupported narrow one. A large supported outline could no longer dilute the warning. |
| CAD-444 | Native tests covered 40 and 1,600 mm cylinders. The browser reported the largest sampled deviation. Use exact STEP where tessellation loss matters. |
| CAD-445 | Chromium cancelled a running check while other work remained usable. The gateway also tested cancellation and invalidation. |
| CAD-448 | Traced worker exit between and during requests, crash recovery, full-disk simulation and cancellation. The 25 selected cases passed with resource warnings and unraisable exceptions treated as errors. |
| CAD-453 | The 27-byte ASCII STL with no facets named the file once. The empty project accepted a valid import next. |
| CAD-454 | Chrome 159.0.8154.112 blocked a checked STL with an insecure connection message. HTTP 200 returned 684 bytes. Only an unconfirmed temporary download remained. |
| CAD-455 | The installed solver exercised fixed budgets and retained the old automatic policy for replay. See the [wind tunnel checks](#wind-tunnel). |
| CAD-456 | Isolating a 1,600 × 400 × 8 mm plate removed the scan measurement from the view. Measure showed *part hidden*. Exiting isolation restored the same label. |

The full Chrome trial used a new profile and an isolated, non-secure origin on GMK Linux with Xvfb.
Chrome used its ordinary download handling over CDP. The isolated test container ran Chrome with
the process sandbox disabled. No download override, exception or trust flag was used.

### Public browser evidence

[Delete dependency](../images/m5-m6-rc2/prompt.png) ·
[Hidden measurement](../images/m5-m6-rc2/hidden.png) ·
[Marker](../images/m5-m6-rc2/marker.png) ·
[Reverse](../images/m5-m6-rc2/reverse.png) ·
[Chrome download history](../images/m5-m6-rc2/download.png)

### Disposable scan trial

On an isolated copy of a 3,186,851-triangle scan the gateway produced 4,738 section
segments and selected 158 triangles. Smoothing finished with a reported maximum deviation
of 0.00433 mm. After undoing the fit, changing a sketch width from 26 to 30 mm regenerated
the lip. A stale rename returned HTTP 409. Two fins and a separate splitter completed D.

The two matched lip-only Medium runs used +Y at 20 m/s and 400 fixed steps. Both
passed the mesh and iteration checks but failed mass balance, residuals and lift
stationarity. The first also failed force stability and drag and side stationarity.
Continuity errors were 0.020867935 and 0.0010134169. The API retained histories and
returned no final forces or fields. Neither case supports a load comparison.

With the server stopped, the test copied and compared SHA-256 for 450 solver files.
A fresh process used only the copied job root. Both named histories reopened and
the scan was hidden in B and C, visible in A and D. The two lip names and colours
were distinct. Source bounds survived checked STEP and STL exchange into separate
projects. The maximum size difference was below 0.000001 mm for B STEP, 0.000024 mm
for B STL and 0.000022 mm for C STL at the recorded precision. Only STEP reopened
as exact CAD. These were API transfers. The full Chrome test covers normal delivery.

All projects were disposable. The temporary source copy was removed. No private scan,
solver files, project or screenshot accompany this report.

## Recovery

Each rehearsal configured a private disposable restic target, then made a fresh backup
inside the guarded update. The previous binary verified that exact snapshot in a clean
directory. The candidate also opened a copy before switching. The second verification
used the latest snapshot immediately after a new backup on RC2. The
[receipt](m5-m6-rc2.json) has the full IDs and the file counts.

| Upgrade | Pre-switch backup | Projects / files | RC2 backup | Projects / files |
|---|---|---:|---|---:|
| RC1 | `ee7bd77676b4` | 2 / 3 | `bb1f4feee2d9` | 5 / 10 |
| M4 | `615da2025a51` | 1 / 2 | `b3dacf65040b` | 3 / 9 |

Both previous versions read A without saving. RC2 reopened inactive B and switched
back to A at saved revision 13. Name, colour, visibility, part metadata, mesh bytes,
bounds and timeline agreed. M4 detected three parts instead of two for a deliberately
lost outline. The controller verified the refusal and the single disposable fixture
before overriding the mismatch. After returning, RC2 also verified that fixture at
revision 11. Never use that override as a general rollback procedure.

The RC1 Coarse request omitted the new flag. Replay returned the same run ID. Its
300-step signature matched before upgrade, on RC2, on rollback and on return.
The 300-step Surface signature matched on RC2 and return. Both had quality warnings.
The Surface control requested two layers and recorded a mean of 1.89. The M4
sequence checked a historical result, a saved B modification, the new assembly run,
restarts, inventory, results and field digests.

The release rehearsals kept the solver directory in place. The catalogue backups
do not restore deleted solver folders. A separate copy and restart exercise is
described under [the scan trial](#disposable-scan-trial). No live backup, restore
or off-host repository was exercised.

## Wind tunnel

The raw-field box controls with fixed and moving road passed. Their maximum numerical
differences were 2.29 × 10⁻¹⁶ and 7.23 × 10⁻¹⁵. The public Ahmed 25° regression returned
Cd 0.46207 on Coarse and 0.32111 on Medium. Passing numerical checks can coexist with
large mesh dependence.

The installed four-run control used the same conditions and reference area, two different
heights, matched geometry across meshes and a fixed 300-step budget. All four reached 300
and passed the mesh and mass-balance checks. All four failed residual and stationarity checks.
Force stability also failed for Medium A, Surface A and Surface B. The comparison displayed
the warnings. A supplemental study recomputed the exported differences and decisions in
decimal arithmetic using the larger pair iteration sum plus the absolute shift.

| Coefficient | B − A on Medium | B − A on Surface | Combined indicator | Screen |
|---|---:|---:|---:|---|
| Cd | −0.0000458222 | +0.0035384063 | 0.02930934 | Sign reversal |
| Cl | −0.0341178984 | −0.0139183133 | 0.32287696 | Unresolved |
| Cs | −0.0032517424 | +0.0021016387 | 0.05133434 | Sign reversal |

![Installed sensitivity check with warnings](../images/m5-m6-rc2/refinement.png)

The [physics report](m6-physics.md) replay reduced 48 NACA and 48 Ahmed records including
repeats. It reused stored measurements. Five SVGs, the Markdown ledger and the JSON
comparison matched the repository byte for byte. At 10.12° the 897 × 129 measured-Re
section gives −3.29% drag error after 9,600 steps. The 897 × 65 nominal-Re case gives
−20.18%. These differ in more than one condition. For the historical 25° → 26° Ahmed pair,
Medium ΔCd +0.000435 lies inside 0.003410 and lift changes direction across refinements.

Treat the indicators as diagnostics. Changes below them cannot support a design choice.
Match the floor, tunnel, supports, wall resolution and stopping policy before quantitative
comparison. There is no general error bound, statistical confidence claim or automatic ranking.

## Operator limits

1. Save all work, close every tab, stop submitting simulations and wait for an idle solver and empty queue.
   Confirm the off-host repository and independent key, and retain irreplaceable solver files separately.
   Readiness is a point-in-time observation. Repeat the checks at installation.
2. Use the private installer from the verified full job. It checks hashes, refuses another baseline, takes
   a fresh backup and verifies that exact restore before the switch. Keep the terminal open through the
   final status. Verify the commit, previous version, image, readiness and solver, then reload all tabs.
3. After any interruption, check status first. On rollback, use the installed release tool and retain all
   current data. Never override a part-count mismatch on user data. Keep newer projects read-only under
   RC1 or M4 because a save can erase inactive display settings. Avoid opening Surface controls in RC1.
4. The trial does not qualify production, the desktop reference, macOS GPU performance, Safari, Firefox,
   touch, a printed part or a whole car. Independent peer review of the integration fixes and normal
   merge checks remain outstanding. No PR, main update, GitHub Actions, staging deployment or HTTPS change.

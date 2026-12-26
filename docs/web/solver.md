# AeroCAD Web: solver

Wind tunnel runs are solved by OpenFOAM in a container of its own, next to the application. A run goes on when the
browser is closed and when the application is restarted or updated. Open a run to inspect its force and coefficient history.
See [setting up a case](#m6-lab-setup-and-quality) for the M6 controls, field views and matched comparisons.
Read [Wind tunnel (CFD)](../cfd.md) and the [M6 reference results](m6.md#public-reference-studies) before interpreting loads.

```
browser   Wind tunnel panel: settings, state, progress, results, cancel
   |
app       the engine writes the case and reads the results; no solver, no Docker socket
   |      job folder /jobs, the only thing both containers share
solver    OpenFOAM v2506 and one shell script (deploy/web/solver.sh); no network, one run at a time
```

The case is written, and status and results are read, by the same code as in the desktop application. The solver
script only starts `Allrun` of a prepared case, watches it and records what became of it.

## Reading the history

The Web panel displays up to 200 native samples per history. Choose drag, lift or side force
in N, or the dimensionless Cd, Cl or Cs. The solver can write forces and coefficients at
different iterations. Each plot uses its own iteration column. Missing data leaves a gap.
Move the pointer over the plot or use the slider and arrow keys to inspect a sample. *Latest*
returns to the newest sample. Running results are provisional. A stopped or interrupted run
has no final summary. The final spread covers the last 20% of iterations.

A component study on a bumper cannot establish the drag of an entire vehicle. Compare runs
only with matched inputs and inspect solver quality and mesh sensitivity before interpreting
a change.

## A run

| State | Meaning |
|---|---|
| `queued` | Handed over, waits for its turn. At most 5 wait, of all projects together; cancelled ones do not count |
| `running` | OpenFOAM works on it; step, iteration and forces are shown |
| `stopping` | Cancelled in the browser, OpenFOAM is ending |
| `finished` | `Allrun` ended with code 0 and reported all steps. Only this state has final results |
| `failed` | OpenFOAM failed, the run took more than 12 hours, or the disk became full. The step and its log are named |
| `cancelled` | Ended by the user |
| `interrupted` | The solver was stopped or restarted meanwhile. The run is not repeated by itself |

Starting needs the revision and a `requestId`, like every change ([API](api.md#revisions-and-conflicts)): repeating a
request returns the run it started and never starts a second one. The revision, part, digest of the geometry, settings
and build of the application are stored with the run.

## Files

Every file has one writer, so app and solver never wait for each other.

| File in `/jobs` | Written by | Content |
|---|---|---|
| `<project>/<run>/` | app, then OpenFOAM | The case, its logs and results |
| `<project>/<run>/request.json` | app | What was asked for. Without it a folder is an unfinished draft and is removed at the next start |
| `queue/<time>.<project>.<run>` | app | Empty, makes the run wait for the solver. The solver removes it |
| `<project>/<run>/aerocad.cancelled` | app | The user wants the run to end |
| `<project>/<run>/solver.json` | solver | State, reason, OpenFOAM version, processes, start, end, peak memory, disk use |
| `solver.json` | solver | Rewritten every few seconds: the service is alive, and what it works on |
| `claim.lock` | nobody, it is only locked | Held by the solver from before it takes a run until its result is written, and by the release tool while it replaces the solver |

The solver writes its first report before it starts OpenFOAM and before it removes the entry from the queue, and never
starts a run that has a report. So a crash at any moment leads to one start or to `interrupted`, not to two starts. A
report counts only when it is on the disk (`sync`, rename, `sync` of the folder). While it cannot be written, nothing
starts: the run stays in the queue, the solver's log says so once, and it is tried again every second.

## Limits

User 10001, read-only file system, no capabilities, no network, no Docker socket, 4 CPUs, 8 GB of memory, 256
processes. A run uses 4 processes; a case that asks for more is refused. It does not start with less than 5 GB of
free space and ends below 2.5 GB. The image is pinned by digest in `deploy/web/compose.yaml`; the server downloads
it (0.5 GB, 1.9 GB unpacked) when the solver is first turned on.

## On the server

The solver is off until it is turned on; the choice is remembered:

```bash
# On the server, only when authorized to change staging settings
sudo python3 "$bundle/aerocad_release.py" deploy-staging "$bundle" --solver on
```

An update leaves the solver alone unless its script, its settings or its image changed. If one of these changed while
a run is going on, that run keeps the solver it started with, and the tool says so. Repeat the update afterwards.
The tool downloads the image first and then takes `claim.lock`, so a run cannot start between its last look and the
replacement: it waits in the queue for the new solver. Without the lock the tool never replaces or removes a solver,
also when the run that kept it busy ends in that moment (CAD-328).

The solver of version `0aa162b` does not know this lock. To replace that one (`rollback` changes only the application, not the solver):

1. Ask everybody to start no simulation until step 4.
2. Wait until every run in the list has ended and none is waiting (the panel *Wind tunnel* of each project, or
   `jobs/queue/` is empty and `status` shows no simulation).
3. Run the update.
4. Go on when the tool says "Solver is waiting for simulations" or "Solver unchanged".

A simulation that is interrupted in spite of this is shown as interrupted, never as finished. The home server made this
change on 2026-12-24 without a run going on.
`--solver off` is refused during a run. `status` shows the solver and the current run.

Runs are **not** part of snapshots and backups, because they can be computed again from the project. They are not
deleted automatically either: a coarse run of a small part takes about 17 MB, big scans and fine meshes far more.

## What has been checked

`server/tests/test_simulations.py` runs the real script with a stand-in for OpenFOAM on Linux, with every change:
queue, repeated requests, cancel, failure, stop, kill, limits, crashes between two steps, reports that cannot be
written, replacement. This says nothing about OpenFOAM itself.

2026-12-23, **real OpenFOAM v2506** in a local virtual machine (8 CPUs, 9 GB), installed with the release tool. The
part was the repository's test scan `dome_scan.stl` (9,375 triangles), 20 m/s, air towards +Y, without ground:

| Check | Run | Result |
|---|---|---|
| Coarse, 60 iterations | `20261223-194846-dome-scan` | finished in 4 s, 86 MB of memory, 17 MB of files |
| Coarse; browser closed and application restarted during the run | `20261223-194920-dome-scan` | the same run went on and finished, converged after 313 iterations; one start in the solver's log |
| Cancel while meshing, and while `simpleFoam` ran | `…195819…`, `…195902…` | cancelled within 1.5 s, no process left, no final results |
| Damaged `fvSolution` | `…195859…` | failed, naming the step, its log and OpenFOAM's message |
| Solver restarted during a run, another one waiting | `…195827…` | interrupted; the waiting one was then solved |
| Solver killed during a run | `…195838…` | interrupted after the start |
| Application updated twice during a medium run | `…195931…` | the solver was not touched; finished after 3000 iterations in 193 s, 233 MB of memory, 72 MB of files |

The virtual machine used the arm64 variant of the pinned image.

2026-12-23, on the **home server** (native amd64 variant), application `0aa162b`, same part, speed and direction, 4
processes, density 1.205 kg/m³:

| Check | Run | Result |
|---|---|---|
| Coarse; started in the browser, browser closed and opened again | `20261223-202240-dome-scan` | finished, converged after 231 iterations in 8 s; 91 MB of memory, 17 MB of files; drag 0.809 N, lift 3.030 N |
| Medium, cancelled after 2315 of 5000 iterations | `20261223-202301-dome-scan` | cancelled in 2.2 s, no final results; 223 MB of memory |
| Medium, 500 iterations | `20261223-202527-dome-scan` | finished in 39 s; 233 MB of memory, 66 MB of files; drag 0.962 N, lift 3.093 N |
| Fine, up to 800 iterations | `20261223-202527-dome-scan-2` | finished, settled after 468 iterations in 15 min 17 s; 1.4 million cells, 2.8 GB of memory, 803 MB of files; drag 0.598 N, lift 1.860 N; `checkMesh` reports one failed check |

2026-12-24, same server, application `8e521ff`: during a medium run (`20261224-071337-dome-scan`) the application
container was restarted at iteration 35. The same run was at iteration 410 when the application answered again and at
569 eight seconds later; no second run was started. The test then cancelled it.

**Scope of the early trials.** The drag of the three meshes was 0.81, 0.96 and 0.60 N.
The large variation prevents drawing conclusions about the actual forces. These trials did
not cover large scans, resource exhaustion or experiments. See [CFD validation](../cfd-validation.md).

The browser test repeats the second row against an installed server:
`AEROCAD_URL=… AEROCAD_SOLVER=1 AEROCAD_RESTART='<command>' npx playwright test simulation`.

## M6 lab setup and quality

A case can include up to 32 bodies in addition to the selected part. Construction planes, axes
and sketches cannot contribute to forces. Editing inputs, changing the selected part or switching
designs invalidates an outstanding preview. Request another preview to see the updated domain.

Select a physical body in the active variant. Include any other bodies that contribute to
the measured load. The load includes the body and all rotating wheel patches. Check the surfaces first.
The preview uses the same native case planner as the queued job. Its wire box shows
the actual rounded boundaries and its cells count excludes refinement and boundary layers.
Automatic frontal area is a projection. Set a common reference area for engineering comparisons.

Yaw turns the stream counterclockwise from above. Positive incidence gives the wind an
upward component. Only free air accepts incidence. A road moves with the heading component
of the wind. Turning wheels require a moving road, detected tyres and automatic floor Z.
The inlet fixes velocity, the outlet fixes zero gauge pressure and the far field slips.
Air inputs are SI, with intensity entered as a percentage. Use the incompressible preset
below Mach 0.3. SST and standard k–ω are steady RANS choices.

Use **Coarse** to check setup. Start the sensitivity study on **Medium**. For **Surface**,
keep the Medium background spacing, near and wake boxes, two requested layers and
iteration budget. Only the body and feature refinement levels increase by one. **Fine**
changes background and wake spacing, layers and the default iteration budget too.
Compare both designs on every mesh. A body refinement can reverse a lift ranking.
Inspect the [GMK accuracy study](m6-physics.md) before choosing a profile.

Check residuals, mesh, mass balance and Cd stability separately from process exit.
**Use all iterations** disables both residual and force stopping. Use this on both
designs to diagnose drift. Increasing the cap alone leaves early stopping active.
Fixed runs require the exact final step. Reaching it does not certify convergence.
The independent residual and load checks remain active. A matched run inherits the
setting. Mixed stopping policies prevent differences. Historical runs default to
automatic stopping. If the solver stops on settled forces, the native residual
screen uses 0.001 for every field. The Web alerts identify any fields still at or
above the separate residual targets of 0.0001 for pressure and 0.00001 for velocity
or turbulence. The fixed-budget check uses those stricter targets.

The native reader screens every committed initial residual before reducing the plot
to at most 200 points. A negative, non-finite or extreme (≥1000) residual, or a
greater than 100-fold rise between the reference and final windows of the last 12
steps triggers review. A spike alone does not establish divergence. A Cd range
above 10% of the mean also triggers review. See the [numerical audit](m6-numerics.md)
for the distinction between residual stopping and load stability.

With at least 20 samples, check both numbers for Cd, Cl and Cs. Peak is the largest
absolute departure from the mean of the last fifth. Shift is the absolute change from
the preceding fifth. The app warns if either exceeds the greater of 0.0005 and 1% of the
absolute mean. A reported final local continuity error above 0.001 or an invalid
value prevents a final result. Missing evidence triggers review. Where pressure
and viscous components were saved, their sums must match the measured loads.

The final y+ statistics come from the solver for each wall patch. Review missing
measurements, means outside 30–300 and maxima above 300. This approximate
log-layer screen is separate from mesh topology and solver checks. Local variation,
the ground footprint, boundary-layer resolution and the wall law still need inspection.
An aggregate cannot establish the fraction of resolved wall area.
For refined meshes, open **Inputs and solver evidence** to compare the requested and
mean achieved prism layer counts, the wall y+ extrema and the inlet turbulence settings.
Missing layer statistics or fewer than one layer on average warrant inspection.
Review the resolved Reynolds number and dynamic pressure before and after the solve.

Wind X follows the flow, Y points left and Z is their cross product. Downforce equals
negative lift. The reader translates solver moments to the saved frame origin in model
millimetres using the SI centre offset crossed with mean force. It omits moments if their
iterations do not match the forces.

## M6 field data

The worker selects OpenFOAM wall, plane and track VTK from the completed solver
step only. It also checks embedded TimeValue metadata when present. ACF1 transmits model xyz in mm, optional Cp, optional U in m/s and shared
indices. Each request is capped at two million points and 64 MiB. Plane changes abort
obsolete downloads. No missing field is synthesized. Cp uses half the inlet speed squared
with kinematic pressure. The viewer multiplies by dynamic pressure for Pa.
The field header shows the nominal model direction, yaw and incidence. The legend follows
the quantity shown. While editing a range, an empty or reversed interval keeps the last valid
map and scale visible. Choose **Auto range** to use all available values again.
Only the written wind-axis planes are selectable. Vectors are subsampled. Animated
markers traverse the solver polylines using segment length and mean endpoint speed.
Playback is scaled for visibility and illustrates steady flow, without a transient solve.

## Match two designs

Use **Runs** beside the panel title to jump to the saved run identities and revisions.
M4 results remain available for inspection. A record without variant or member information
cannot serve as a matched baseline. The current build, OpenFOAM version, process count and
final loads must also be verifiable. If a record is view-only, select design A and use **New setup**
to run A again on the current system.

Save A, solve it, duplicate the M5 variant and change the component in B.
Select the primary body again and add any other measured bodies. Select **Match
conditions to** and the finished A run. This reuses the actual frame, background
spacing, domain, reference area and length, floor and solver settings. Local surface
refinement follows each shape. An assembly that crosses the reference floor or
outgrows its tunnel must use a new baseline.

Choose A and B in **Compare runs**. The report checks both resolved cases, including
the frame, solver and build. A mismatch suppresses deltas and pressure comparison.
Both histories must cover every solver step through the actual end of the run and
pass the force consistency checks. If either fails, the API keeps the history and
withholds the final summary. **Finished without final loads** means the solver stopped
normally but the load checks failed. Open the run to see the reason. Its history remains
available as **Provisional history**, including in a comparison. The app withholds
differences, CSV and paired pressure maps for that pair. A match only establishes common
inputs. Review warnings, swings and mesh sensitivity.
Use the same pressure range and camera for both maps. Export a signed-difference CSV,
a Markdown report or JSON with the two histories and case evidence. Percentages use
the magnitude of A as denominator. The app omits the percentage when |A| ≤ 10⁻¹²
or A is within its own observed iteration variation. The CSV keeps the five quantities
first, followed by both run IDs, a warning flag, the sensitivity data and any control IDs.
CSV and JSON retain full precision. The screen and Markdown use five significant digits.

### Check a small difference

1. Save a matched pair on Medium. Repeat A on Surface with the same settings, including
   explicit references if needed. Match the second B to that Surface A. Keep the same
   two variants, geometry, frame, background, tunnel, process count and solver build.
2. Select the Medium runs and choose the Surface B under **Control pair (optional)**.
   The app loads its A too. A second pair on the same mesh checks repeatability.
   A changed design, different background or overlapping run is excluded.
3. Check all four runs for warnings. **Sign reversal** means the two differences point
   in opposite directions. **Unresolved** means the difference fits within observed
   variation. **One pair only** leaves discretization untested. Missing evidence
   prevents an estimate. Even **Above observed variation** requires checking the
   domain, wall treatment, convergence and physical assumptions.

For each quantity, add the larger of peak and shift for A to the same measure for B.
With a control use the larger pair sum plus the absolute change in B − A. This is a
sensitivity screen without a confidence level or a bound on model error.

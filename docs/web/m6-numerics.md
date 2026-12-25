# Web M6 numerical audit

25 December 2026 · CAD-307 · Codex · GMK lab only

The [original report](m6.md) and [original solver reductions](m6-benchmarks.json)
record application `5b29302af638562d8a83df8a992222a4b3976491`. The audit started
at documentation commit `a9447341ef5824862a4525a32ce298b154808356`.
[Follow-up measurements](m6-numerics.json) preserve the successful study runs,
including warnings, force splits, y+, convergence status and test inputs. All cases
use public reference data or generated solids. The numbers below are author checks
awaiting independent review. No target coefficient enters mesh generation or a stop rule.

| Series | GMK job | Commit |
|---|---|---|
| Before | `20261225T101339-1a6797619a` | `5b29302af638562d8a83df8a992222a4b3976491` |
| Wall, surface and stop probes | `20261225T121507-a9d5a6fa5d` | `994dd7a800fddfad0636bbfa453b1e11348fa3ee` |
| Updated generator, gap, Reynolds and grid probes | `20261225T123403-8ddcf7c394` | `4652d180d572264f1f2e6591626a7d91f82e7d57` |

## What the Web results mean

- The solver advances steady, incompressible RANS with SIMPLE. The inlet sets U along
  wind X. Gauge pressure vanishes at the outlet. The outer boundary slips. The fixed
  floor and stationary body use no slip. SST and standard k–ω use
  `k = 1.5 (U I)²` and `ω = k / (ν (νt/ν))` at the inlet. Intensity I is a fraction.
  Density converts kinematic pressure and loads. It does not set the kinematic
  viscosity. At 100 m/s the ambient-air Mach warning is approximate, since the
  solver has no thermodynamic state or compressibility model.
- The saved frame origin is in model mm. Subtract it, apply the heading quarter turn, rotate
  about Z by −yaw and pitch about Y by incidence, then scale positions by 0.001.
  The inverse maps a positive incidence to an upward inlet component. Vectors
  only rotate. Incidence requires free air.
- The moving road speed is `U cos(yaw)` along the original heading, with components
  `U cos(yaw) (cos(yaw), −sin(yaw), 0)`. A wheel uses the rotated −Y axis and
  `ω = U cos(yaw) / R` in rad/s. At the geometric bottom, ω × r has the road's
  sign and magnitude. [OpenFOAM v2506](https://api.openfoam.com/2506/rotatingWallVelocityFvPatchVectorField_8C_source.html)
  projects onto each face tangent. The floor intersects the tyre by 1.5% of the
  minimum radius to avoid degenerate cells. This approximates the contact patch.
  It cannot model deformation or guarantee exact rolling on every clipped face.
- The force objects include body and wheel patches. Wind X/Y/Z correspond to
  drag/side/lift. The area is the projected silhouette unless overridden. Each
  final Web sample must satisfy `F = ½ ρ U² A (Cd, Cs, Cl)` in N and pressure
  plus viscous drag must equal total drag. Tolerance is the larger of 1 µN and
  0.05% of the larger magnitude, allowing for text precision. Moments in N·m use
  `M_origin = M_centre + r_centre × F`, all in wind axes with r in m. Missing
  moment history suppresses the moment and axle split.
- Keep the last complete record at each time. Require steps 1 through the actual
  final SIMPLE step with a completed log, even if both files end early together.
  A valid early stop can precede the cap. The final means use the last fifth.
  A missing final summary prevents Web deltas and CSV. A provisional trace can
  still help diagnose a rejected run.
- A matched B retains A's frame, domain, resolved references and background
  spacing. Its size warning uses B's own extents. Identical settings do not
  control local cell count, wall treatment or iterative uncertainty. Inspect
  repeatability, mesh sensitivity and the sum of the two tail half-ranges before
  attributing a difference to shape. Different builds, solver versions, physical
  settings or frames prevent a controlled Web comparison.
- ACF1 carries model positions in mm, model-axis U in m/s and Cp from
  `2 p_kinematic / U²`. Gauge pressure in Pa is `ρ p_kinematic`. A Web field
  must come from the completed solver step, including both streamline rakes.
  Embedded VTK time is checked when present. A time directory alone cannot
  prove provenance if someone replaces a file lacking embedded time. Samples are
  interpolated values on the written surfaces, planes and steady tracks.

## Defects and regression evidence

GMK job `20261225T120601-bc7c375f25` on the test-only commit
`436b80dc1c01ffdcbfb1126cb578e3ec33d68e9a` reproduced the three original
defects. The HTTP tests below run a real worker on generated boxes. Controlled
tables, logs and VTK isolate failure modes, while the OpenFOAM tests use real
solver output.

| Jira | Failure and control |
|---|---|
| CAD-395 | Both load tables stop at 250 with SIMPLE at 300. Reject list and detail finals, retain history. Accept intact step 300 of 500. Repeat truncation on solver-generated cases. |
| CAD-396 | Pressure spike of 1500 at 397 or 398 of 400 produces the same native warning before plotting up to 200 points. A clean trace passes. A spike alone does not establish divergence. |
| CAD-397 | A 1 mm B warns alone and in A's 1 m tunnel. A retains its original references. |
| CAD-400 | Missing, incomplete or unsuccessful checkMesh prevents solving, including parallel runs. A completed verdict with nonfatal defects remains visible. |
| CAD-401 | Reject unusable SI inputs or derived k and ω. Preserve the existing browser speed warning in the plan and saved evidence. |
| CAD-402 | Refuse earlier steps, conflicting VTK time and missing wall Cp or flow U. Check binary positions, samples, indices and rake selection. |
| CAD-408 | Reject per-step coefficient/force or decomposition conflicts even outside the final window. |
| CAD-409 | Resolve equal inlier counts by radial fit error. Give different radii distinct spin rates. Test signed bottom velocity at −15°, 0° and +15°. |
| CAD-410 | Record measured final wall statistics. Flag missing patches, means outside 30–300 and maxima above 300 separately from the solver verdict. |

The [OpenFOAM yPlus function object](https://doc.openfoam.com/2306/tools/post-processing/function-objects/field/yPlus/)
uses `useWallFunction false` for a gradient-based diagnostic. The 30–300
[log-layer guideline](https://www.wolfdynamics.com/training/turbulence/OF2021/turbulence_2021_OF8.pdf#page=317)
is a screening heuristic for the Web wall-function setup. A patch mean hides local
extremes. A large ground maximum need not occur underneath the vehicle. Do not
apply that range as a pass criterion to the separate low-y+ airfoil grid.

## Ahmed Body at 25°

[Meile et al., 2011, Fig. 4 and experimental setup](https://www.akademiabaru.com/doc/CFDLV3_N1_P32_39.pdf)
describe the zero-yaw experiment at 40 m/s and Re_L = 2.784 million.
[SimFlow Table 1](https://help.sim-flow.com/validation/ahmed-body) supplies
the numerical pair Cd = 0.299 and Cl = 0.345 attributed to that experiment.
The primary paper plots the coefficients. Keep the separately adopted repository
Cd value 0.295 and the historical acceptance interval 0.251–0.339 distinct from
this pair. A positive Cl only tests the direction.

The generated body measures 1044 × 389 × 288 mm with a 100 mm front radius,
222 mm slant face and 50 mm ground clearance. Area is fixed at 0.112 m².
With ρ = 1.205 kg/m³, ν = 1.5e−5 m²/s and U = 40 m/s, qA = 107.968 N.
The medium tunnel cross-section of 5.916 × 3.132 m gives about 0.60% geometric
blockage. The experiment reports 3.8% and subtracts support tare. Omitting
the supports also removes their interference. The paper's separate numerical
model uses an upstream slip region to control boundary-layer development.
The Web case uses a fixed no-slip ground throughout. No blockage or lift
correction was applied.

The original medium result Cl = 0.260570 gives −24.47% relative error.
In the first follow-up (`994dd7a`), two medium runs gave 0.260448 and
0.259380. Scaling the clearances by 1.5 gave 0.261621. A medium wall probe
gave 0.259382, while increasing only the body and edge refinement levels
gave 0.289807. These runs differ in mesh generation and wall resolution.
Repeat and domain shifts in this series are small compared with the
surface effect. The coefficient spread is too large to infer grid independence.

The follow-up on `4652d18` measures y+ in every case. Only the last two rows
override the medium mesh. Surface refinement changes levels 4–5 to 5–6 and
edge level 5 to 6. The clearance probe instead adds level 5 to the passage
between the ground and the underside plus a short approach and exit. It leaves
surface and feature levels unchanged.

| Mesh | Cells | Steps | Cd | Cl | ΔCl vs 0.345 | Part y+ mean / max | Ground y+ mean |
|---|---:|---:|---:|---:|---:|---:|---:|
| Coarse | 10353 | 118 | 0.461729 | 0.291493 | -15.51% | 1005 / 2277 | 4027 |
| Medium | 65903 | 177 | 0.321106 | 0.260363 | -24.53% | 215 / 581 | 3021 |
| Repeat medium | 65875 | 178 | 0.321058 | 0.260050 | -24.62% | 215 / 582 | 3021 |
| 1.5× clearances | 78331 | 181 | 0.319643 | 0.261373 | -24.24% | 216 / 608 | 4269 |
| Surface 5–6 | 159964 | 176 | 0.298640 | 0.289630 | -16.05% | 151 / 494 | 2374 |
| Clearance zone 5 | 119952 | 153 | 0.306951 | 0.265904 | -22.93% | 215 / 581 | 1129 |

All six passed checkMesh and stopped on settled loads. None reached the separate
SIMPLE residual stop first. The force-stop route screens final residuals against
1e−3. A residual stop uses 1e−4 for pressure and 1e−5 for velocity and turbulence.
The local continuity errors were below 2e−6. Large wall values remain despite
those passes. The ground statistics cover the entire patch and depend on how
many faces lie in each region.

Refining the passage raised Cl by 0.00554, compared with 0.02927 for the
body and edges. The latter also lowered mean part y+ from 215 to 151, yet
the maximum remained near 494. Its close Cd and 16% Cl deficit rule out
using Cd agreement alone as an acceptance test for lift. The experiment
does not isolate all contributions from supports, floor boundary layer, wake
separation and steady turbulence modelling. The coarse run's closer lift
coincides with Cd above 0.46.

## NACA 0012

The independent 2D fixture uses the [TMR sharp trailing-edge case](https://tmbwg.github.io/turbmodels/naca0012_val.html)
and [C-grid family](https://tmbwg.github.io/turbmodels/naca0012_grids.html).
Only pinned uncompressed files are accepted. The wake cut is joined pointwise.
One 0.1 m span cell with empty sides gives 0.1 m² reference area at unit chord.
The inlet speed is 50 m/s. Drag projects onto (cos α, sin α) and lift onto
(−sin α, cos α). For both coefficients the projected pressure and viscous means
must sum to the forceCoeffs result to within 1e−7.

[TMR's tripped Ladson series](https://raw.githubusercontent.com/TMBWG/turbmodels/main/NACA0012_validation/CLCD_Ladson_expdata.dat)
agrees with [NASA TM 4074 Table IX](https://ntrs.nasa.gov/api/citations/19880019495/downloads/19880019495.pdf?attachment=true)
at 4.04° (Cl 0.4316, Cd 0.00823) and 10.12° (Cl 1.0707, Cd 0.01201).
The table gives M = 0.15 and Re = 5.95 million. The nominal TMR target is
6 million. The experiment fixes transition at 5% chord. The OpenFOAM case
uses fully turbulent incompressible SST, no explicit trip, kqRWallFunction, omegaWallFunction
and nutUSpaldingWallFunction. Inlet intensity 0.052% and νt/ν = 0.009 follow
the CFL3D and FUN3D inputs on the [TMR SSTm page](https://tmbwg.github.io/turbmodels/naca0012_val_sst.html).
That comparison uses 897×257, beyond the three grids here. Solver, wall
treatment, transition, discretisation and grid resolution limit equivalence.

| α | Grid | Re (M) | Stop / steps | Cl | Cd | ΔCd | Pressure Cd | Viscous Cd | Cd band | Mean y+ |
|---:|---|---:|---|---:|---:|---:|---:|---:|---:|---:|
| 4.04° | 113×33 | 6.00 | Cap 1800 | 0.45537 | 0.008914 | 8.32% | 0.001283 | 0.007631 | 8.46e-6 | 1.663 |
| 4.04° | 225×65 | 6.00 | SIMPLE 672 | 0.44928 | 0.008216 | -0.17% | 0.001692 | 0.006524 | 2.67e-5 | 0.558 |
| 4.04° | 449×129 | 6.00 | Cap 1800 | 0.42419 | 0.009136 | 11.01% | 0.002509 | 0.006627 | 9.05e-4 | 0.238 |
| 10.12° | 113×33 | 6.00 | Fixed 3200 | 1.10989 | 0.005194 | -56.75% | -0.001251 | 0.006446 | 3.41e-7 | 2.223 |
| 10.12° | 225×65 | 6.00 | SIMPLE 1317 | 1.10394 | 0.009607 | -20.01% | 0.003566 | 0.006041 | 1.33e-3 | 0.714 |
| 10.12° | 225×65 | 6.00 | Fixed 3200 | 1.10306 | 0.009224 | -23.20% | 0.003196 | 0.006028 | 1.65e-7 | 0.713 |
| 10.12° | 225×65 | 6.00 | Low-Re fixed 3200 | 1.10182 | 0.009180 | -23.57% | 0.003151 | 0.006029 | 8.37e-4 | 0.714 |
| 10.12° | 225×65 | 5.95 | Fixed 3200 | 1.10263 | 0.009245 | -23.03% | 0.003206 | 0.006039 | 4.53e-6 | 0.708 |
| 10.12° | 449×129 | 6.00 | Fixed 3200 | 0.99951 | 0.015486 | 28.94% | 0.009273 | 0.006213 | 2.33e-3 | 0.289 |

In the original high-angle run a small final pressure residual (2.93e−6)
coexists with a Cd band of 0.001325, about 13.8% of its mean. The preceding
window averaged 0.010990. With residual termination disabled at 3200 steps
the previous and final means are 0.009227 and 0.009224. The Cd shift from
the original stop is −0.0003823. Pressure accounts for −0.0003699 and
viscous drag for −0.0000124. Longer iteration exposes a larger deficit.
Changing only the k and nut wall conditions to k = 0 and nutLowReWallFunction
gives 0.009180 with a 0.000837 band. That trial still drifts. None of these
results supports selecting a wall law by proximity to the experiment.

### Mesh and convergence

The GMK driver maps the sets written by checkMesh back to the original C-grid
indices. A foil column starts on the section and extends into the far field.
A wake column starts on the joined downstream cut. A flagged face is counted
once by its owner cell. The location describes the grid topology. It does not
measure error in the surface integral.

| Grid | High aspect ratio cells | Wake columns | Foil columns | Of these touching the foil | Max non-orthogonality | Faces >70° | Owners touching foil |
|---|---:|---:|---:|---:|---:|---:|---:|
| 113×33 | 454 | 454 | 0 | 0 | 85.70° | 166 | 36 |
| 225×65 | 1822 | 1822 | 0 | 0 | 77.44° | 170 | 0 |
| 449×129 | 7320 | 7294 | 26 | 2 | 52.35° | 0 | 0 |

All three original grids fail the aspect-ratio check. The concentration in wake
columns is consistent with the very long stretched wake joined to fine wall
spacing. Maximum aspect ratios range from 20.7 to 29.9 million. The single-cell
extrusion also makes these cells highly anisotropic. The severe non-orthogonality
warning is separate and disappears on 449×129. The driver accepts only the known
single aspect-ratio defect with positive volume and face pyramid checks and
a passed non-orthogonality verdict. It retains the warnings.

At 4.04°, coarse pressure remains above 1e−5. The 225×65 Cd error of −0.17%
does not persist on the finer grid. At the 1800-step limit the fine-grid Uy
residual remains above 1e−6 and the last two Cd windows give 0.009766 and
0.009136. The unequal stopping times confound any mesh-order estimate.
At 10.12°, running 3200 steps at the measured Re changes the 225×65 result
from 0.009224 to 0.009245. That difference is small relative to the remaining
0.002765 deficit. The 113×33 high-angle pressure contribution is negative
(−0.001251), despite an almost flat tail. Reject that coarse result for accuracy
claims. The flags and sensitivity justify further grid and discretisation work.
They cannot by themselves identify a unique source for the full discrepancy.

With a fixed budget of 3200 iterations at 10.12° and nominal Re, the 449×129
Cd is 0.015486 (+28.94%). Its previous window is 0.010624. The band is
0.002333 and Uy remains at 1.09e−5. The 225×65 to 449×129 change is dominated
by pressure drag (0.003196 to 0.009273), while the viscous part changes
from 0.006028 to 0.006213. This sign reversal of the error with refinement
is confounded by incomplete iterative convergence. It would be premature
to extrapolate, calibrate or rank designs from these runs.

## Reproduction and limits

Use the trusted checkout of this branch and the serialized GMK queue.
The standard full job also runs the box, both road/incidence controls and
the default Ahmed case. The study has no release bundle. Use the job IDs
and SHA in [CAD-307](https://kozucharkadiusz.atlassian.net/browse/CAD-307)
for the final build and handoff.

```sh
sha=$(git rev-parse HEAD)
deploy/web/remote gmk study "$sha"
deploy/web/remote gmk build "$sha" --previous 4ed31f87c5cb7c08b9a4ac7da654e91d894b55e4
```

Record the new job IDs. Read each with `deploy/web/remote gmk status JOB`.
The lab logs include `GMK-AHMED`, `GMK-WALL`, `GMK-NACA` and `GMK-CONTROL`.
The study preserves the original 1800-step cases and adds fixed-step comparisons.
A false `converged` flag with `fixedSteps=true` indicates that residual termination
was disabled. Check the last residuals, peak-to-peak band and preceding window.
The study does not fit a polar, quantify experimental uncertainty or establish
a production meshing policy. All refinements are confined to benchmark cases.

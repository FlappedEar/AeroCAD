# AeroCAD Web M6 · CFD accuracy and limits

26 December 2026 · [CAD-307](https://kozucharkadiusz.atlassian.net/browse/CAD-307) ·
[CAD-391](https://kozucharkadiusz.atlassian.net/browse/CAD-391) ·
[CAD-449](https://kozucharkadiusz.atlassian.net/browse/CAD-449) ·
[CAD-450](https://kozucharkadiusz.atlassian.net/browse/CAD-450) ·
[CAD-451](https://kozucharkadiusz.atlassian.net/browse/CAD-451) ·
[CAD-452](https://kozucharkadiusz.atlassian.net/browse/CAD-452) ·
[CAD-455](https://kozucharkadiusz.atlassian.net/browse/CAD-455)

**NO-GO for absolute aerodynamic sign-off or automatic ranking.** The product can support
setup, flow inspection, repeatability studies and explicitly screened design comparisons.
The two benchmarks exercise different models. A section polar from the independent
2D lab driver cannot qualify a scanned 3D assembly in Web.

[All cases, flags and costs](physics/cases.md) · [A/B numbers](physics/comparisons.json) ·
[Operating instructions](solver.md#check-a-small-difference) · [Reproduction](remote.md#physics-studies)

The study contains 48 section records including
RC1 and 48 vehicle cases including repeats. GMK job
`20261226T130340-02d227db04` at `093e172f5f60` regenerated the reductions,
rechecked the matched conditions and installed histories, and produced the
tables and five figures. The rejected turbulence control remains in the raw
data for diagnosis. A completed study is distinct from a passed physical case.

## Experimental anchors

| Fixture | Working data | What differs in the computation |
|---|---|---|
| NACA 0012 | Ladson, NASA TM 4074 Table IX, M 0.15, Re 5.95 million, No. 80-W grit. At 4.04° Cl 0.4316, Cd 0.00823. At 10.12° Cl 1.0707, Cd 0.01201. | Incompressible steady RANS. Unit chord. Nominal Re 6 million plus separate 5.95 million runs. The TMR section extends the trailing edge to x = 1.008930411365 and rescales it. No explicit grit or transition model. |
| Ahmed 25° | Meile et al., 2011. Fixed floor, yaw 0°, 40 m/s, Re about 2.78 million based on length, 0.112 m². Working Cd 0.299 and Cl 0.345. | No supports. No-slip floor from the inlet. Slip sides and roof. The 3/4-open test section in Graz was 2 by 1.46 m with 3.8% blockage. The Web tunnel has different confinement and floor development. |

The NACA entries agree across the [original force table](https://ntrs.nasa.gov/api/citations/19880019495/downloads/19880019495.pdf?attachment=true#page=21)
and the [TMR transcription](https://raw.githubusercontent.com/TMBWG/turbmodels/main/NACA0012_validation/CLCD_Ladson_expdata.dat).
[TMR geometry and guidance](https://tmbwg.github.io/turbmodels/naca0012_val.html)
explain the tripped reference and the large farfield. The
[separate numerical study](https://tmbwg.github.io/turbmodels/naca0012numerics_val.html)
at 10° uses a different family and conditions. Do not mix the 10° computation with the
10.12° measurement. The [TMR grids](https://tmbwg.github.io/turbmodels/naca0012_grids.html)
used here are hash-pinned before conversion. Mesh derivatives retain the source file identity.

For Ahmed, the [original article, sections 2–3 and Fig. 4](https://www.akademiabaru.com/doc/CFDLV3_N1_P32_39.pdf#page=3)
describes the tunnel, the three 15 s measurements and subtraction of the stilt tare.
Tare subtraction does not measure interference. The authors' separate numerical case
uses a Reynolds stress model, a much denser mesh and a slip approach to limit the
floor boundary layer. Do not attribute those numerical choices to the experiment.
The primary plot gives the scale of the loads. The three-digit values come from
[SimFlow Table 1](https://help.sim-flow.com/validation/ahmed-body).
The percentages below serve arithmetic comparisons without any claim to that
experimental precision. Cl 0.280 belongs to a moving floor at lower Reynolds number
in [Table 2 of the earlier compilation](https://arxiv.org/html/2001.11074).
The historical pooled Cd 0.295, ±15% band and positive Cl are software regression
checks. They cannot establish accuracy for either force. The 26° shape is a
sensitivity probe without a matched experimental target.

## Trace from model to loads

- **Geometry.** The Ahmed fixture generates a 1044 × 389 × 288 mm solid with
  100 mm front radii, 222 mm slant length and 50 mm clearance. The angle changes
  the rear cut. Tessellation uses relative linear deflection 0.0002 and angular
  deflection 0.15 rad. Check extents, rear height, orientation, gaps, watertightness
  and membership. Forces include the primary surfaces and wheel patches. Context
  changes the flow. A sole component excludes the rest of the car.
- **Frame.** Translate by the saved model origin, apply the heading quarter turn,
  −yaw around Z and incidence around Y. Scale positions from mm by 0.001.
  Velocities only rotate. Drag, side and lift use wind X, Y and Z. Downforce
  is −lift. Positive incidence gives an upward flow component relative to the
  body. Moving road and wheel contact velocities use the heading component
  U cos(yaw). Incidence is allowed in free air only. See the [axis and wheel
  checks](m6-numerics.md#what-the-web-results-mean).
- **Air.** Re = U Lref / ν. The length in this definition is the resolved reference,
  which can differ from a mesh length or a user's nominal chord. Dynamic pressure
  q = ρU²/2. For the Ahmed fixture, ρ = 1.205 kg/m³, ν = 1.5 × 10⁻⁵ m²/s,
  Re = 2,784,000 and q = 964 Pa. Intensity is converted from percent to fraction.
  k = 1.5(UI)² and ω = k / (ν (νt/ν)). The Web defaults are I = 1%, νt/ν = 10
  and SST. The steady solver has no thermodynamic state. Check compressibility
  before using it, especially near Mach 0.3.
- **Boundaries.** Velocity inlet, zero gauge pressure outlet, no slip on fixed
  surfaces. The Web preset requests 3 characteristic lengths upstream, 8 downstream
  and 2.5 laterally and above. A scale multiplies those clearances. Whole background
  cells round the positive boundaries. A matched run reuses the saved box, frame,
  spacing and references. Auto area uses projected geometry with a bounds fallback.
  Use an explicit physical area for benchmark and design work.
- **Fields.** Kinematic pressure p becomes gauge pressure ρp in Pa and Cp = 2p/U².
  The GMK box controls compare original VTK against returned coordinates, vectors
  and scalars. A positive-yaw free-air case with incidence and a rolling-road case
  also compare the final force and moment histories. The raw per-run maxima
  combine several checked quantities and have no common physical unit.
- **Loads.** Require each step through the completed solver time, including an early
  stop. Remove duplicated final writes. Require (Fx,Fy,Fz) = q A (Cd,Cs,Cl) and
  pressure + viscous force on each available axis. Absolute tolerance 1 µN or
  relative tolerance 0.05%, whichever is larger. Both optional side or lift
  components may be absent from historical records. A partial pair is invalid.
  Translate moments in N·m by adding r × F from the saved origin to the solver
  centre in metres. Apply that shift to each sample before estimating variation.
  Missing moments cannot support a moment ranking.
- **Acceptance.** A reported negative, invalid or >0.001 final local continuity
  error withholds final Web loads and final fields. Missing legacy evidence stays
  visible for review. A normal force stop uses the 0.001 residual screen for
  all fields. A separate alert lists unmet strict residual targets. Residual
  stops and fixed budgets require pressure below 0.0001 and velocity and
  turbulence below 0.00001. Incomplete or inconsistent loads retain diagnostic history.
  Failed mesh checks, residuals, excursions, iteration drift, missing y+ and
  out-of-range wall diagnostics remain separate. The approximate 30–300 y+
  log-layer screen cannot infer prism coverage or certify separation. Numerical
  success has no empirical error bound.

## Independent section experiment

The driver joins both wake cuts and extrudes one empty-sided 0.1 m span cell.
U = 50 m/s. Aref = 0.1 m². The inlet/outlet far boundary and fixed outlet
pressure leave the force projection along (cos α, sin α) and lift along
(−sin α, cos α). Projected pressure and viscous means must close to within
10⁻⁷ of the coefficient means. The follow-up also sums the actual foil pressure
over oriented surface edges using the zero-gradient wall pressure. This independent
check compares the last iteration with the corresponding force file, separate
from the reported last-fifth mean.

[TMR SST](https://tmbwg.github.io/turbmodels/naca0012_val_sst.html) provides
the inlet intensity 0.052% and viscosity ratio 0.009. [TMR SA](https://tmbwg.github.io/turbmodels/naca0012_val_sa.html)
uses a transported variable ratio of 3. The models are OpenFOAM v2506 variants.
None of these runs reproduces NASA's code, grid sequence or a physical trip.
[TMR note 5](https://tmbwg.github.io/turbmodels/noteonrunning.html) explains why
activating a turbulence model does not prescribe a transition location.

For this study a fixed iteration count removes termination as an input difference.
Screen the actual last residuals against 10⁻⁵ for pressure and 10⁻⁶ for velocity and
turbulence. Require a clean checkMesh verdict, nonnegative pressure drag for
this diagnostic and valid continuity. Flag a change above 1% in either coefficient's
last two fifths or a range above 2% in the final fifth. Screen values are study
rules chosen independently of the tunnel coefficients. Review severe non-orthogonal
faces even on a passed mesh. Failure of the mass balance excludes the values
from the plotted comparisons. Other flagged points remain for diagnosis.

### What changed at 10.12°

| Configuration, 6 million | Cd | Pressure | Viscous | Interpretation |
|---|---:|---:|---:|---|
| RC1 225 × 65, residual stop at 1,317 | 0.009607 | 0.003566 | 0.006041 | −20.01%. Final range 0.001325. Load history still changing. |
| Same original grid at 3,200 | 0.009224 | 0.003196 | 0.006028 | −23.20%. Reproduced to the printed precision. Longer iteration alone does not fix low drag. |
| RC1 449 × 129 at 3,200 | 0.015486 | 0.009273 | 0.006213 | +28.94%. Previous Cd 0.010624. Unsuitable for extrapolation. |
| Redistributed 225 × 65 | 0.009261 | 0.003215 | 0.006046 | Stable and checkMesh passes. Cd still −22.89%. |
| Redistributed 449 × 65 | 0.009424 | 0.003453 | 0.005971 | Eight aspect flags over the foil. The low-Re wall variant gives 0.009429. |
| Redistributed 449 × 129 | 0.012783 | 0.006656 | 0.006127 | +6.43%. Previous Cd 0.015541. Low final residuals mask drift. 26 aspect flags. |

The large change is in projected pressure. Viscous drag is much less variable.
Shortening only the far mesh from about 500 chords to outlet x/c near 215 and 92
gave Cd 0.009380 and 0.009792 on the original 65-row family. All three original
grids in that domain test fail the aspect check. Matching the experimental Re
on the original 225 × 65 changed Cd to 0.009245. Neither Reynolds rounding
nor the wall switch on this grid explains the high-angle spread.

The original C-grid maintains near-wall spacing far down the wake. The lab-only
redistribution moves internal vertices downstream of the sharp edge away from the
cut, smoothly attenuating the displacement with distance from the wake. It leaves
the foil, cut and outer boundaries in place. Maximum aspect on 225 × 65 falls
from over 26 million to 564. Fourteen severe non-orthogonal faces remain in wake
columns. The remaining 449-grid flags include cells around x/c = 0.30. The
897 × 65 and 897 × 129 subsets both pass checkMesh with maximum non-orthogonality
below 59°. Thinning the radial rows is a controlled sensitivity experiment. It
does not reproduce the published full 897 × 257 computation.

On 225 × 65, a low-Re wall with SST gives Cd 0.009261, Cl 1.10259. With the
SA closure and its documented free-stream variable the same grid gives
0.012448 and 1.08389. That shift exceeds the changes from the wall or Re controls.
It includes the model-specific transport and boundary data. The separate
[OpenFOAM decay-control](https://api.openfoam.com/2506/classFoam_1_1kOmegaSSTBase.html)
experiment sustains the nominal inlet k and ω. It diverges with a final local
continuity error of 895658804.1 despite a normal exit. The failed control is
retained in [the raw trace](physics/naca-model.json). Do not use this setting.

The next grid separates chord refinement from wall-normal spacing. On the clean
897 × 65 subset at 4.04°, Cd 0.008056 (−2.11%) and Cl 0.44655 (+3.46%) are
close to the 225 × 65 results of 0.008016 (−2.60%) and 0.44852 (+3.92%).
This evidence is limited to this two-dimensional fixture and angle. At 10.12°
on 897 × 65, Cd 0.009616 is still moving from 0.009881 at step 3,200. On the
clean 897 × 129 grid the pressure contribution increases to 0.010330 and viscous
Cd is 0.005864. Total Cd 0.016194 (+34.83%) follows 0.022933 in the previous
fifth, with a final range of 0.004324. Even at mean y+ 0.285, maximum 0.805 and
a continuity error of 6.6 × 10⁻¹¹ this point is unacceptable. Its last 100-step
mean is 0.014567 and still falling. Pressure transients and slow iteration
convergence contaminate the nominal grid difference. Treat the observed
discrepancies as conditional, without assigning an exact fraction to turbulence.

### Farfield and Reynolds controls on the clean subset

At a fixed 4,800 steps the wake exit x/c = 501, 214.7 and 92.3 cases give Cd
0.009587 (−20.18%), 0.009761 (−18.73%) and 0.010228 (−14.84%). The leading-edge
first spacing stays at 8.024 × 10⁻⁶ chord. Trimming deletes only far rows and
wake columns at each end. All four grids pass the mesh check. The pressure part
changes from 0.003626 to 0.004289 while the viscous part goes from 0.005960 to
0.005939. The smaller domain gives a result closer to the experiment. Choosing it
for that reason would mix boundary influence into the validation. Keep the
original farfield. At the measured Re of 5.95 million, that domain gives
Cd 0.009610 (−19.98%) and Cl 1.09463 (+2.23%). A small iteration indicator, a
fine wall spacing and a good lift prediction can coexist with a large drag error.

### Iteration and model controls

![Drag coefficient over fixed iteration budgets](physics/iterations.svg)

On the unchanged RC1 113 × 33, 225 × 65 and 449 × 129 grids, the 6,400-step
repeat recovers the 3,200-step checkpoint, including the preceding 640 steps.
On 225 × 65 the 6,400-step Cd remains 0.009224. On the original 449 × 129,
Cd changes from 0.015486 at 3,200 to 0.012195 (+1.54%) at 6,400. The apparent
agreement masks a previous mean of 0.009695, a final range of 0.002641,
a transverse residual above target and 7,320 aspect flags. The maximum cell
aspect is almost 30 million. Pressure Cd changes from 0.009273 to 0.006021.
No air data, wall treatment, angle or geometry was changed. This isolates an
iteration effect at fixed mesh. The 100-step means pass above and below the
measured value repeatedly. Stopping at one crossing can hide the problem.

The redistributed 449 × 129 run reproduces its earlier 3,101–3,200 block
at Cd 0.01226872, then reaches 0.011493 (−4.31%) for the final fifth at 6,400
steps. The aspect flags remain. On 897 × 65, increasing the budget to 6,400
gives 0.009586 (−20.18%) with a previous mean of 0.009586. That error survives
iteration. On 897 × 129, the same extension takes Cd from 0.016194 to 0.011631
(−3.16%) and Cl to 1.07966 (+0.84%). Pressure Cd falls from 0.010330 to
0.005404 and viscous Cd goes from 0.005864 to 0.006227. The preceding Cd mean
is still 0.011964. The 1% drift rule rejects a convergence claim at 6,400.
The last 100-step mean alone, 0.011607, hides that longer change.

Changing the wall treatment on 897 × 65 at 3,200 steps again barely moves
high-angle SST drag. The SA cases with the low-Re wall give Cd 0.012448 on
225 × 65, 0.010463 on 897 × 65 and 0.014195 on 897 × 129. The two denser
cases still drift. At 4.04°, the SA discrepancy changes from +18.66% on
225 × 65 to +3.90% on 897 × 65. The apparent improvement at one incidence
or on one grid is insufficient to change the default closure.

### 9,600-step confirmation

| 10.12°, redistributed | Cd | Previous Cd | Cl | ΔCd vs Ladson | ΔCl vs Ladson | Numerical screen |
|---|---:|---:|---:|---:|---:|---|
| 897 × 129, SST, Re 6 million | 0.011600 | 0.011607 | 1.07989 | −3.42% | +0.86% | Pass |
| 897 × 129, SST, Re 5.95 million | 0.011615 | 0.011619 | 1.07958 | −3.29% | +0.83% | Pass |
| Cut to 865 × 121, SST, Re 6 million | 0.011631 | 0.011631 | 1.08200 | −3.16% | +1.06% | Pass |
| 897 × 129, SA, Re 6 million | 0.011822 | 0.011978 | 1.09434 | −1.56% | +2.21% | Review Cd drift |

These are fresh starts. The full nominal SST case repeats Cd 0.016194 at
3,200 and 0.011631 at 6,400. At 9,600 it has pressure Cd 0.005374 and viscous
Cd 0.006226. The final Cd range is 1.16 × 10⁻⁶. The clean mesh, sub-unit y+
and load stability now support using this case as a reproducible **section
regression point**. On the last field the leading 5% of the foil contributes −0.115558
to pressure Cd, the middle through 75% contributes +0.118574 and the rear
contributes +0.002357. Drag is the small remainder of large opposing terms.
A small pressure distribution change can move Cd substantially. This check
uses the final field, separately from the reported window mean.

Shortening the domain changes drag much less on this subset than on
897 × 65. Using the measured Reynolds number makes a small change after
convergence, even though its 3,200-step checkpoint differs.

On 897 × 65, the stable SST discrepancy still exceeds 20%. Reducing the
normal spacing changes the estimated pressure drag substantially. This
sensitivity exceeds the observed effect of matching Re or moving the outer
boundaries on the denser subset. The smaller SA discrepancy at 9,600 comes
with a larger lift difference and remaining Cd drift. The evidence supports
a large iterative component and a separate spatial component. It does not
yield a unique residual model error. Test a further independent series in
the normal direction before claiming mesh independence. Keep these
observations specific to the stated section, flow and angles.

![Changes in drag under refinement, remeshing and model changes](physics/drag.svg)

## Vehicle controls

![Ahmed discrepancy by mesh](physics/ahmed.svg)

At 25°, the fixed-floor Medium control has Cd 0.32099 (+7.35%) and Cl 0.25932
(−24.83%). A second launch gives 0.32106 and 0.26006. Surface halves the nominal
body spacing and changes neither the background nor the requested layer count.
First Surface Cd 0.29883 (−0.06%) coexists with Cl 0.28982 (−15.99%). A repeat
gives 0.29857 and 0.28913. In contrast, the initial clearance-only refinement
produces 0.30688 and 0.26589. Measured part y+ means fall from 215 to 151, while
maxima are still 582 and 493. Whole-floor means exceed 2,300. Face-based means
change as faces are added and cannot characterize the local floor under the body.

The original Medium clearance multipliers 1, 1.5 and 2 give Cd 0.32120,
0.31960 and 0.31931 and Cl 0.26038, 0.26077 and 0.26260. Those shifts include
a change of mesh alignment and of the incoming floor layer. The moving-road
control on the same shape gives 0.31149 and 0.24774 under different physics.

The aligned controls enlarge the negative and positive limits by whole background
cells and keep the floor fixed. For Medium, the 1.5× and 2× controls give
Cd 0.31976 and 0.31947, Cl 0.26192 and 0.26364. For Surface the pairs are
0.29750, 0.29716 and 0.29065, 0.29155 respectively. A separate lateral centring
of the original width gives Cl 0.27044 on Medium and 0.29366 on Surface.
Centring changes the orientation of neither body nor axes. It changes the lateral
position of the background grid relative to the shape and the two side clearances.
The Medium lift change is large enough to compromise small design comparisons.
None of these probes independently prescribes or measures the inlet floor layer.

The Surface clearance series 1, 1.5 and 2 gives Cd 0.29883, 0.29756, 0.29694
and Cl 0.28982, 0.29052, 0.29124, with warnings. Doubling requested Surface
layers to four achieves 3.35 on average. The mean part y+ falls to 116 while the
maximum remains 489. Cd 0.29497 and Cl 0.29192 accompany a lift drift warning.
On the 500-step controls, the two requested layers average 1.84 on Medium
and 1.89 on Surface. The final percentage in the log is a thickness fraction.
It cannot be read as a percentage of faces with full layers.

Changing SST to standard k–ω on Medium gives Cd 0.64687, consistent with the
pilot 0.64696. On Surface it gives 0.66051. Both pass the native numerical checks.
The discrepancy calls for a model-sensitivity warning. Neither result identifies
the effect of an individual turbulence term, support, wall law or inlet profile.

Fine 25° reaches 1,144,115 cells and an average 2.85 layers of three. Part y+
has mean 66, maximum 286 and minimum 2.86. Ground mean is 1,763. At 197 steps
Cd 0.26163 and Cl 0.29252 still carry a lift excursion. The Fine 26° run stops
after 153 steps with Cd 0.26592 and Cl 0.30633. Both transverse residuals exceed
even the force-stop threshold. Cd, Cl and Cs drift. This positive lift difference
does not qualify as a deciding vote between Medium and Surface.

### A floor diagnostic with measured velocities

Four Surface cases use 25°, Re 2.784 million, 500 iterations, the same flat
floor and the same inlet. The upstream line is 400 mm ahead of the nose,
equivalent to 1.444 m ahead of the base. This is the station discussed for
the 30 mm **numerical** ERCOFTAC boundary-layer specification in Meile et al.
It does not establish a measured Graz velocity profile. The second line runs
through the 50 mm passage at mid-length. Both are 0.1 mm off centre. Read the
underlying cell value directly with the OpenFOAM [sets sampler](https://doc.openfoam.com/2606/tools/post-processing/function-objects/sampling/sets/).
This avoids mistaking smooth interpolation for actual resolution. See the
[raw v2506 samples](physics/ahmed-floor.json) at 5 mm intervals upstream and
2 mm intervals under the model.

| Probe | Mesh change | Floor y+ mean | Ux in the upstream cell at 1 mm, m/s | Cd | Cl |
|---|---|---:|---:|---:|---:|
| profile | None | 2,374 | 35.76 | 0.29874 | 0.28982 |
| floor | Four floor prisms | 778 | 35.13 | 0.29728 | 0.29911 |
| passage | Local level 5 through approach and gap | 1,017 | 34.48 | 0.28850 | 0.29466 |
| combined | Both | 314 | 25.61 | 0.29096 | 0.30856 |

Only two different velocities occur at the 21 upstream positions on the
reference mesh. The first 18 samples share one cell value. Four floor layers
alone change lift by more than the first Surface 25° to 26° difference.
Changing passage resolution also changes the load. The combined run misses the
strict residual targets for all three velocities, pressure and k. It still
has lift excursions and a floor y+ maximum above 4,400. Its closer Cl cannot
justify making this a new default. Probe results mix spatial resolution,
changes in wall treatment, remeshing and incomplete iterative convergence.
Use matched floor measurements before attributing the remaining lift error
to any one of these causes.

### Decision on A/B

![Drag differences with the pair iteration indicators](physics/cd-pair.svg)

![Lift differences with the pair iteration indicators](physics/cl-pair.svg)

The primary Medium ΔCd of +0.000435 is below the observed control indicator
0.003410. The Surface ΔCd is +0.001218. ΔCl changes sign from −0.010069 to
+0.006944, and the same conflict recurs on an independent pair. The first lab
control at a full 500 steps per mesh retains opposite lift directions. The new
**Use all iterations** option reproduced all four requested budgets through
the ordinary Web writer. On this second set of independently meshed runs,
Medium Cl goes from 0.26192 to 0.26833. That reverses the earlier Medium direction.
The 26° lift indicator is 0.02470 and Ux, Uy, Uz and k miss their targets. Surface
Cl goes from 0.28991 to 0.29804 with all three force checks passing. A consistent
answer within Surface alone cannot resolve the cross-mesh discrepancy.
In a separate experiment, delaying the force stop and including Cs changes
the Medium 26° Cl to 0.27758 at 322 steps, with drift still flagged. A delayed
threshold does not guarantee a stable answer. **Do not choose a slant from
these differences.**

For each metric, take the larger of the peak absolute departure from the mean
over the last fifth and the absolute change from the previous fifth. Sum the
two indicators for A and B. For an independent repeat or refinement use the
larger pair sum plus |Δ₂ − Δ₁|. Mark a change within that indicator unresolved.
Report a sign reversal even when the magnitude is small. Suppress the percentage
near a zero or unstable denominator. This deliberately conservative screen is
descriptive. It has no confidence level. It excludes errors common to both
grids, model bias and tunnel mismatch. One repeat cannot supply a variance model.
Different local refinement, layer counts, non-monotone changes and residual
drift preclude an observed order of convergence or a defensible Grid Convergence Index here. See the [NASA grid convergence guidance](https://www.grc.nasa.gov/www/wind/valid/tutorial/spatconv.html).

An independent control requires four distinct runs, the same saved geometries
and variant identities in order, and a matched second B linked to its A.
Actual domain, references, background, stop policy, cap, solver, process count
and build must agree. Medium and Surface isolate body refinement. Fine changes
the background and is a separate study, outside the UI's strict control check.
A shape that has no valid final loads cannot produce paired deltas, pressure
maps or CSV. A warning accompanies any diagnostic comparison requiring review.

## Using the GMK profiles

Start with the purpose of the calculation. Check that the input really is a
closed aerodynamic body and includes the components which generate the force.
Record air data, wall motion, the orientation and the physical reference area.
Save A and match B. Keep a copy of the complete history if a gate fails.

| 25° Ahmed, first run | Cells | Steps | Wall s | CPU s | Peak MiB | Disk MiB | Appropriate use |
|---|---:|---:|---:|---:|---:|---:|---|
| Coarse | 10,283 | 117 | 5 | 8.6 | 117.1 | 12.1 | Inspect geometry, axes and setup. Cd error +54.59%. |
| Medium | 65,875 | 178 | 16 | 51.9 | 270.3 | 62.8 | Establish the baseline and repeat it. |
| Surface | 159,894 | 175 | 32 | 116.2 | 465.0 | 114.7 | Repeat the pair with finer body cells. Inspect layers. |
| Fine | 1,144,115 | 197 | 373.3 | 1,471.5 | 2,340.7 | 612.8 | Separate study. Cd −12.50%, Cl −15.21%. |

For a budget without early termination at 500 steps, the same 25° fixture
took 26.0 s on Medium (92.7 CPU s, 270.2 MiB peak, 62.2 MiB disk) and 59.1 s
on Surface (224.9 CPU s, 450.6 MiB peak, 115.5 MiB disk). The 26° runs
took 26.0 s and 62.1 s respectively.

The last three profiles still require a wall review. Medium to Surface is a
controlled change in local spacing. Use the same explicit iteration budget on
both if investigating a small difference. Review the residuals and extend the
budget if the windows disagree. Review the mean and extremes of y+ for every
wall and the achieved layer counts. An increase to Fine changes several inputs
at once. There is no cost tier with a demonstrated percentage accuracy.

The four-process timings include meshing, solution and post-processing. The
first pilot used a coarser wait interval than the later one-second status
checks. CPU is cumulative processor time. The cgroup peak includes cached file
pages. Disk is the logical size of the case retained at completion. The section
driver uses one solver process per case, reports maximum child RSS and counts
allocated file blocks. These metrics have different scopes. Batch peak memory
in the receipt includes activity outside the individual solver. Queue time,
source checkout and image preparation are separate. Times are observations on
the GMK lab, with other services running. They are unsuitable for extrapolating
a full car from a box or a bluff body.

| 2D reference task | Nodes | Steps | Wall s | CPU s | Max RSS MiB | Disk MiB |
|---|---|---:|---:|---:|---:|---:|
| Short 4.04° SST regression | 225 × 65 | 3,200 | 66.2 | 66.3 | 90.8 | 9.2 |
| Refined 4.04° SST check | 897 × 65 | 3,200 | 429.3 | 429.4 | 170.9 | 23.9 |
| 10.12° low drag counterexample | 897 × 65 | 6,400 | 696.3 | 695.9 | 170.6 | 28.3 |
| 10.12° matched-Re SST confirmation | 897 × 129 | 9,600 | 3,249.0 | 3,247.5 | 298.1 | 52.9 |
| 10.12° nominal-Re SST confirmation | 897 × 129 | 9,600 | 3,370.0 | 3,347.4 | 298.4 | 52.9 |

The longest group was one queued job with four single-core containers, capped
at 2 GiB each. Run it separately from other lab jobs. Use the short regression
for a routine check, with the longer controls after numerical changes. Exact
logs, host load and mesh composition can change elapsed times. The independent
driver is unavailable as a Web mesh preset.

## Functional verification

[Full receipts, negative cases and installed controls](physics/verification.json)
retain the source hashes and independent gates for the two image histories.

The tested application and lab revision is
[db358634f5793af00d0e872af016f8392ef1a5fc](https://github.com/FlappedEar/AeroCAD/commit/db358634f5793af00d0e872af016f8392ef1a5fc).
The branch starts from documented RC1 `7c08824` with application `fb476d1`.
Both full builds pass independently. Per build, 614 CTest cases, 46 worker
cases, two real OpenFOAM box tests, the Ahmed regression and 226 gateway
tests passed. The temporary Chromium catalogue passed 146 cases and skipped
two that require an installed server. Installed runs are listed separately
below. The gateway reports a Starlette client deprecation and the intermittent
subprocess disposal warning tracked in
[CAD-448](https://kozucharkadiusz.atlassian.net/browse/CAD-448). Both builds
recorded the latter during the injected solver-failure test. Its collection
site alone does not identify the creator of the transport.

| GMK job | From | Observed on the isolated installation |
|---|---|---|
| `20261226T113420-1160ebb1b4` | `fb476d1` | Two installed browser tests including the four-run control. Historical 229-step coefficients, loads and case signature identical after upgrade, rollback and return. Idempotent RC1 request replay. New fixed 300-step Surface run with 1.89 average layers present again on return. |
| `20261226T113422-181bb8d982` | `4ed31f8` | Original M4 solve. Upgrade, edited and saved B with deflector, assembly solve and restart. Installed comparison, both histories and field digests. Both designs checked again after rollback and return. |

Both builds exercise backup and restore-check on saved revisions and assets.
The solver histories and field digests use the surviving lab job directory.
The test does not restore deleted solver folders from backup. The M4 preflight correctly
refuses the deliberately broken separate outline fixture. The test accepts
that part-count change only for that disposable fixture. Never generalise
that override to a real project. The legacy binaries are used only to
read the original work. M4 has no variant switch. RC1 predates the Surface
profile. The return to the newer version verifies the new data. The
[return screenshot](../images/m6-physics/restored.png) shows an unsaved
indicator after explicitly toggling A and B. The test verifies a clean
saved B before switching. Switching edits the active variant. No staging
or operator project was used in either build.

The raw-field fixtures run at 25 m/s and 8° yaw. In the free-air 5° incidence
control, 1,530 wall samples give a maximum readback discrepancy of 3.33 × 10⁻¹⁶.
The moving-road control uses zero incidence and 1,538 samples, with a maximum
7.16 × 10⁻¹⁵. These are the maxima across the values checked by the test.
They verify conversion and readback within numerical precision. They cannot
establish the physical accuracy of the pressure field.

The optional fields `quality.stationarity`, `quality.prismLayers` and
`summary.iterationIndicator` use the existing response envelope. Saved cases
without `fixedIterations` retain the automatic stop policy. The Surface option
adds a mesh choice. Existing indices and project files keep their meanings.
The feature branch is awaiting independent acceptance. No main, staging or
user project changes were made.

### What the browser evidence shows

- [Earlier Ahmed report](../images/m6-physics/ahmed-before.png) and
  [current report](../images/m6-physics/ahmed.png). Playwright replays the
  actual GMK Ahmed reductions with temporary browser run IDs. Both repeats
  expose unresolved drag and opposite lift directions. The original 165 px
  warnings area concealed several messages. The new report uses the full
  column and omits the curve legend when no histories were provided.
- [Controlled edge cases](../images/m6-physics/sensitivity.png). This
  deterministic fixture covers sign, a denominator within the variation of
  A, and missing load components. CSV, Markdown and JSON are downloaded
  and checked. Altering the control geometry excludes it. Altering just the
  stop policy invalidates the pair.
- [Installed solver and an assembly](../images/m6-physics/loads.png).
  The public dome scan is deliberately open. Its warning, time histories,
  pressure scales, restart behaviour and exports exercise the product.
  The forces do not represent a validated shell.
- [Four installed solves on a closed box](../images/m6-physics/refinement.png).
  A is 480 × 200 × 125 mm. A second saved variant is 0.1 mm taller. Reference
  area is fixed at 0.025 m² and speed at 20 m/s. Both pairs reach exactly 300
  steps, with warnings. The installed browser verifies geometry identities,
  actual domains and the indicator values in the export. In the earlier
  four-run trial, Medium ΔCd was +0.005643 and Surface +0.001338, both inside
  the combined 0.033949 indicator. The full RC1 rehearsal gives −0.003791 and
  +0.001592. The indicator is 0.033495 and the direction reverses. This
  repeatability issue makes the smaller physical change uninterpretable.
  There is no experimental coefficient target for this box.

## Next validation work

1. Keep the 2D section separate from the 3D product. Use a matched sequence
   with resolved leading edge, wake and wall spacing, and check face pressure
   and skin friction against independent traces. Track the apparent onset of
   turbulence. Reproduce the experimental trip and Mach condition before
   attributing any remaining bias to a turbulence formulation.
2. Measure the incoming floor profile and test-section pressure gradient.
   Use the experimental support geometry and facility dimensions. Check
   blockage, local wall data, the rear slant and the underbody in the same
   coordinate system. Compare wake velocities and surface pressures in
   addition to integrated loads.
3. For separated flow, compare a time-resolved model with independently
   tested time step, discarded initial transient and sampling duration.
   SIMPLE iteration fluctuations are not time-resolved flow statistics.
4. Repeat small A/B differences across meshes and independent meshing
   launches. Keep both designs in each uncertainty study. Only consider
   a numerical bound after iterative error is small, systematic refinements
   show a consistent trend and the experimental uncertainty is known.
   Recheck those limits on a representative, closed assembly. Aerodynamic
   sign-off and unattended design selection remain outside the evidence.

# AeroCAD Web: browser client

![A test scan in the browser client](../images/web-viewport.png)

[web/](https://github.com/FlappedEar/AeroCAD/tree/main/web) is a React and TypeScript application that draws
with Three.js (WebGL 2). It holds no geometry kernel: every number comes from the server.

## What works

- Wait for the project list or a login prompt. Sign in if needed, then create or open a project.
  If the list fails to load, use *Retry* to request it again.
- Import by button or by dropping a file on the window. STL, OBJ, PLY and BREP files carry no unit, so the import
  asks.
  Several files are uploaded and read one after another; a bar shows the progress and *Cancel* drops the rest. The project cannot be left before. A damaged file
  is named and the others are still imported.
- Parts with visibility and names, triangle count, size in mm, source file.
- Undo, redo, save with a visible state. Leaving with unsaved changes asks first.
- Other tabs follow every change and every save. A change made against an old state is refused, and the current
  state is shown.
- Saving while a name is being typed takes that name first; Escape drops it. Leaving the page
  with a typed name asks first; going back to the project list submits it.
- When another tab renames a part while its name is being typed here, or the server refuses a name, the project
  keeps its name and a message offers the typed one. Nothing is saved, and the project stays open, until
  that is accepted or dismissed.
- A right click on a part, in the view or in the list, opens its menu: show or hide, isolate, zoom to it, rename,
  duplicate, delete and colour. Each is one undo step.
- *Isolate* shows one part and hides the others. *Exit* above the list shows again exactly those it hid. It ends when it
  is undone and is saved with the project, like in the desktop application.
- When every part is hidden the status bar says so and offers *Show all* (one undo step per part).
- Use **Wind tunnel** to preview a case, run a component or assembly and follow its residuals, mesh and forces.
  The solver continues after you close the page. Open a finished run for pressure, sections and streamlines.
  [Freeze the setup for a second variant](solver.md#match-two-designs) to inspect differences and export a report.
- Measure (I): one click gives position, length, area, radius and, on solids and closed meshes, the wall thickness; a
  second one gives the distance, ΔX, ΔY, ΔZ and the angle. *Whole part* picks parts and tells whether two solids
  overlap. Points are measured on the original scan, also while a preview is shown. A measurement
  disappears with any change of the project. *Keep in view* makes it a dimension: it is drawn in the view, follows its
  parts, also when they are moved, turned or scaled, and is saved with the project. It is hidden while one of its parts is. It is no undo step; the panel lists the dimensions and removes them.
- *Create* starts a [sketch](#sketches), makes solids from sketches or by numbers, holes and threads, and copies bodies; *Modify*
  changes bodies, their edges and their faces; *Construct* makes planes and axes. See [Features](#features). The view shows the
  result while numbers are typed, and a size that does not fit is said at once. *OK* (Enter) is one undo step; *Cancel*
  (Esc) leaves the project as it was. Edges and faces are clicked in the view, and a second click leaves one out again. Fields take
  expressions such as `2 * 3` or `1 in`.
- An imported part becomes a body with *Convert to body* in its menu, or from the message when a tool needs one. This is a
  step of its own; the desktop application does it silently while the dialog is open.
- The timeline below the view: a double click or Enter edits a feature, F2 renames it, Del deletes it, dragging moves it, and the
  marker rolls back what comes after it. A right click also suppresses. A feature that fails is red and says why.
- Section: a plane parallel to XZ, YZ or XY, moved with a slider or a number, hides one half. The curves of the cut, its
  length and its area come from the original geometry. It is filled where its curves are closed, also in a tube without
  ends; the cut of an open scan is only a curve.
  Clicks and measuring ignore what is cut away; the filled cut is in front of what lies behind it. The section stays
  while you measure and is not saved.
- Heat map: colours a part by its distance to another one (red outside, blue inside) or by its wall thickness (red thin, grey
  where there is no wall behind). The panel shows the extremes, the mean and the share within a tolerance; the scale is
  automatic or typed. The values come from the original geometry, also while a preview is shown. The map stays while other tools are
  used, is computed again when a part changes, and is not saved.
- Scan tools for the selected part: *Mesh* lists open boundaries, flipped, non-manifold, duplicate and degenerate
  geometry. *Repair* fixes it and fills holes up to a number of edges. *Units and scale* converts a file that was read
  in the wrong unit, or scales the part so that two picked points have their true distance. *Orient* turns a picked
  flat area onto a world plane, puts the part on the floor or centres it. Every step can be undone; the uploaded file
  stays as it is. A part of an unlikely size gets a warning, also before a wind tunnel run, as does a part that is not closed.
- Move (M): arrows move the selected part along X, Y and Z, rings turn it, the square in the middle scales it. With Shift
  the steps are whole millimetres, 15° and 5 %. The same values can be typed. *Lay on face* puts a clicked face on the
  ground, *Face front* turns it to the front. The part is shown there at once, and *Done* makes it one undo step; saving,
  selecting another part or closing the panel does the same, *Cancel* and Esc put it back. For a body of
  the timeline the step is a *Move body* feature, which can be edited there. While a move is pending, the toolbar
  shows *Unsaved changes*. Click *Undo* or press Ctrl+Z to cancel just the preview. After *Done*, *Undo* and *Redo*
  act on the whole move. Save before closing the browser. The saved timeline retains the pivot and rotation axis
  across restarts. If recovery is offered, restore the copy and save it to keep the newer steps.
- Select area: *Region* takes the smooth surface around a click up to sharp edges, *Lasso* what is drawn around, *Brush*
  what is painted. Each makes a new selection, adds to it or removes from it; *Grow*, *Shrink*, *Invert* and *Clear*
  change it. The original triangles are selected, also while a preview is shown. The area is orange, is saved with the
  project, and every step can be undone.
- Fit a surface, in the same panel: *Smooth surface* makes one exact surface on the selected area, *Patches* splits the
  area (or the whole scan) at its sharp edges and sews the surfaces together; a closed scan becomes a solid. You choose the
  tolerance and see the largest distance to the scan when it is ready and in the properties of the part. A bar shows the
  progress and has *Cancel*; work in the project goes on, and the fit goes on when the browser is closed. As in the desktop
  application the scan is hidden after *Smooth surface* and its area is no longer selected; one undo takes all of it back. Cancelling patches of a whole scan can take some seconds: patches
  that were begun are ended first.
- What the fit offers besides the tolerance: the angle at which patches split, *Blend rings* (how far patches reach past
  their seams to meet smoothly) and the *Method* that lays the area flat for a smooth surface.
- Offset and thicken a fitted surface: *Offset or thicken* in the menu of the part, or in the same panel. *Offset* makes a
  copy at a distance, for example a clearance to a body. *Thicken* makes a closed solid and hides the surface inside it;
  one undo takes both back.
- Unsaved changes are copied within a minute and when the server stops or is updated. After a crash or a restart the
  last save opens and a message offers the copy: *Restore* continues with it as an unsaved change, *Discard* deletes
  it. Until then it is kept, also when the work goes on or is saved.

## Design variants (CAD-377)

In the Parts sidebar, **Duplicate** copies the current design and activates the copy. Give it a
name with **Rename**. The selector opens any variant. **A/B** returns to the previous one.
The camera stays in place. Finish drawing, applying a move or editing parameters and exit
isolation before switching. An open feature preview is discarded when switching. A switch
in another tab also clears the current tool and selection.

Try duplicating a dome scan and making a lip on the copy. **Compare** shows differences
from the chosen reference to the current design, including new or removed features, changes
to feature settings and named parameter expressions, new names of steps, another order of the
same steps and another place of the timeline marker. The comparison does not compute geometric
deviation, changes to individual sketch curves or aerodynamic forces.

Each variant keeps which parts are shown in it, and the names and colours of the parts that its
timeline makes. A copy starts like the design it was copied from. Imports are shared: their shape,
place, name and colour are the same in every variant. Each variant controls visibility separately.
A later import starts visible in other variants. When opening an older project, each variant starts
with the saved settings even if you edit the active design before the first switch.

The bin beside **A/B** deletes a variant that is not shown now. Finished wind tunnel runs stay. Undo brings
the variant back. Save the project to keep all its variants.

### Deleting a scan that parts are built on

Deleting an imported part that steps of the timeline need asks first. The question lists the steps
and the parts they make, in every variant, also in those that are not open. *Cancel* is chosen
until you decide otherwise, so Enter and Esc keep the scan. After *Remove anyway* these steps fail and
their parts are gone, in all listed variants. One undo brings the scan and all of them back. A step
marked *may change* joins, cuts or intersects whatever body it touches, so it is not certain that
it needs the part. A sketch drawn over the scan is not listed: it stays as it is, but no lip or fin can
be made from it without the scan. When the project was changed in another tab while the question was open,
nothing is deleted and you are asked to try again.

## Features

| Menu | Features |
|---|---|
| *Create* | Extrude, Revolve, Sweep, Loft, Part on surface, Fin on surface, Rib, Web, Box, Cylinder, Sphere, Torus, Coil, Pipe, Hole, Thread, Mirror, Rectangular pattern, Circular pattern, Pattern on path, Boundary fill |
| *Modify* | Trim surface, Press pull, Fillet, Chamfer, Shell, Draft, Scale, Combine, Split body, Split face, Replace face, Delete face, Move body, Align, Parameters |
| *Construct* | Plane, Midplane, Tangent plane, Plane along path, Axis |

- Wherever a plane is asked for, choose XY, XZ or YZ, or click a flat face or a construction plane. For an axis choose X, Y or Z, or
  click an edge, a round face or a construction axis. The line that was taken is drawn.
- Fillet, chamfer (equal distances), shell and press pull have an arrow at the edge or face you clicked: drag it to change the size,
  or type a number.
- A hole goes where a flat face is clicked, or to every point of a sketch. A loft goes through sketches in the order of the list.
  The tools of *Combine* and *Boundary fill* can be imported parts, also scans.
- *Modify*, *Parameters* lists the user parameters: a name such as `width` for a size. Fields of features and dimensions of sketches
  take it, also in an expression such as `width / 2`, and follow when it changes. A change is one step of undo. When a
  parameter is removed that something uses, those features turn red and say which name is missing. *Save* also
  commits the expression you are editing. If it is refused, correct the expression or press Esc to
  discard it before saving again. Use *Add* to create a new parameter.

## Sketches

*Create*, *Sketch* asks for a plane: XY, XZ, YZ, a construction plane, or a click on a flat face of a body, with an offset
if you type one. A click on a scan, a fitted surface or a curved face works too: the sketch then lies over the area about the click, or
over the selected area if you choose that. *Across the surface, for a fin* stands it on the surface, turned by *Angle*, and the line of the
surface is drawn in the sketch. The view then looks straight at it and the line tool is ready. A double click on a sketch in the timeline
opens it again: what was made from it is rolled back until you finish, and comes back however you leave it.

- Tools: line, rectangle (two corners, from the centre, 3 points), circle (centre, 2 points, 3 points, tangent to 2 or 3 curves), arc (3 points,
  from the centre, tangent, elliptical), polygon and slot with their variants, slot along an arc, ellipse, conic, spline through points or by
  control points, text, airfoil (a NACA code or a .dat file) and point. The panel says what the next click is for.
- Clicks snap to ends, centres and the origin within 10 pixels, or else to a grid that follows the zoom. Lines go on from each
  other until one meets an existing point. A drag with the left button draws rectangles, circles and polygons too.
- Type a number while drawing and it goes to the size (width, length, diameter); Tab goes to the next one and Enter or a
  click draws it towards the pointer. Expressions count, such as `2 * 5` or `0.5 in`; `12,5` is 12.5. What cannot be read is
  refused, and nothing is drawn.
- Turning, moving and zooming the view never draw anything, also with one finger, two fingers or a tool of the navigation bar.
- Every curve is one step of undo. With *Select* (Esc ends a tool) clicks choose curves and Delete removes them.
- With *Select* a point can be dragged: the constraints hold and the sketch follows while you drag. Esc puts it back. One drag is one
  step of undo.
- *Constraints*: take one and click what the panel asks for. A dimension offers the size as it is; type another one or an expression
  and press Enter. One line gives its length, a second click makes that a distance or an angle.
- Constraints and dimensions are shown at their curves and listed in the panel, with the degrees of freedom that are left. Click one
  to see what it holds, to type another value or to delete it. A sketch without freedom turns black (white in the dark theme). What
  contradicts the others is refused, and the message says why.
- *Modify*: trim, extend and break show the piece under the pointer; fillet and chamfer show the corner, and their size is a
  dimension afterwards. Offset, mirror, move, copy, scale, stretch and the two patterns take the chosen curves, or let you click them,
  and show the result until OK. Project takes edges of a body, intersect the cut of a body with the plane of the sketch.
- *Extrude* and *Revolve* show the closed areas of the sketch: click those you want, and the solid is shown at once. An
  extrusion goes one way, both ways, up to a face or a part, or through everything, and its arrow can be dragged; past the
  sketch it changes the direction. Click a line of the sketch, or choose X, Y or Z, as the axis of a revolution. What starts
  on a face of a body is joined to it unless you choose something else.

| Key in a sketch | Action |
|---|---|
| L, R, C | Line, rectangle, circle |
| D | Dimension |
| T, O, M, P | Trim, offset, move, project |
| X | Makes the chosen curves construction lines, or normal again |
| E | Finish and extrude |
| Enter | Draw with the typed size; end a spline |
| Esc | Ends the curve, then the tool, then the choice, then the sketch |
| Delete | Removes the chosen curves or the chosen constraint |

Like the desktop application, the client snaps to points and to the grid and adds no constraints by itself while you draw.

### Make a lip or a fin on a scan

Select *Create* → *Sketch* and click the scan where the part should sit. For a lip, draw a closed
outline over the scan. Finish the sketch, then select *Create* → *Part on surface*. Set the thickness
and the side that receives it: *Outside*, the side you drew from, unless you choose another one. An end thickness above zero tapers the part. Set a ridge height to
reveal the crest position, width and fade distances. Use the longer side or choose a sketch axis.
Ridges and tapers require scan data.

For a fin, select *Across the surface, for a fin* before clicking the scan. Draw a closed outline
whose root crosses the surface line. Finish and select *Create* → *Fin on surface*. Set thickness
and root fillet. Increase the count to set the spacing, or mirror across a symmetry plane.
Check the preview and warnings, especially where a fillet has to shrink.

Both tools start from the selected or most recent sketch. *On the scan* offers the one that the sketch is for,
or to draw one that lies on the scan. By default the part includes every outline, including those you
draw later. Click in the view or use the list to select specific outlines. They stay selected by their
position. If you delete the other outlines and edit only the thickness, new outlines still stay out.
To include future outlines again, clear the selection and select all outlines. If an outline moves
away from its selected point, the step turns red. Choose again. Each outline shows its area in mm².
The result follows the surface recorded by the sketch. *Cancel* discards the preview. *OK* adds one
timeline step, including any repeated fins. Double-click the step to change its dimensions.


### Trim a surface

Fit a surface on the scan and draw a closed sketch over it. In *Modify* → *Trim surface* choose
the exact surface, sketch and outlines. Keep the inside or outside and decide whether to extend
the fitted surface to the projected boundary. The original remains available. Double-click the
trim step to change the selection. Use *Offset or thicken* on the result to add clearance or thickness.

### Check a file and try it in a new project

1. Switch to the desired variant. Select one part and open *Export*. Confirm its name, number
   and revision. A hidden part can still be selected explicitly.
2. Choose binary STL for triangles or STEP for exact geometry. Click *Check export*. Mesh-only
   scans cannot be written as STEP. A bar shows what is being checked and has *Cancel*. Closing the
   panel ends the check too. The project can be used meanwhile, but only one import, surface fit or
   check runs at a time. Inspect the warnings, including any checks the engine could
   not finish. An open scan may be useful for reference but does not enclose a printable volume.
   The STL mesher targets a deflection of 0.1 mm or less. The panel reports the largest deviation
   sampled at facet centres and edge midpoints before mesh repair. Other points may differ by more.
3. Correct the design or acknowledge the displayed warnings before downloading. Steps of the timeline that
   failed or are rolled back are among them, because the file lacks what they make. A change to the
   selection, format or project requires a fresh check. The file is named after the part and, when
   there are several variants, after the variant. When two parts or variants would give the same filename,
   or the name is too long, the numbers of the variant and the part come first, for example
   `v2 p5 - Deflector - B.stl`.
   Save the project independently.
   Chrome can block a download over HTTP. Check the downloads list before relying on the file.
   If blocked, leave browser protection on and wait for a trusted entry point.
4. Create an empty project for each file. Import STL in millimetres. STEP includes its units.
   Compare the three dimensions against the source. The Web trial allows at most 0.1 mm per axis.
   Check the imported part for a watertight mesh and, for STEP, a valid B-rep.

A successful round trip says nothing about the strength or printability of a particular wall.
File sets and 3MF are scheduled for M7.

## Navigation

The same as in the desktop application ([UI](../ui.md)):

| Input | Action |
|---|---|
| Left click | Select the part; on the background, clear. The part under the pointer is tinted before |
| Right click | Menu of the part |
| Right drag | Orbit about the point under the pointer |
| Middle drag, Shift + right drag | Pan |
| Shift + middle drag | Orbit |
| One finger, two fingers, tap | Orbit; pan and zoom; select |
| Wheel, trackpad pinch | Zoom towards the pointer |
| Double click | Fit the part; on the background, fit all |
| F6, F2, V, M, Delete | Fit all, rename, show or hide, move, delete |
| I | Measure; Esc clears the measurement, then closes the panel |
| 1, 2, 3, [ and ] | While *Select area* is open: region, lasso, brush, smaller and bigger brush; Esc closes it |
| Esc | While points are picked for the scan tools: ends the picking |
| Ctrl/Cmd + Z, Shift + Z or Y, S | Undo, redo, save |

The **ViewCube** at the top right shows where the view looks from. A click on a face, an edge or a corner looks from
there with the whole model in the picture, a drag orbits, the arrows turn by 90° and the house returns to the start
view. Its faces are reached with Tab.

The **navigation bar** at the bottom has *Orbit*, *Pan* and *Zoom* for the left button, for a mouse without a middle one. A
click still selects or picks a point; a second click on the button ends the tool. Next to them are *Fit all*, *Zoom to
selection*, the change between perspective and **orthographic** view, in which the model keeps its size on the screen, and
the grid.
 The list *Mouse* in the status bar sets what the middle button does: Fusion (the table above), SolidWorks
(orbit, Ctrl pans, Shift zooms) or Blender (orbit, Shift pans, Ctrl zooms); on a Mac, Cmd works like Ctrl. The browser
remembers them, with *Reverse zoom* and *Reverse orbit*. The rows for the right button and the wheel are the same in every scheme.

Swiping with two fingers on a touchpad to pan is not there yet: a browser does not tell a touchpad from a wheel.

## Drawing big scans

Parts up to 400 000 triangles arrive complete. A bigger scan appears first with at most 400 000 triangles
and then with 1.5 million; *Show full detail* loads all of them. A reduced picture always says so.
*Show less detail* goes back to 1.5 million. With a graphics card the same level stays on screen while the camera
moves: on an Apple M2 Pro all 3.2 million triangles of a scan turn with 60 frames per second.

Without a graphics card, for example in a virtual machine or with a blocked driver, the processor draws the view. The
client notices that and draws edges without smoothing. In the software renderer of the lab (SwiftShader, 2026-12-25) a frame
of a scan with 320 000 triangles took 117 ms while orbiting with smooth edges and 17 ms without (median; 95 % within
183 and 83 ms). A smaller canvas helped little (100 ms), so the time goes into the smoothing of many small triangles.
A bigger scan is drawn there with at most 400 000 triangles while the view moves, and with all that are loaded as soon
as it rests. What lies under the pointer is found on the same coarse mesh; a click still asks the full one.

The reduction affects only the picture. A click for a tool is sent as a ray and the engine finds what it hits on the
original geometry, so the same click gives the same point at every level of detail. On 3.2 million triangles the first
click takes 2.1 s, because the engine builds a search index, and the next ones about 20 ms. The section moves with 60
frames per second, and its curves follow 0.1 s after the plane rests. Checking the mesh takes 1.3 s the first time, a repair 3.8 s. The first stroke of the brush takes 2.4 s for the same index, later ones
0.2 s, a lasso 0.5 s and a region of 2.3 million triangles 0.6 s until they show; drawing keeps 60 frames per second. A
smooth surface on 8,700 triangles is there after 1.7 s, 7 patches on the same area after 18 s, and other requests are
answered within 0.15 s while patches are fitted to the whole scan (one Mac, local server).

Small meshes are flat shaded so that facets stay visible; big scans and exact bodies are smooth. What lies
under the pointer is found by drawing a single pixel that holds the part and its distance, so the cost does not
grow into a search through millions of triangles. While the tint follows the pointer over 3.2 million triangles, the
view keeps 60 frames per second (one Mac, Chrome).

## Loading time

Meshes travel [compressed without loss](worker.md#mesh-buffers) and are unpacked by a small WebAssembly decoder that
comes with Three.js. A scan of 3.2 million triangles, development build on one Mac, Chrome with an emulated link,
2026-12-23, before → after:

| Link | First picture | Preview (1.4 M triangles) | Full detail, after that |
|---|---|---|---|
| Size of the mesh | 6.8 → 2.1 MB | 24.5 → 7.1 MB | 57.6 → 16.2 MB |
| 1 Gbit/s, 1 ms (LAN) | 0.41 → 0.39 s | 1.07 → 1.00 s | 1.09 → 0.97 s |
| 200 Mbit/s, 5 ms (Wi-Fi) | 0.63 → 0.48 s | 2.0 → 1.3 s | 2.7 → 1.4 s |
| 20 Mbit/s, 60 ms (VPN) | 3.7 → 1.8 s | 13.9 → 5.2 s | 23.5 → 7.3 s |

`Preview` is the time since the page was opened. These links were emulated by the browser.

The same scan from the home server over a real VPN with 50 to 140 ms delay, before (`0aa162b`, 2026-12-23, one
measurement) → after (`8e521ff`, 2026-12-24, middle of three): first picture 7.0 → 4.1 s, preview 34.9 → 13.8 s, full
detail another 77.6 → 17.3 s (11.9 to 17.8 s). The speed of the VPN itself varies, so only the size is an exact
comparison. A measurement over the home LAN is still open.

## Development

```bash
cd web && npm ci
npm run build          # type check and bundle into web/dist
npm test               # real browser, real mouse and keyboard, real server and engine
npm run dev            # port 8796, passes /api to a gateway on port 8797
```

`npm test` needs the worker and the Python environment from [Gateway API](api.md#development). It starts a server
per test process, restarts it, kills it during a save and kills the modelling process. The same tests run against an
installed server with `AEROCAD_URL` and `AEROCAD_PASSWORD` (see `web/tests/server.ts`).

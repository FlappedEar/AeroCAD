# AeroCAD Web: gateway API

The gateway ([server/](https://github.com/FlappedEar/AeroCAD/tree/main/server)) is the only program the
browser talks to. The machine-readable contract is served at `/api/openapi.json` after login. This page
explains the rules that a schema cannot express.

## Routes

| Route | Purpose |
|---|---|
| `GET /api/health` | The process answers. No login. |
| `GET /api/ready` | Data disk writable, catalogue readable, free space, a worker starts. Without login only `ready` or `unavailable` (503); with login also versions, commit, open and unsaved projects. |
| `POST /api/v1/login`, `/logout` | Password to cookie and back. |
| `GET`, `POST /api/v1/projects` | List, create. |
| `GET /api/v1/projects/{id}` | Parts, bounds, timeline, variants, units, history, revision, save state. |
| `POST /api/v1/projects/{id}/export-check` | [Check one export](#checked-downloads). |
| `POST /api/v1/projects/{id}/export` | [Download the checked file](#checked-downloads). |
| `POST /api/v1/projects/{id}/variants/compare` | Read [design differences](#design-variants) at a known revision. |
| `POST /api/v1/projects/{id}/assets?name=` | Upload a file as the raw request body. |
| `POST /api/v1/projects/{id}/commands` | One action: `import`, `rename`, `set_visible`, `set_color`, `isolate`, `unisolate`, `duplicate`, `remove`, `undo`, `redo`, the [scan tools](#scan-tools), [selecting](#selecting-an-area) and [features](#features-and-the-timeline). |
| `POST /api/v1/projects/{id}/save` | Durable save. |
| `GET /api/v1/projects/{id}/parts/{part}/mesh?geometry=&lod=` | Binary mesh. `geometry` is the digest of the part in the state of the project; `revision=` instead of it works too. |
| `GET /api/v1/projects/{id}/parts/{part}/check?revision=` | What is wrong with a mesh, see [below](#scan-tools). |
| `POST /api/v1/projects/{id}/tasks`, `…/tasks/cancel` | Starts a [task](#tasks): reading an uploaded file, or fitting a surface to a scan. Or cancels it. |
| `GET /api/v1/projects/{id}/parts/{part}/selection?revision=` | The selected triangles of a part as a mesh, at most 400 000. |
| `POST /api/v1/projects/{id}/measure` | Measures what one or two clicks hit, see [below](#measuring-and-sections). |
| `POST /api/v1/projects/{id}/section` | The cut of a plane through the visible parts, see [below](#measuring-and-sections). |
| `POST /api/v1/projects/{id}/parts/{part}/deviation`, `…/thickness` | A part with a value at every vertex, see [below](#dimensions-and-heat-maps). |
| `POST /api/v1/projects/{id}/preview` | What a feature would show, see [below](#features-and-the-timeline). |
| `POST /api/v1/projects/{id}/pick` | The body, edge or face that a click means, see [below](#features-and-the-timeline). |
| `GET /api/v1/projects/{id}/sketches/{sketch}?revision=` | Plane, curves and closed profiles of a sketch, see [below](#sketches). |
| `POST /api/v1/projects/{id}/sketches/try`, `…/sketches/{sketch}/piece` | What a change of a sketch would leave, and what a click on a curve means, see [below](#changing-a-sketch). |
| `POST /api/v1/projects/{id}/evaluate` | `{expectedRevision, expression}` gives the `value` in mm or degrees. |
| `GET`, `POST /api/v1/projects/{id}/simulations` | State of the solver and all runs; start one (`202`). |
| `GET /api/v1/projects/{id}/simulations/geometry/{part}?revision=…` | Native topology check across coincident CAD face seams. |
| `POST /api/v1/projects/{id}/simulations/plan` | Resolve the reference tunnel and background cells without queuing a run. |
| `GET /api/v1/projects/{id}/simulations/{run}` | Immutable run inputs, provenance, histories, checks, summary and available fields. |
| `GET /api/v1/projects/{id}/simulations/{run}/fields/{kind}` | One completed OpenFOAM field as binary ACF1. |
| `POST /api/v1/projects/{id}/simulations/{run}/cancel` | End it. |
| `GET /api/v1/projects/{id}/simulations/{run}/log` | The end of its newest log. |
| `WS /api/v1/events?project=` | Tells that something changed: revision, unsaved changes, and the last save with its time. |

Errors are `{"error": {"code", "message", ...}}`. `code` is stable, `message` is for people. Server paths
never appear in answers.

## Wind tunnel data

Send `part`, `expectedRevision` and `settings` to plan. Add a unique `requestId` to start.
The optional `include` array in settings adds distinct measured bodies from the same
revision. A `match` value selects a finished run from this project. The server takes
the numerical setup from that immutable case, ignoring overrides except the label and
measured members. Resolution can fail when the new geometry crosses the floor or
outgrows the box. A plan returns model-space corners in mm, SI domain sizes, resolved
settings, wheel count and warnings. The solver state, final loads and numerical
checks answer different questions. Only a finished case with complete output
provides a final summary. Missing provenance blocks quantitative comparisons.

Use the returned field metadata to request `surface`, `streamlines` or one
`sectionX_i`, `sectionY_i` or `sectionZ_i`. Unfinished runs return 409.
A missing or invalid sampling result returns 422. The little-endian payload contains

1. Four ASCII bytes `ACF1` and three uint32 values for flags, vertex count and index count.
2. Float32 model xyz triples in mm. With bit 1 set, one Cp per vertex follows.
   With bit 2 set, one model-space velocity triple in m/s per vertex follows.
3. Zero-based uint32 indices. Bit 0 selects directed segment pairs. Otherwise each
   triple is a triangle. The worker checks index bounds and finite representable
   samples, and caps each payload at 2,000,000 points and 64 MiB.

## Revisions and conflicts

Every accepted change gives the project a new **revision**. A change or save names the revision it was
made against (`expectedRevision`). If the project has moved on, the answer is `409 stale_revision` with the
current revision and nothing happens; the browser loads the new state.

Every change also carries a `requestId` chosen by the browser. Repeating a request (after a lost
connection) returns the first answer and does not apply the change twice. The same ID with other content
is refused (`422 request_reused`).

## Saving

1. The worker writes a **new** file next to the earlier ones.
2. A second, fresh worker opens that file. Parts, names, visibility, colours and the digest of all
   imported geometry must match the session. Bodies made by features are rebuilt on opening, so only their
   identity is compared.
3. The catalogue switches to the new file in one transaction.

A failure at any step leaves the previous save in place and the unsaved work in the session. The last 20
saves are kept. Older files are deleted after the switch; when that fails, the new save still counts, the
server logs a warning, and the next start moves the file to `orphans/`.

At most `AEROCAD_MAX_WORKERS` projects (4) are open at once, also when several are opened at the same
moment. The one unused for longest makes room; projects with unsaved changes or shown in a browser never
do, and then the answer is `503 too_many_projects`. The check of a save runs in one more, short-lived process.

Changes since the last save live only in the worker, and as a [copy](#recovery) that is at most a minute older. When it
crashes or the service restarts, the project reopens from the last save under a new revision with `lostChanges: true`, and tabs that
still show the lost work get a conflict instead of writing over it.

## Recovery

`recovery` in the project says that unsaved changes of an earlier session were copied: the `revision` they had and
`copiedAt`. `POST …/recovery` with `action` `restore` or `discard`, `copy` (that revision) and `expectedRevision`
decides about it. Restoring makes a new, unsaved revision. It is refused with `409 unsaved_changes` while there are
other unsaved changes. A copy that does not open is reported and stays.

The catalogue records every new revision before it is reported, also the one a finished task makes without a request.
A copy newer than the catalogue counts as lost work too, so nothing is dropped when that write failed.

## Meshes

The answer is `uint32` layout size, the layout as JSON (padded to 4 bytes), then the compressed buffer described in
[Project worker](worker.md#mesh-buffers). `lod` 0 is the full mesh, 1 up to 1.5 million and 2 up to 400 000
triangles; `reduced` in the layout says whether detail is missing. The ETag is the digest of the geometry
and the version of the format, so a rename or an undo to the same shape costs no transfer. A request for a revision in which the part had
another shape gets `409`.

## Measuring and sections

`{expectedRevision, picks: [pick, pick?]}`. A pick is a ray from the eye: `origin`, `direction`, `tolerance` (mm, how
near to an edge or corner counts as on it) and `pick` (`auto`, `point` or `body`). The engine takes the first visible
surface along the ray on the original geometry and answers like `inspect.measure` ([Inspect](../inspect.md)); `a.point`
and `b.point` are the points that were hit. For two whole parts the answer also has `interference`.

A section is a plane: `origin` and `normal`, which points to the half that is cut away. `POST …/section` with
`{expectedRevision, origin, normal}` answers in the format of a mesh: the lines are the curves of the cut, the
triangles the surface inside the closed ones, and `parts` in the layout has `length`, `area`, `curves` and `closed` of
each part that is cut. With `section` in a measure request, rays pass through the half that is cut away; a click on the
filled cut is a point without a part.

Both only read: they make no revision and other tabs do not notice.

## Dimensions and heat maps

The action `keep_dimension` keeps a measurement: `picks` and `section` as in a measure request, and `show`: `distance` or
`angle` of two picks, `thickness`, `radius` or `length` of one. `remove_dimension` takes one away (`dimension`),
`remove_dimensions` all. `dimensions` in the state of the project has `id`, `show`, `value`, `unit` (`mm`, `deg`), `pointA`
and `pointB` of each and the numbers of its `parts`, measured on the parts as they are now, or `error` when that is not possible any more. As in the
desktop application they are saved with the project, but they are no steps of the undo history.

`POST …/parts/{part}/deviation` with `{expectedRevision, reference, tolerance}` answers with the distance of a part to
another one (positive outside), `POST …/parts/{part}/thickness` with `{expectedRevision}` with its wall thickness. The answer is a
mesh with one more block, a float32 in mm for every vertex (`valueBytes`), which is NaN where there is no value. The
layout also has `stats` (`min`, `max`, `mean`, `rms`, `minAt`, `maxAt`), `noValue` and, for a deviation,
`withinTolerance` in percent. All of this is computed on the original geometry; only the drawn mesh is reduced. It changes
nothing. For a scan of 3.6 million triangles it took 2.4 s the first time and 0.4 s after that on an Apple M-series Mac.

## Checked downloads

Both endpoints require the project session and the current revision. Finish any pending task
or sketch edit first. The browser starts the check as a [task](#tasks) of the kind `export_check`, which
reports its progress and can be cancelled. The first endpoint does the same in one request, for scripts. A check or download leaves the revision and the saved project unchanged.

1. POST `/api/v1/projects/{id}/export-check` with `expectedRevision`, one integer `part` and
   `format` (`stl` or `step`). The reply contains `variant`, `summary`, the native part report
   under `part` and an opaque `check`. The report lists errors and warnings, including tests
   skipped for size limits. A blocking error leaves `check` null. For STL `part.facetError` is the
   largest sampled deviation in mm at triangle centres and edge midpoints before mesh repair.
   It cannot bound the error everywhere on the finished part. `part.triangles` gives the triangle count.
2. POST the same fields and `check` to `/api/v1/projects/{id}/export`. When the report has
   warnings, review them and set `acceptWarnings` to true. The approval holds as long as the
   project does not change; a preview in another tab does not end it. The result is a private
   attachment in millimetres. The gateway names it after the part, with the name of the variant
   when there are several. Paths and destinations are never request fields.

A mismatched check returns 409 `export_changed`. A stale revision returns 409 `stale_revision`.
Unacknowledged warnings return 422 `export_warnings`. A request whose browser has gone while it
waited for its turn is dropped (499 `cancelled`), and a check that has begun is cancelled. While another
task runs the answer is 409 `task_running`. Check again after changing the selection,
variant, format or project. Checks expire when the worker restarts. A session retains up to 16
recent approvals for concurrent tabs.

## Design variants

The project field `variants` includes `active`, `previous` (0 if none) and `items` with integer
IDs and names. Imported parts are shared. Commands use the usual request ID and expected revision.

| Action | Fields | Result |
|---|---|---|
| `duplicate_variant` | Optional `name` | Copy and activate the current design |
| `rename_variant` | `variant`, `name` | Rename a design |
| `activate_variant` | `variant` | Open that design |
| `toggle_variant` | None | Return to the previous design |
| `delete_variant` | `variant` | Delete a design that is not active |

Finish a rolled-back sketch edit and leave isolation before changing variants. Compare with
`{ "expectedRevision": 4, "a": 1, "b": 2 }`. The response contains `parameters` (named expression
pairs), `features` (only in A, only in B, or modified, with `names` when a step was renamed) and
`timeline`: `order` is true when common steps come in another order, `marker` has the number of applied steps
of each side and `steps` the number of all, when other steps are rolled back. Numeric and boolean patch values
are included when available. The comparison does not change the revision. A stale revision
returns 409. Variant IDs are scoped to this project.

Activating a variant also restores which parts were shown in it, and the names and colours of the
parts of its timeline.

## Removing a part that is in use

`remove` of an imported part that steps need, in any variant, is refused with 409 `part_in_use` and changes nothing.
The error has `uses`: for each variant its `id`, `name`, `active`, the `steps` (`id`, `name`, `type`, `maybe`) and the names
of the `parts` that are lost. `maybe` marks a step that changes whatever body it touches. Send the same command with
`confirmed: true`, a new request ID and the same expected revision to remove the part anyway. It is one step of the history.

## Features and the timeline

`timeline` in the state of the project has the `features` in order (`id`, `type`, `name`, `suppressed`, `status`: `ok`,
`error`, `suppressed` or `rolled_back`, `error`, `warnings`, `params`), the `marker`, the number of features before it, and
`editing`, the sketch that the timeline is rolled back for, or null. `parameters` are the user parameters: `name`,
`expression`, `comment` and `value`, or `error` instead of it.
`params` is null for types that have no dialog, such as sketches, which are [edited in the view](#sketches). Body parts expose their timeline number as `body`. Sketch parts expose the sketch feature ID as `sketch`. Both fields are null on imported parts. Use IDs when selecting a sketch because the part and the feature can be renamed independently.

| Action | Fields |
|---|---|
| `add_feature` | `feature`: `type` and `params`. It goes to the marker |
| `edit_feature` | `id`, `feature` with all its parameters: what is left out is removed |
| `rename_feature`, `suppress_feature`, `delete_feature` | `id`, and `name` or `suppressed` |
| `move_feature` | `id`, `position` in the list without it. Refused when a feature would then fail |
| `set_marker` | `position` |
| `convert_to_body` | `part`: an imported part becomes a body and is hidden |
| `set_parameter` | `name`, `expression`, optional `comment`: adds a user parameter or changes the one of this name. What uses it follows in the same step |
| `remove_parameter` | `name`. Features that use it fail then, and say which name is missing, until it is there again or they are changed |

Types, with the parameters of the engine's commands (`features.py` lists them; anything else is refused):

- From sketches: `extrude`, `revolve`, `sweep`, `loft`, `rib`, `pipe`.
- `part_on_surface` and `fin_on_surface` use the surface referenced by `sketch` and a positive `thickness`.
  The former takes `side`, `thickness_end`, `ridge_height`, `ridge_position`, `ridge_width`, `fade_in`, `fade_out` and `along`.
  The latter takes `rootFillet`, `count` (1–20), `spacing`, `mirror` and `mirrorPlane`. The client cannot override the source part.
- `trim_by_sketch` takes the exact part `id`, a `sketch`, `keep` (`inside` or `outside`) and
  `extend` (default true). Trims, lips and fins accept `points`, one `[x, y]` of the sketch inside each
  outline to use. An outline stays chosen when others are added before it; when it no longer holds its
  point, the step fails. `profiles`, unique zero-based indices, is still accepted, but the indices follow the
  position of the outlines and mean others after an edit. Give one of the two, or neither for all outlines.
- Solids: `box`, `cylinder`, `sphere`, `torus`, `coil`, `boundary_fill`.
- Changes of a body: `hole`, `thread`, `fillet`, `chamfer`, `shell`, `press_pull`, `draft`, `split`, `split_face`, `replace_face`,
  `delete_faces`, `combine`, `move`, `align`, `scale`.
- Copies: `mirror`, `rectangular_pattern`, `circular_pattern`, `path_pattern`.
- Construction: `plane`, `axis`.

 A size is a number in mm or degrees, or an expression such as
`"2 * 3 mm"` or `"width / 2"`. Edges and faces are `{point}`; the engine adds notes to them that help to find them again after
a change of an earlier feature, and an edit sends these back.

`preview` takes `{expectedRevision, command}` with an `add_feature` or `edit_feature` action. The answer is one layout with
`parts`, each with the layout of a [mesh](#meshes) and its `part`, `geometry` and `color`; the buffers follow in that order.
`gone` are the parts that disappear and `broken` the names of later features that could not follow. It makes no revision.
When the same action is run afterwards, the part gets the same `geometry`, so the browser keeps what it has.
For `fillet`, `chamfer`, `shell` and `press_pull` there is also `pulled`: the point `base` and the direction `way` of the arrow
that drags the size, or null.

`pick` takes a ray like a measure request, `kind` (`body`, `edge`, `face`), `before` (the feature that is being edited) and
`among`, the references chosen so far. It answers `part`, `body` (null when the part is not of the timeline), `point` and `same`, the
places in `among` that are the same edge or face. Four more kinds are for references that are not bound to one body:

| `kind` | A click on | Answer besides `part`, `body` and `point` |
|---|---|---|
| `plane` | a flat face or a construction plane | `plane`, the number of the construction plane |
| `target` | any face, an imported part or a construction plane | the same |
| `sketch` | what a sketch can lie on: as `target`; a click through a small hole of a scan means the surface beside it | `plane`, `flat` (a flat face of a body) and `near` (the click went through a hole) |
| `axis` | an edge, a round face or a construction axis, at most `tolerance` mm away | `axis`, and `on`: the `edge` or `face` that it is the axis of |

A plane is `"XY"`, `"XZ"`, `"YZ"`, `{plane}` (the number of a construction plane), `{body, point}` (a flat face) or
`{origin, normal}`. An axis is `"X"`, `"Y"`, `"Z"`, `{feature}` (a construction axis) or `{origin, direction}`. When an edit gives
another reference, it replaces the old one whole. A path is `{sketch}`, with `curves` for some of them.

`extrude` and `revolve` name the closed profiles of their `sketch` by `points` inside them, in the plane of the sketch. The
object of an extrusion (`to`) is `{body, faces: [{point}]}` or `{part}`, the axis of a revolution `"X"`, `"Y"`, `"Z"` or
`{line}`, the number of a line of the sketch.

## Sketches

| Action | Fields | `result` |
|---|---|---|
| `create_sketch` | `on`: `"XY"`, `"XZ"`, `"YZ"`, `{plane}` (a construction plane), `{body, point}` (a flat face) or `{part, …}` ([over a surface](#on-a-scan-or-a-curved-face)); `offset` along its normal | `id` |
| `edit_sketch` | `sketch`: rolls the timeline back to it, so it is drawn without what was made from it | |
| `finish_sketch` | rolls forward to where the timeline was | |
| `add_curves` | `sketch`, `curves`, one step of the history together | |
| `delete_curves` | `sketch`, `curves`: their numbers | |

Curves have a `type` and the fields of the engine's `sketch.add_curves` (`sketches.py`): `line`, `rectangle`,
`center_rectangle`, `three_point_rectangle`, `circle`, `tangent_circle` (to two or three `curves`, the one nearest to `near`), `arc`,
`center_arc`, `tangent_arc`, `polygon`, `slot`, `arc_slot`, `ellipse`, `elliptical_arc`, `conic`, `spline`, `control_spline`, `text`,
`airfoil`, `point`. Places are two numbers in the plane of the sketch, in mm; sizes can be expressions. A rectangle becomes four lines.
A `polygon` has the `mode` `inscribed`, `circumscribed` (both from `center` and `radius`) or `edge` (`start`, `end`); a `slot`
`center_to_center`, `overall` (both from `start`) or `center_point` (from `center`). An `airfoil` is given by its `naca` code or by
the text of a .dat file (`dat`, at most 200 000 characters); the gateway never takes the path of a file.

`GET …/sketches/{sketch}` answers with one layout: `plane` (`origin`, `normal`, `xDir`, `yDir`), `curves` as the engine has solved
them (`index`, `kind`, `points`, and `center`, `radius` or `samples` to draw them), `constraints` (each as it was added, with its `index`
and the `resolved` value of a dimension), `degreesOfFreedom`, `onFace`, `over` (what the sketch lies over, or null), `surface` (for a sketch across a surface: the lines where its plane cuts it) and `profiles`, each with `area`, `centroid` and the layout of a [mesh](#meshes); the buffers follow in that order.

A save, a copy or a restart while a sketch is edited stores the timeline rolled forward. A page that is reloaded meanwhile finds
`editing` set and offers to go on or to finish.

### On a scan or a curved face

`on` with a `part` puts the sketch over that part, which can be a scan, a fitted surface or a curved body:

| Field | Meaning |
|---|---|
| `point` | the plane fits best to the area about this point |
| `useSelection` | or to the selected area of the part; without both, to the whole part |
| `facing` | the side of a closed body, as a direction |
| `across` | the plane stands on the surface instead, for a fin |
| `angle` | turns that plane about the surface, -90° to 90° |

The sketch stays where it was made; it does not follow the part.

### Changing a sketch

Every action names its `sketch`, and `curves` or `curve` by their `index`. Each is one step of the history. Places are `[u, v]` and
moves are in mm, angles in degrees, counter-clockwise.

| Action | Fields |
|---|---|
| `add_constraints` | `constraints`: `type` and the fields of the engine's `sketch.add_constraints`: `curve`, `curves`, `point`, `points`, and the `value` of a dimension, which can be an expression. A point is `"origin"` or `{curve, point}` with `start`, `end`, `center`, `axis`, `apex` or `fit` (and its `index`) |
| `edit_constraint`, `remove_constraint` | `index`, and the new `value` |
| `move_point` | `point`, `to`: the solver moves what the constraints leave free |
| `set_construction` | `curves`, `construction` |
| `move_curves` | `curves`, `dx`, `dy`, `angle` about `pivot` or their middle, `copy` |
| `scale_curves` | `curves`, `factor` about `point` or their middle |
| `stretch_sketch` | `window` (two corners), `dx`, `dy` |
| `circular_pattern` | `curves`, `center`, `count` with the original, `angle` |
| `rectangular_pattern` | `curves`, `count_x`, `spacing_x`, `count_y`, `spacing_y`, `angle` of the rows |
| `mirror_curves` | `curves`, `line` |
| `offset_curves` | `curves`, `distance`: outwards, or to the left of an open chain; negative the other way |
| `fillet_corner`, `chamfer_corner` | `curves` (two lines that meet), `radius` or `distance` |
| `trim_curve`, `break_curve`, `extend_curve` | `curve`, `at`: the piece or the end that is nearest |
| `project_edges`, `intersect_body` | `body`, and `edges` by a point on them. The new curves do not follow the body |

What the constraints do not allow is refused as `command_failed` with the reason, and changes nothing.

`POST …/sketches/try` takes `{expectedRevision, command}` with one of these actions, or `add_curves` or `delete_curves`, and answers with
the `curves`, `constraints` and `degreesOfFreedom` that it would leave. `POST …/sketches/{sketch}/piece` takes `{expectedRevision, tool,
curve, at}`: with `break`, which is also what a trim takes away, the piece (`breakable`, `kind`, `points`, `samples`), and with `extend` the
longer curve (`extendable`); or else a `reason`. Neither makes a new revision.

## Scan tools

`check` counts the triangles, open boundaries, flipped, non-manifold, duplicate and degenerate geometry and the shells
of a part. It reads every triangle, so the answer is kept until the geometry changes.

These actions change an imported part and refuse one that the timeline makes. `result` of the answer says what they did.

| Action | Fields | `result` |
|---|---|---|
| `repair` | `mergeDistance` (mm), `maxHoleEdges` | `filledHoles`, `skippedHoles`, `largeBoundaries`, `flippedTriangles`, `removedDuplicates`, `removedDegenerate`, `mergedVertices` |
| `flip_normals` | | |
| `convert_units` | `units` the numbers are really in | `factor` |
| `calibrate` | points `a` and `b`, their true `distance`, `units` | `factor` |
| `align` | 3 to 100 `points`, `target` (`xy`, `xz`, `yz`), `flip`, `keepPosition` | `fitRms`, distance of the points from a plane |
| `place` | `onFloor` | |
| `move` | `scale` and `angle` (degrees) about the vector `axis`, both about the middle of the part, then `translate` (mm). What is left out changes nothing | |

`POST …/parts/{part}/face` changes nothing and returns the fields of a `move` that turns the part by one of its faces. `mode` is
`down` (the face goes to the ground) or `front` (it turns about Z to the front). `origin` and `direction` are the line of
sight of the click where the part is on the server, and `placement` is a move that has not been sent yet.

A part has `unlikelySize` in its state: shorter than 20 mm or longer than 50 m, as the desktop application warns before a run.

`repair` and `flip_normals` also refuse exact CAD geometry.

## Selecting an area

What is drawn on the screen is sent with the camera it was drawn in: `view` has `eye`, `forward`, `up`, `fov`
(vertical, degrees), `aspect`, `orthographic` and `height` (of the picture in mm, used by a parallel view). Places in the
picture are `[x, y]` from 0 to 1, left to right and top to bottom. The engine finds the triangles on the original mesh.

| Action | Fields |
|---|---|
| `select_region` | `view`, `path` with one place, `maxAngle`, `maxSeedAngle`, `section` |
| `select_brush` | `view`, `path` with up to 4000 places, `radius` (mm), `connected`, `section` |
| `select_lasso` | `part`, `view`, `polygon`, `visibleOnly` |
| `grow_selection` | `part`, `steps` (fewer than 0 shrinks) |
| `invert_selection`, `clear_selection` | `part` |

`mode` of the first three is `replace` (default), `add` or `subtract`. Region and brush take the first part that is hit
and return it as `id`; with `section` they pass through what is cut away. The state of a part has `selection`:
`triangles`, `area` and a `digest` that changes with it, or `null`.

## Surfaces

These take a part with exact geometry, usually a [fitted surface](#tasks). Each is one step of the history and a step of the
timeline, and returns the `id` of the new part.

| Action | Fields | New part |
|---|---|---|
| `offset_surface` | `part`, `distance` (mm along the side the surface faces, negative against it, not 0) | the surface, moved |
| `thicken_surface` | `part`, `thickness` (mm), `side` (`outside`, `inside`, `both`; `outside` when left out) | a closed solid. The surface inside it is hidden in the same step |

## Tasks

What can take seconds to minutes is not a command but a task. The project can be used meanwhile; one task at a time (409
`task_running`). `POST …/tasks` has `expectedRevision`, `requestId` and `task`. It is answered with 202 at once. The state of
the project and its events then have `task`: `kind`, `state` (`running`, `stopping`, `finished`, `failed`, `cancelled`),
`done` of `total`, `message` and `result` with the `id` and `name` of the new part.

When an import or a fit is done, the server adds the part as one new revision, also when no browser is open. A cancelled or failed task
changes nothing, and a task does not survive a restart of the server.

**Importing:** `kind` is `import`, `asset` an uploaded file and `units` its unit. `done` is a percentage. When the file cannot be
read or the import is cancelled, the upload is deleted. (The command `import` does the same without progress, for scripts.)

**Checking an export:** `kind` is `export_check`, with `part` and `format` (`stl` or `step`). `done` is a percentage and `text`
says what is being done. `result` is the report of [Checked downloads](#checked-downloads). The revision stays the same.
A check that a change of the project has overtaken fails and gives no approval.

**Fitting a surface:**

| Field | Meaning |
|---|---|
| `kind` | `smooth`: one surface on the selected area (at most 200 000 triangles). `patches`: surfaces between the sharp edges of the area, or of the whole part when nothing is selected, sewn together |
| `part` | the scan |
| `tolerance` | how far the surface may be from the scan, in mm; 0.25 when left out |
| `method` | for `smooth`: how the area is laid flat. `unfold` follows any bend, `plane` has no folds, `auto` tries `unfold` first; `auto` when left out |
| `creaseAngle` | for `patches`: where neighbouring triangles bend more than this many degrees a patch ends; 30 when left out |
| `blendRings` | for `patches`: how many rings of triangles past its seam a patch is fitted to, so that neighbours meet smoothly; 0 to 50, 6 when left out |

`triangles` is what is fitted, `done` counts patches, and `result` also has `maxDeviation`. The surface is added only when the
scan, its selection and the options are still those that were fitted; other changes, such as a new name, do not matter.

A part that was fitted has `fit` in its state: `maxDeviation`, `tolerance` and `withinTolerance`. Removing it removes its
step from the timeline.

## Simulations

A run belongs to the project but is not a change of it: it has no revision of its own and undo does not touch it.
States, files and limits: [Solver](solver.md). Without a running solver a start is refused with
`503 solver_unavailable`, with 5 waiting runs with `503 queue_full`. The browser chooses speed, direction, mesh,
yaw, incidence, road and wheels, iteration limit, air properties, turbulence, reference
quantities and domain scale. For a matched case the resolved reference supplies these
values. The Web minimum speed is 0.1 m/s. The minima for turbulence intensity (fraction),
eddy to molecular viscosity ratio, area and length are 1e-6, 1e-4, 1e-10 m² and 1e-8 m.
A speed of 100 m/s or higher triggers an ambient-air compressibility warning.

For Web results, the last completed SIMPLE iteration sets the required end of both load
histories. The reader retains the last complete write per step and checks every paired
row against the resolved density, speed and reference area. An incomplete or inconsistent
history yields a null list `final`, null detail `summary` and `finalResults.available=false`
with `reasons`. Provisional samples may still be available in `current` and `history`.

`quality.checks` and `quality.warnings` include full-history residual screening.
`quality.yPlus` maps each measured patch name to its final dimensionless `min`, `max`
and `mean`. A missing measurement, including for an older case, has no entry.
Read `quality.alerts` as well as native warnings for wall resolution and setup risks.
Field metadata identifies candidate files for the completed step. The worker validates
the requested VTK before transfer. A wall needs Cp, a section or track needs U.

## Access

- One operator. The login can be turned off for a private network (`AEROCAD_LOGIN=0`); the checks below stay.
  The password hash (scrypt) is in a file outside the data folder; the cookie is
  `HttpOnly`, `SameSite=Strict` and, on HTTPS, `Secure`. Ten wrong passwords in a minute pause the login.
- `Host` must be one of the configured addresses and every change must come from the same origin. This
  stops requests by other web pages and DNS rebinding.
- The browser names projects, parts and uploads by ID. There is no action that takes a path or an engine
  command.
- Uploads: known file types, 2 GB each, never filling the disk below the reserve. A 3MF archive that
  expands to more than 8 GB is refused.
- Each worker has a memory limit and a clean environment.

## Development

```bash
cmake -S . -B build/headless -G Ninja -DCMAKE_BUILD_TYPE=Release -DAEROCAD_BUILD_APP=OFF
cmake --build build/headless
python3 -m venv build/venv && build/venv/bin/pip install -e "server[test]"
cd server && ../build/venv/bin/python -m pytest && ../build/venv/bin/ruff check . && ../build/venv/bin/ruff format --check .
```

The tests run the real worker (`AEROCAD_WORKER` names another one). They cover conflicts, repeated
requests, corrupt files, worker crashes, interrupted and damaged saves, a full disk, isolation between
projects and denied access.

`server/requirements.lock` pins what the image installs, with hashes. Update it with
`pip-compile --generate-hashes --strip-extras -o requirements.lock pyproject.toml` on Linux.

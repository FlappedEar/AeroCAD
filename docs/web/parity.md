# Parity matrix: desktop to browser

What the browser version needs from the desktop application, grouped by workflow. Baseline: commit `9dc769b`,
165 commands (`commands.list`). The engine already has every command below; what is missing is the web action,
the interaction, and logic that today lives in Qt classes. A row is done only with a browser test.

State: **done** (browser test in `web/tests`), **planned** (milestone of [PLAN.md](https://github.com/FlappedEar/AeroCAD/blob/main/PLAN.md)),
**internal** (never offered to the browser). Codex coordinates Web integration and owns the CAD-346 handoff under CAD-307.
The implementation column tracks browser coverage. Independent review, merge and deployment are separate gates.

| Workflow | Commands | Logic only in Qt / QML today | Stage | State |
|---|---|---|---|---|
| Project new, open, save | `project.new/open/save/info` | file dialogs, recent list, dirty prompts, window title (`AppController`) | M1 | done (recent list by project list) |
| Autosave and recovery | `project.save {copy}`, `project.open {recover}` | timer, lock file, recovery question (`AppController`) | M1 | done |
| Import | `document.import` | worker-thread parsing, queue, progress, cancel, unit choice (`ScanController`) | M1 | done, with a queue (a STEP file that is being read ends before cancel works) |
| Part list, rename, visibility | `document.parts/bounds`, `part.rename/set_visible` | in-place editing, row order (`PartsPanel`) | M2 | done |
| Undo, redo | `edit.*` | merging of dialog steps, history ids (`AppController`) | M2 | done |
| View navigation | `view.*` | whole camera: orbit about the picked point, zoom to the pointer, ViewCube, schemes (`CameraController`, `ViewCube`) | M2 | done, also for touch (two-finger swipe to pan: a browser cannot tell a touchpad from a wheel) |
| Display of big scans | none | level of detail, smooth normals, cache, moving a reduced mesh (`ScanController`, `MeshGeometry`) | M2 | done: progressive display, way back from full detail and a lighter mesh while the view moves without a graphics card (CAD-386). See [drawing big scans](client.md#drawing-big-scans). |
| Isolate, colour, duplicate, remove, place | `part.*` | context menu, isolation state in the saved view | M2 | done |
| Picking | `view.pick`, `selection.pick_region` | ray casts, pick filters, snap to mesh (`AppController`, `PickFilter`) | M2-M3 | done |
| Mesh checks and repair | `mesh.*`, `part.check/convert_units/face_orientation` | cached checks in the background, size and open-mesh warnings (`AppController`) | M3 | done |
| Align, calibrate, transform, scale | `part.align/calibrate/transform/scale` | gizmo, point picking (`TransformGizmo`, `ScanPanel`) | M3 | done; a body of the timeline gets a *Move body* feature |
| Region selection | `selection.*` | live brush preview, lasso capture (`AppController`, `SelectionToolbar`) | M3 | done; the preview is the stroke, not the triangles |
| Surface fitting | `surface.fit_selection/fit_regions/offset/thicken` | background fit with staging, progress, cancel, stale results (`ScanController`) | M3 | done |
| Measure and inspect | `inspect.*`, `geometry.measure` | measure panel, section display, heat maps (`InspectGeometry`) | M3 | done |
| Sketch | `sketch.*`, `frame.*` | the whole overlay: drawing, snapping, trim preview, constraint glyphs (`SketchOverlay`, `SketchConstraintLayer`). The desktop has no inference while drawing and no dialog for `frame.*`, only the commands | M4 | done: sketches on world and construction planes, flat faces, scans and curved faces, and across a surface; every curve of the engine with snapping, typed sizes and expressions; choosing and deleting curves; editing with the timeline rolled back; all constraints and dimensions with their labels and values, dragging points, trim, extend, break, fillet, chamfer, offset, mirror, move, copy, scale, stretch, patterns, construction, project and intersect, each shown before it is made |
| Solids and timeline | `feature.*`, `timeline.*`, `parameter.*`, `body.*` | feature dialogs, live preview, face and edge picking (`FeatureDialog`, `TimelineBar`) | M4 | done: the timeline, live preview, all feature types of the timeline with picking of edges, faces, planes, axes and profiles, construction planes and axes, user parameters, arrows for the size of extrude, fillet, chamfer, shell and press pull, handles for *Move body* |
| Parts on a scan, fins, aero shape | `surface.part_from_sketch/fin_from_sketch/trim_by_sketch` | guide steps, defaults, drawing on the scan (`ContextActions`, `GuidePanel`) | M5 | done: CAD-366, CAD-383, CAD-416, CAD-418 and CAD-443. Preview, edit, choose outlines, trim an exact surface and follow contextual guidance. A warning names the outline without skin under it. Fins with a root fillet are slow on big scans (CAD-457). |
| Variants A/B | `variant.*` | duplicate, rename, activate, toggle, delete, compare feature settings and named parameters | M5 | done: CAD-377, CAD-382, CAD-384, CAD-441 and CAD-442. Separate timelines, visibility, names and colours, independent parameter changes and a shared scan. The comparison includes names, order and the timeline marker. CFD comparison belongs to M6. |
| Export check and export | `document.export*` | check dialog, approval state, per-solid files (`ExportCheckDialog`) | M5 | done: CAD-378, CAD-431, CAD-444 and CAD-445. Single-part checks as a task with progress and cancel, explicit warning approval, measured facet error and STL/STEP round trips. File sets and 3MF remain in M7. |
| Wind tunnel | `simulation.run/refine/cancel/status/list/results/field/compare/rename/export_*` | set-up form, charts, 3D field, streamlines (`SimulationPanel`, `FieldGeometry`) | M6 | CAD-372, CAD-385, CAD-387–393. Setup, domain, run lifecycle, diagnostics, moments, pressure, sections, vectors, moving markers, locked A/B, CSV, JSON and Markdown. Web uses new runs for refinement. Native case-directory exports remain separate. |
| Agent access | `agent.guide`, `project.get_context`, `view.*` | consent, local socket, operation log (`McpAccess`) | M7 | planned |
| Preferences, command search, shortcuts | none | `Preferences`, `CommandSearch`, `ShortcutsDialog` | M8 | planned |
| Engine administration | `simulation.set_engine/install_engine/environment/propose_run/import/delete` | engine panel | | internal; deletion of runs and projects is open: CAD-458 |
| Introspection | `commands.list` | | | internal |

## M4 checks for a candidate

- `features.spec.ts` covers cancelled previews, historical face picks, rollback and timeline edits.
- `sketch.spec.ts` covers navigation without drawing, planar and surface sketches, delayed picks, dimensions,
  constraints, dragging and curve tools. The scan intersection guides a fin sketch. CAD-366 adds separate lip and fin workflows on the dome scan, with preview cancellation and edits after creation.
- `kinds.spec.ts` and `server/tests/test_projects.py` exercise feature regeneration, planes, axes and parameters.
  Some features use API setup before the browser edit. Direct creation by hand on every platform remains unverified.
- `move.spec.ts` checks the original pivot, signed and compound rotations, scale, pending moves, Undo and Redo,
  saving, restoring an edited step and reopening it after a second restart.
- Across releases, verify the saved timeline. The undo stack belongs to the live worker.
  A completed run on Linux provides no measurement of private scan performance on the Mac.

## Rules found while reading the Qt code

These are behaviours a user relies on that no command enforces. The browser version has to repeat them:

- Opening or creating a project, and switching the variant, closes every editor and clears picks
  (`AppController::executeCommand`, `editingContextChanged`).
- A result computed in the background is dropped when the project, scan or selection changed meanwhile.
- Exact parts are drawn from their own tessellation and never reduced; meshes above the triangle budget are.
- Isolation is stored by the UI in the project's `view`, so it survives a reopen.
- Import units apply only to unitless formats; the size warning depends on the unit that was chosen.
- While a name is typed, single-letter shortcuts must not act on the part.

## Open work outside the migration

Requirements still open in Jira that the browser version inherits: CAD-37 (unaided run in 15 minutes),
CAD-45 and CAD-46 (agent task with a revision check; the revision check of the gateway is the base for it),
CAD-57 to CAD-62 (harder overlays, splitting, templates, point clouds), CAD-39 (licence review, now including
the web dependencies). CAD-11 (Qt Quick 3D performance) no longer decides anything: the browser benchmark of
CAD-310 replaces it.

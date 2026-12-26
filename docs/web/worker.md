# Project worker

`aerocad-worker` (`src/worker/`) keeps one `commands::Session` alive and answers requests on
stdin / stdout. It is started by the gateway and needs no Qt. `aerocad-cmd` stays the tool for scripts and
comparisons: it starts a new session for every run, so it cannot keep undo between requests.

## Frames

Both directions use the same frame, little-endian:

| Bytes | Content |
|---|---|
| 4 | header size (uint32, at most 8 MiB) |
| 8 | payload size (uint64); 0 in requests |
| header | UTF-8 JSON object |
| payload | binary mesh buffer |

A header that is not a JSON object is answered with an error and the next frame is read. A truncated or
oversized frame ends the process, because the next frame boundary is unknown. Closing stdin ends it normally.
Messages the modelling kernel prints go to stderr.

## Requests

Every request may carry an `id`, which the response repeats. Responses have `ok` and `data` or `error`.

| `op` | Fields | Answer |
|---|---|---|
| `hello` | | protocol, build stamp, project format, units, up axis |
| `state` | | `project.info`, parts with a `geometry` digest and `selection` (`triangles`, `area`, `digest`) and `fit` (`maxDeviation`, `tolerance`, `withinTolerance`) or null and `unlikelySize`, bounds, undo history, `dimensions` as `inspect.dimensions` measures them, `timeline` (`features` with `status`, `error`, `warnings` and, except for sketches, `params`; `marker`; `parameters` with their `value` or `error`; `editing`, the sketch that the timeline is rolled back for, and `savedMarker`, where a save puts the marker meanwhile), `isolation` (`id`, `hidden`) or null |
| `execute` | `name`, `params`, optional `then` | result of the engine command. `then` lists more commands (`name`, `params`); all of them become one step of the history, and when one fails none is kept |
| `prepareRun` | `params` of `simulation.run` | writes the OpenFOAM case into `AEROCAD_CFD_DIR` and starts nothing |
| `measure` | `picks`: one or two rays (`origin`, `direction`, `tolerance`, `pick`); `section` or null | `inspect.measure` of the first visible surface each ray hits |
| `face` | `part`, `origin`, `direction`, `section` or null, `mode` and what else `part.face_orientation` takes | the result of that command for the face that the ray hits on this part |
| `heat` | `name` (`inspect.deviation` or `inspect.thickness`), `params`, `maxTriangles` | the part as a mesh buffer with a value per vertex, and the statistics of that command |
| `preview` | `name` (`feature.*`, `surface.part_from_sketch`, `surface.fin_from_sketch` or `surface.trim_by_sketch`), `params` | what that command would show: `parts` that change or appear, each with the layout of a mesh buffer, `gone`, `broken` (later features that would fail), `warnings` and `pulled`, where an arrow drags the size of a fillet, chamfer, shell or press/pull; the buffers follow each other in the payload |
| `pick` | `origin`, `direction`, `section` or null, `kind` (`body`, `edge`, `face`, `plane`, `target`, `sketch`, `axis`), optional `before`, `among` and `tolerance` | the part and `body` that the ray hits (null for one that is not of the timeline) and a `point` that names its nearest edge or face; `same`: which of the references `among` mean that one too. The last four kinds answer a `plane` or an `axis` ([API](api.md#features-and-the-timeline)) |
| `sketch` | `sketch` | `plane` (`origin`, `normal`, `xDir`, `yDir`), `curves` and `constraints` as `sketch.curves` lists them, `degreesOfFreedom`, `onFace`, `over` and `surface` (the lines of the surface under a sketch across it, computed once), and `profiles`, each with `area`, `centroid` and the layout of a mesh buffer; the buffers follow each other in the payload |
| `trySketch` | `name` (`sketch.*`), `params` with the `sketch` | `curves`, `constraints` and `degreesOfFreedom` as that command would leave them |
| `section` | `origin`, `normal` | curves of the cut and their closed surface as a mesh buffer, `parts` with length, area and number of surface triangles, which follow each other in the order of `parts` |
| `selection` | `part`, `maxTriangles` | the selected triangles of a part as a mesh buffer, reduced when there are more |
| `begin` | `name` (`document.import`, `surface.fit_selection`, `surface.fit_regions` or `document.export_check`), `params` | starts to read the file, to compute the surface or to check the export; `triangles` that a surface is fitted to |
| `poll` | | `running`, `done` of `total` (percent or patches), `text`: what an export check does |
| `cancel` | | the work stops at the next point where it looks |
| `finish` | | runs the command with what was read or computed; for an export check only answers its report |
| `mesh` | `part`, `maxTriangles` (0 = full) | layout in `data`, buffer in the payload |

`execute` refuses commands that run programs, use the network, delete files or install software (see
`CommandEffects.cpp`). Simulation runs belong to the solver service: a worker only reads the runs in its
`AEROCAD_CFD_DIR`. Unlike the desktop application it does not take over unfinished runs on a remote engine when it
starts.

`selection.pick_region` and `selection.brush` also take `view`, `path` and `section` in place of `id` and points, as the
browser sends them ([API](api.md#selecting-an-area)). The worker looks up the points on the original mesh and hands the
triangles under them to the engine, so a stroke does not search a big scan again for every point.

`inspect.add_dimension` takes `picks` and `section` like `measure` in place of `a` and `b`. The kept dimensions are measured
again only when a part they belong to has changed.

`preview` and `trySketch` run the command and take it back within the one request (`Session::preview`, as the dialogs of the desktop
application do). So there is no preview that another tab, a save or a copy could find, and nothing to clean up when a browser
goes away. The history with what can be redone, hidden sketches and selected areas are as before.

`pick` follows its ray on the real model, whatever the browser shows. While a feature is edited, `before` names it, and
edges and faces are those of the body as it was before that feature. Sketches and construction geometry are looked through, except by the kinds `plane`, `target`, `sketch` and `axis`. A scan has holes: a click with the kind `sketch` that hits nothing means the surface nearest to the ray, within 4° and 8 times the tolerance.

A file is read and a surface computed on a thread of its own, as the desktop application does, and requests are
answered meanwhile. After a fit `finish` compares the scan, the selection and the options with those that were fitted. When they
are the same, the command takes the result and is one step of the history; otherwise it is refused and nothing changes.

An export check works on the parts as they were at `begin`. The mesh it made is kept until that part changes or another
one is checked, so `document.export` writes it without making and checking it again.

The worker also remembers which part is isolated, by the same rules as the desktop application's window, and
`project.save` without a `view` stores it in the project (`view.isolation`) next to the camera a desktop project brought.

## Mesh buffers

Three blocks without padding, or four for a heat map; the layout has their sizes:

| Block | Size | Decoded |
|---|---|---|
| Positions | `positionBytes` | `vertexCount` × 3 float32 |
| Triangles | `indexBytes` | `triangleCount` × 3 uint32 |
| Line ends | `segmentBytes` | `segmentCount` × 2 × 3 float32 |
| Values (heat map only) | `valueBytes` | `vertexCount` float32, NaN = no value |

Positions are relative to `origin` (double precision, mm, Z up), so detail survives float32 for parts far from the
document origin.

The blocks are compressed with the vertex and index codecs of [meshoptimizer](https://github.com/zeux/meshoptimizer)
(MIT, `third_party/meshoptimizer`). **Nothing is rounded**: a decoded position has the same bits as before, and every
triangle is there with its winding. Only the order changes, so that neighbours are next to each other; that halves the
size again and draws faster. The document keeps its double precision geometry in its own order.

`maxTriangles` asks for a preview of a big scan made by `core::decimateToTarget`; `reduced` is then true and
`sourceTriangles` holds the real count. Exact (B-rep) parts are never reduced. The document is not changed.
**Triangle numbers of a mesh buffer are not triangle numbers of the scan**, not even of the full mesh: a pick is sent
as a ray or a point and resolved by the engine.

`geometry` is a digest of the double-precision geometry. It is equal after a save and a reopen and changes
with every edit of the shape, not with a rename, so it is the cache key for mesh buffers.

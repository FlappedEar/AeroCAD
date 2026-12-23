# AeroCAD Web: browser client

![A test scan in the browser client](../images/web-viewport.png)

[web/](https://github.com/FlappedEar/AeroCAD/tree/main/web) is a React and TypeScript application that draws
with Three.js (WebGL 2). It holds no geometry kernel: every number comes from the server.

## What works

- Log in (unless the server works without a login), create and open projects.
- Import by button or by dropping a file on the window. STL, OBJ, PLY and BREP files carry no unit, so the import
  asks.
- Parts with visibility and names, triangle count, size in mm, source file.
- Undo, redo, save with a visible state. Leaving with unsaved changes asks first.
- Other tabs follow every change and every save. A change made against an old state is refused, and the current
  state is shown.
- Saving while a name is being typed takes that name first; Escape drops it. Leaving the page
  with a typed name asks first; going back to the project list submits it.
- When another tab renames a part while its name is being typed here, or the server refuses a name, the project
  keeps its name and a message offers the typed one. Nothing is saved, and the project stays open, until
  that is accepted or dismissed.
- When every part is hidden the status bar says so and offers *Show all* (one undo step per part).
- Wind tunnel (first version): start a run for the selected part, follow it, cancel it, read forces, mesh quality and
  the log. It goes on without the page. Charts and 3D fields are not there yet ([Solver](solver.md)).
- After a crash of the modelling process the last save is loaded and the loss is announced.

## Navigation

The same as in the desktop application ([UI](../ui.md)):

| Input | Action |
|---|---|
| Left click | Select the part; on the background, clear |
| Right drag | Orbit about the point under the pointer |
| Middle drag, Shift + right drag | Pan |
| Shift + middle drag | Orbit |
| Wheel, trackpad pinch | Zoom towards the pointer |
| Double click | Fit the part; on the background, fit all |
| F6, F2, V | Fit all, rename, show or hide |
| Ctrl/Cmd + Z, Shift + Z or Y, S | Undo, redo, save |

ViewCube, other navigation schemes, hover highlight and touch are not there yet.

## Drawing big scans

Parts up to 400 000 triangles arrive complete. A bigger scan appears first with at most 400 000 triangles
and then with 1.5 million; *Show full detail* loads all of them. A reduced picture always says so.
The reduction affects only the picture: triangle numbers of a reduced mesh are never sent back to the server.

Small meshes are flat shaded so that facets stay visible; big scans and exact bodies are smooth. What lies
under the pointer is found by drawing a single pixel that holds the part and its distance, so the cost does not
grow into a search through millions of triangles.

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

`Preview` is the time since the page was opened. These links were emulated by the browser; the same is still to be
measured on the home server.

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

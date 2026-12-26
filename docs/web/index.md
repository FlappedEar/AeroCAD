# AeroCAD Web: overview

AeroCAD is moving from a desktop application to a browser application served from a private server
(epic CAD-307, decided 2026-12-23). The server owns projects, scan processing, exact CAD, exports and
OpenFOAM runs. The browser handles input, the camera and rendering on the client's GPU.
The full plan with milestones M0 to M8 is [PLAN.md](https://github.com/FlappedEar/AeroCAD/blob/main/PLAN.md).

!!! note "Desktop"
    The desktop application stays buildable as the regression reference until the browser version has
    passed the golden journey. It gets no new features.

## Status

The current candidate is [RC3](m5-m6-rc3.md), with the tested commit, GMK receipts, measurements and operator steps.
Staging runs [RC2](m5-m6-rc2.md) until the operator installs it. Chrome holds back downloads over plain HTTP;
[HTTPS](https.md) solves that and comes with the same package.
The [completion of M5](m5-completion.md) describes the earlier modelling, variant and export fixes.

| Part | State | Issue |
|---|---|---|
| Project worker (`aerocad-worker`) | in review | CAD-308 |
| Gateway: login, projects, uploads, revisions | in review, see [API](api.md) | CAD-309 |
| Browser viewport, first working path | in review, see [Browser client](client.md) | CAD-310 |
| Staging container and release tool | in review, check the deployed revision independently using [Staging deployment](deployment.md) | CAD-311 |
| Scheduled backup and restore checks | [Timer setup and recovery](automated-backup.md), installation requires a separate maintenance window | CAD-333 |
| HTTPS for the private network and downloads in Chrome | [Setup, trust, renewal and removal](https.md), installed by the operator | CAD-454 |
| GMK lab and desktop verification | [Pinned builds and manual GUI run](remote.md), isolated from staging | CAD-341 |
| Mesh compression | in review, see [Loading time](client.md#loading-time) | CAD-318 |
| ViewCube, isolate, part actions | in review, see [Browser client](client.md) | CAD-319 |
| Copies and recovery of unsaved changes | in review, see [Browser client](client.md) | CAD-320 |
| Measure, section view | in review, see [Browser client](client.md) | CAD-321, CAD-322 |
| Navigation bar, reversed directions | in review, see [Browser client](client.md#navigation) | CAD-342 |
| Kept dimensions, heat maps | in review, see [Browser client](client.md) | CAD-339 |
| Scan tools: check, repair, scale, orient | in review, see [Browser client](client.md) | CAD-323 |
| Orthographic view, mouse schemes, touch | in review, see [Navigation](client.md#navigation) | CAD-324 |
| Selecting an area of a scan | in review, see [Browser client](client.md) | CAD-325 |
| Fitting surfaces with progress and cancel | in review, see [Browser client](client.md) | CAD-326 |
| Importing several files, with progress and cancel | in review, see [Browser client](client.md) | CAD-327 |
| Offset and thicken a surface, all fit options | in review, see [Browser client](client.md) | CAD-338 |
| Moving with handles, turning by a face, scaling, size warnings | in review, see [Browser client](client.md) | CAD-340 |
| Timeline, live preview, first solids | in review, see [API](api.md#features-and-the-timeline) | CAD-343 |
| Sketches, extrude, revolve | in review, see [Browser client](client.md#sketches) | CAD-344 |
| Constraints, dimensions, dragging and changing a sketch | in review, see [Browser client](client.md#sketches) | CAD-345 |
| All features, construction planes and axes, user parameters | in review, see [Browser client](client.md#features) | CAD-346 |
| Sketches on scans and curved faces, all sketch curves | in review, see [Browser client](client.md#sketches) | CAD-346 |
| Moving a body of the timeline with handles | in review, see [Browser client](client.md) | CAD-346 |
| Variant switching and design differences | [Browser workflow](client.md#design-variants-cad-377) | CAD-377, CAD-382, CAD-384 |
| Parts and fins on a scan, trimming, outline selection | [Aero parts](client.md#make-a-lip-or-a-fin-on-a-scan) | CAD-366, CAD-383 |
| Checked STL and STEP downloads | [Export trial](client.md#check-a-file-and-try-it-in-a-new-project) | CAD-378 |
| Wind tunnel | [Case setup, checks, WebGL flow inspection and matched comparisons](solver.md#m6-lab-setup-and-quality) with the standalone OpenFOAM service | CAD-312, CAD-372, CAD-385, CAD-387–393 |

See the [M4 and M5 audit](audit-m4-m5.md) for modelling fixes and rollback limits.
See the [M6 wind tunnel report](m6.md) for the complete CFD workflow, public reference results and recovery evidence.
The [M6 Web functional audit](m6-audit.md) covers the client fixes, comparison exports and a complete saved-variant rollback.
The [numerical audit](m6-numerics.md) covers rejected loads, solver diagnostics and the limits of the reference studies.
The [CFD accuracy study](m6-physics.md) compares measured loads, mesh and domain sensitivity, resource costs and limits on ranking two designs.
The [earlier GMK checks](gmk-2026-12-25.md) cover M4, M5 and the first M6 history plot.

What each workflow still needs is in the [parity matrix](parity.md).

## Architecture

```
browser     React + TypeScript + Three.js. Camera, picking feedback, panels. No solver, no plug-in.
   |        HTTPS, same origin: REST, binary mesh buffers, WebSocket events
gateway     Python (FastAPI). Login, project catalogue (SQLite), uploads, allowed actions,
   |        revisions, durable saves, worker lifetime. Never runs geometry itself.
   |        private pipe, one per open project (see worker.md)
worker      C++. One commands::Session per open project, the same engine as the desktop app.

solver      separate container with OpenFOAM, one job at a time. Shares only the job folder (see solver.md).
```

## Decisions

- **The engine is reused, not rewritten.** Commands, undo, the timeline and the `.aerocad` format are
  those of the desktop application. A project saved in the browser opens on the desktop and back.
- **One worker process per open project.** The document is not thread-safe, so requests to a project run
  one after another; a crash in the modelling kernel ends one session and no other.
- **A pipe, not a port.** The worker has no network listener. The gateway starts it, owns both ends of
  the pipe and passes only server-side paths.
- **Two barriers for commands.** The gateway accepts a short list of actions. The worker additionally
  refuses every command whose declared effects are running programs, using the network, deleting files or
  installing software, so a gateway mistake cannot start a solver or change the host.
- **App and solver meet only in a folder.** The application prepares a case and leaves an entry in a queue; the
  solver takes it. No socket, no Docker access and no shared process, so either side can restart alone. Every file
  has one writer ([files](solver.md#files)).
- **An interrupted run is never repeated or called finished by itself.** Only a complete run has final results.
- **OpenFOAM is the published image, pinned by digest,** with one mounted shell script (the image has no Python).
  Building our own would add 2 GB to every version.
- **Python for the gateway.** It moves bytes and keeps a catalogue; all geometry stays in C++. FastAPI
  brings request validation and a machine-readable contract. The cost is a second language next to C++.
- **Saves are new files, verified before they count.** A fresh worker reopens each file before the
  catalogue points to it ([how](api.md#saving)). Unsaved work ends with its worker; the browser says so and offers the last [copy](api.md#recovery).

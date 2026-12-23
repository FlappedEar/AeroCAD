# AeroCAD Web: overview

AeroCAD is moving from a desktop application to a browser application served from a private server
(epic CAD-307, decided 2026-12-23). The server owns projects, scan processing, exact CAD, exports and
OpenFOAM runs. The browser handles input, the camera and rendering on the client's GPU.
The full plan with milestones M0 to M8 is [PLAN.md](https://github.com/FlappedEar/AeroCAD/blob/main/PLAN.md).

!!! note "Desktop"
    The desktop application stays buildable as the regression reference until the browser version has
    passed the golden journey. It gets no new features.

## Status

| Part | State | Issue |
|---|---|---|
| Project worker (`aerocad-worker`) | in review | CAD-308 |
| Gateway: login, projects, uploads, revisions | in review, see [API](api.md) | CAD-309 |
| Browser viewport, first working path | in review, see [Browser client](client.md) | CAD-310 |
| Staging container and release tool | rehearsed in a local virtual machine, not on the server yet, see [Staging deployment](deployment.md) | CAD-311 |
| Solver prototype | not started | CAD-312 |

What each workflow still needs is in the [parity matrix](parity.md).

## Architecture

```
browser     React + TypeScript + Three.js. Camera, picking feedback, panels. No solver, no plug-in.
   |        HTTPS, same origin: REST, binary mesh buffers, WebSocket events
gateway     Python (FastAPI). Login, project catalogue (SQLite), uploads, allowed actions,
   |        revisions, durable saves, worker lifetime. Never runs geometry itself.
   |        private pipe, one per open project (see worker.md)
worker      C++. One commands::Session per open project, the same engine as the desktop app.

solver      separate container with OpenFOAM, one job at a time. Shares only job folders.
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
- **Python for the gateway.** It moves bytes and keeps a catalogue; all geometry stays in C++. FastAPI
  brings request validation and a machine-readable contract. The cost is a second language next to C++.
- **Saves are new files, verified before they count.** A fresh worker reopens each file before the
  catalogue points to it ([how](api.md#saving)). Unsaved work is lost with its worker, and the browser says so.

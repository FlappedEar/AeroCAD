# AeroCAD Web on GMK

**Migration plan · 23 December 2026 · Proposed implementation, no deployment implied**

Reference commit [9dc769b](https://github.com/FlappedEar/AeroCAD/commit/9dc769b21b727f536f3ec629ba0882b4e4e2af8e). Local HEAD and origin/main matched this revision at handoff. Recheck before starting. The owner has selected a browser-only product with server-side CAD and CFD on GMK.

## M5 and M6 RC3 checkpoint · 27 December 2026

See the [review, lab evidence and operator steps](docs/web/m5-m6-rc3.md) for `09a06cb81019743669c92d51754e08b0e791c47f`.
RC3 fixes what a review and a browser acceptance of RC2 found, and adds HTTPS (CAD-454) and backups with
simulations and `restore` (CAD-333). Staging runs RC2 `b5192ff`; installing RC3 is the decision of the operator.
Codex has not reviewed RC3 yet. The solver and the limits of its results are those of RC2.

## M5 and M6 RC2 checkpoint · 26 December 2026

See the [independent review, lab evidence and staging decision](docs/web/m5-m6-rc2.md)
for `b5192ffb94d5e2ed449b676a3124dbcbaafe3c86`. Use its verified full build from RC1.
The initial integration `17848f5` failed acceptance. Staging was updated from `fb476d1` in the evening of that day.
The operator must keep newer projects read-only after rollback. Normal Chrome download
over HTTP remains blocked (CAD-454). CFD studies require a separate physical assessment.

## M5 checkpoint · 26 December 2026

M5 is functionally complete on `claude/CAD-307-m5-finish`: CAD-431, CAD-440 to CAD-445, CAD-448, CAD-453, CAD-454 and CAD-456
are corrected on top of the combined M5 and M6 candidate `fb476d1`, which runs on staging. See [the completion of M5](docs/web/m5-completion.md) for the review, tests and open points.
The corrections still need an independent review. Installing them on staging needs a separate authorization.

## GMK Web checkpoint · 25 December 2026

See [GMK results and public browser evidence](docs/web/gmk-2026-12-25.md).

- M4 candidate `4ed31f8` passed all 13 GMK stages in `20261225T074711-f7dc1e9d48`
  with upgrade from `90c43dc`, restore and rollback. CAD-380 and CAD-381 passed the additional
  snapshot and replay checks. CAD-307 comment 13765 records the M4 installation.
  Keep M5 and M6 off staging until separate authorization.
- M5 adds variants (CAD-377), checked STL and STEP downloads (CAD-378), outline selection,
  surface trimming and guidance (CAD-383). See [the browser trial](docs/web/client.md#check-a-file-and-try-it-in-a-new-project).
  Keep engineering evidence separate from public fixtures. The round-trip tolerance is 0.1 mm per axis.
- M6 includes case setup, solver diagnostics, real fields and matched A/B comparisons.
  See the [M6 GMK report](docs/web/m6.md) for the tested commit, public benchmark data,
  private trial scope, known numerical limitations and upgrade rehearsal.
  Recheck after integrating independent M4/M5 stabilization work.

## Integration checkpoint · 24 December 2026

Codex has taken over CAD-346. The review stack through CAD-345 includes the earlier Web fixes.
The M4 candidate adds modelling tools, construction geometry, surface sketches and editable body moves.
It also includes scheduled backups, the isolated GMK lab and the desktop layout regressions.
Use [the parity matrix](docs/web/parity.md) and [the lab procedure](docs/web/remote.md) to verify a
single pushed revision. See CAD-307 for job IDs, review findings and remaining acceptance checks.
Integration does not change staging or activate backup timers. Keep independent review and both CI
platforms as merge conditions. Do not merge the earlier QA snapshots.

M5 starts separately in CAD-366 with a lip and a fin on the dome scan. Verify preview cancellation,
regeneration and reopened timeline references. Next compare variants, then validate exports and reimport STL and STEP.
Keep the solver restart experiment in every full lab build. The complete wind tunnel UI remains M6.

## 1. What the user must be able to do

Open a browser over LAN or VPN, load a bumper scan, sketch a lip on the curved surface, shape the ridge and fade-out, compare the baseline and modified configuration in a wind tunnel, then export a printable part. Close the browser while OpenFOAM runs. Return from another computer to the same project, settings, progress and results.

GMK owns persistent projects, exact geometry, scan processing, model history, exports, simulation jobs and results. The browser handles input, camera movement, temporary visual feedback and GPU rendering. No desktop application, client-side solver, remote desktop or browser plug-in is required.

**First delivery — M0, M1 and the first part of M2.** On isolated staging, create a project, upload a real STL, inspect it in 3D, rename a part, undo and redo, save, restart the service, reopen and verify geometry. Deliver this working path before expanding the tool palette. A build, health endpoint or static model viewer alone fails this milestone.

**First engineering delivery — M5 plus an early M6 experiment.** Model a real part on a scan, edit it and export it. Prove a real solver run survives the browser disconnect before investing in all CFD visualisations.

**Final delivery — M8.** Complete the [golden journey](https://github.com/FlappedEar/AeroCAD/blob/9dc769b21b727f536f3ec629ba0882b4e4e2af8e/docs/golden-journey.md) in the browser, including real A/B results, reproducible exports and recovery from backup. Keep desktop builds as a regression reference until the transition is proven. Freeze new desktop features. Retire desktop distribution separately after acceptance.

## 2. Reuse the current code

| Source at the reference commit | Migration decision |
|---|---|
| `src/core`, `geometry`, `io`, `model`, `cad` under `src/` | Retain C++20 and Open CASCADE. Keep exact operations, geometry validation and timeline regeneration there. Units are mm, Z up. |
| `src/commands/include/aerocad/commands/Session.hpp` | Own one live `commands::Session` per open project. Use `execute`, `plan`, `preview` and `cancelPreview` according to their existing semantics. Serialize access. |
| `src/tools/aerocad_cmd.cpp` | Existing batch CLI reads an entire JSON array, creates a session and exits. Use as a baseline for tests. A request-per-process wrapper would lose session state and undo. |
| `src/commands/src/BuiltinCommands.cpp`, `CommandEffects.cpp` | Inventory commands with `commands.list`. Review schema, file, process, network and destructive effects individually before web exposure. |
| `src/project`, `docs/project-format.md` | Preserve native `.aerocad` archives, BREP, original meshes, parameters, timeline, selections and variants. Keep server metadata separate. |
| `src/app/AppController.cpp`, `ScanController.cpp`, `src/app/qml/` | Audit picking, projections, previews, background work, autosave and keyboard focus. Extract reusable logic into Qt-free code with tests. Rebuild interaction in the browser. |
| `src/cfd/src/RunManager.cpp`, `docs/cfd.md` | Reuse case generation, execution semantics, parsing and comparison. Set a job-specific storage root via `AEROCAD_CFD_DIR` in isolated processes. Preserve run artefacts separately from project archives. |
| `src/mcp`, `src/app/McpAccess.cpp`, `docs/mcp.md` | Reuse tool definitions and consent semantics. Replace the Qt local-socket dependency for server sessions. |
| `tests/e2e/test_workflow.cpp`, `tests/gui/golden_journey.ui` | Retain engine tests. Derive browser acceptance tests from real user actions. |

In M0 export a **parity matrix** grouped by workflow, covering command names, effects, desktop-only interaction, browser implementation, tests, known gaps and owner. Include commands that should remain internal. Track all features through migration, including those added on main after this baseline. A command count alone cannot establish parity.

## 3. Proposed implementation boundaries

Use the existing repository. Add a headless C++ worker linked with `AeroCAD::commands`, a small HTTP service, a React + TypeScript + Three.js client, and a Docker Compose deployment. Suggested locations are `src/worker/`, `server/`, `web/`, `deploy/gmk/` and `tests/web/`. Prefer a thin Python/FastAPI gateway with SQLite for the catalogue and durable job metadata. Record any better fit in a short decision note before expanding it. Start with one host, one authenticated operator and one writer per project.

1. **Browser and gateway.** Serve UI, versioned REST API, binary mesh downloads and WebSocket events from the same origin. Authenticate the operator, check origin and project access, and limit requests. Keep camera movement local. Do not send mouse moves to GMK for every frame.
2. **Project and worker.** The gateway owns identities, upload staging, quotas and worker lifetime. Use a private framed IPC stream with request IDs between gateway and worker. Keep one serial queue per session. A worker crash must leave other projects and the gateway alive. Start with a bounded worker pool and evict only clean, idle sessions.
3. **Storage.** SQLite indexes immutable native project revisions, assets and jobs. Persist the actual geometry in native project files. Write a new file to a temporary path, validate, flush and rename it before committing its catalogue pointer. On failure retain the previous revision. Reconcile orphaned files on startup. A catalogue change must never invalidate a still-referenced project.
4. **CFD.** Run a separate, bounded OpenFOAM worker with a fixed execution path. Prefer the existing local solver backend inside the solver container. Reuse the native case writer and readers. Mount only the needed job inputs and outputs. No Docker socket, host SSH keys, arbitrary commands or engine installation endpoints in the web stack. Start with one solver job at a time.
5. **Operations.** Keep app data, solver runs, disposable previews and backups distinct. Record image digest, full Git SHA, compatible catalogue and project versions, OCCT version and solver image/version. Avoid requiring a GPU on GMK for the first release.

### First API contract

These routes are proposed. Publish a machine-readable contract plus integration tests in the same change.

| Request | Required behaviour |
|---|---|
| `GET /api/health` and `GET /api/ready` | Minimal liveness and readiness. Expose deployment SHA and format compatibility to the authenticated operator. Detect missing storage and a failed worker probe. |
| `POST /api/v1/projects`, `GET /api/v1/projects/{id}` | Create or reopen the project. Return revision, part IDs, bounds, visible state, units and writer status. |
| `POST /api/v1/projects/{id}/assets` | Stream a bounded upload. Return an opaque asset ID, byte count and checksum. Validate content before use. |
| `POST /api/v1/projects/{id}/commands` | Accept an allowlisted action, validated parameters, expected revision and request ID. Resolve assets internally. Return the new revision and changed parts or a job ID. |
| `GET /api/v1/projects/{id}/parts/{part}/mesh?revision=R&lod=L` | Return versioned binary vertex and index buffers, coordinate metadata and a cache validator. Keep full meshes out of JSON. |
| `POST /api/v1/projects/{id}/save` | Commit a durable snapshot and return the saved revision. Reopen from disk in a fresh worker to verify. |
| `GET /api/v1/jobs/{id}`, `POST /api/v1/jobs/{id}/cancel`, `/api/v1/events` | Durable job status, cancellation and scoped progress. Reconnect by fetching current state before consuming new events. |

Start with import, part list/bounds, rename, visibility, undo, redo and history. Wrap project open/save in server-owned operations. Map upload IDs to private paths for `document.import`. Reject user-supplied host paths, unbounded archive expansion, path traversal, cross-project references and unapproved operations. Treat paths in imported manifests as untrusted metadata. Never expose the raw command registry as unrestricted RPC.

**Consistency tests.** Two tabs editing revision 7 must yield one revision 8 and one explicit stale-write conflict. Repeating the successful request ID with the same payload must return its original result. Reject reuse with a different payload. Discard a delayed mesh or fit result for a superseded revision. Show dirty, saving, saved and failed states correctly. Preserve live undo across browser reconnects while the session lives. Reopening a saved file restores its parametric timeline. Document the lifetime of in-memory undo separately.

## 4. Milestones and acceptance

Indicative effort in engineering days for one experienced implementer. Estimates cover the defined workflows. Re-estimate after the first delivery using measured results and the parity matrix. Additional parity gaps, review delays and hardware changes can extend the schedule.

| Stage | Days | Work and exit test |
|---|---:|---|
| M0 · Baseline and staging | 1–2 | Reproduce the headless build, run baseline tests, inventory commands and GUI-only steps, create isolated Compose services and deployment checks. The reported SHA matches the tested image. |
| M1 · Persistent CAD session | 3–5 | Implement authenticated project lifecycle, uploads, command dispatch, durable save, revision checks and recovery. Verify two-project isolation, worker death, full disk and invalid input without losing a saved project. |
| M2 · Browser viewport | 4–6 | First implement the delivery in §1. Then add progressive detail, orbit/pan/zoom, fit, view cube, part tree, hide/isolate, orientation and units. Test a multi-million-triangle scan without degrading source geometry. |
| M3 · Scan preparation | 4–6 | Add measurement, alignment, calibration, section, repair, selection, brush, lasso and surface fitting with progress and cancel. Confirm selections on the original mesh after zoom and LOD changes. |
| M4 · Parametric editing | 8–12 | Sketch on planes, scans and curved faces. Support constraints, dimensions, extrude, cut, shell, fillet, booleans, transforms, parameters, preview and timeline edits. A cancelled preview leaves history intact. Navigation during sketching must add no points. |
| M5 · Aero parts | 5–8 | Create a lip or fin on a curved bumper, vary thickness, ridge, taper and fade-out, regenerate and compare two design variants. Run export checks and reimport a trial STL and STEP before proceeding. |
| M6 · Wind tunnel | 5–8 | Implement durable solver jobs, queue, cancellation, progress, force plots, pressure/velocity views, streamlines and A/B comparisons. Complete the experiment and acceptance checks below. |
| M7 · Interchange and agents | 3–5 | Complete STL, OBJ, PLY, 3MF, STEP, IGES and BREP input, STL/STEP/3MF output, per-solid export, native project transfer, run downloads and project-scoped MCP. Check variants, recovery and access revocation. |
| M8 · Cutover | 5–8 | Close outstanding parity gaps, verify real browser workflows on Mac and Windows, measure performance, rehearse backup/restore and rollback, publish the operator guide and switch the default entry point after acceptance. |

**Planning range — 38–60 engineering days.** The first full M0–M2 checkpoint is 8–13 days. The initial visible slice should precede the rest of M2. These are estimates, not delivery dates.

## 5. GMK deployment is part of M0

**Ship a real, independent staging container on GMK in M0.** The first image contains compiled web assets, the gateway and the headless C++ worker as a supervised child process. Use a multi-stage build. Launch it with Compose project `aerocad-staging`, service `app`, container `gmk-aerocad-staging`. Run the solver as a separate `solver` service under a later Compose profile. Restarting the app must leave running solver jobs alone. Publishing a Dockerfile without running the image on GMK leaves M0 deployment open.

### Installation sequence

1. **Inspect first.** On the authorized host verify identity, CPU, available memory, filesystem mounts and free space, Docker storage, Compose version, bound ports, route to the private interface and existing services. Record a sanitized before/after inventory. Use environment configuration for host, port, mount root and credentials. Do not commit the owner's host details.
2. **Reserve a separate namespace.** Use a verified free port, a dedicated data directory on a confirmed mounted filesystem, private network, image tags, release lock, backup namespace and logs. Fail closed if a mount is missing or a name belongs to another service. Never repurpose the track editor deployment, its volumes, its updater, CI runner or its backup destination. Keep the existing service index unchanged during staging.
3. **Build from a clean tracked tree.** Include a restrictive build context and a lockfile for dependencies. Exclude local scans, build directories, project files and secrets. Build for the host architecture, run tests, record OCI revision and immutable image ID. Transfer a reviewed image or a tracked source archive to GMK. Verify the digest or checksum before starting. Never execute arbitrary PR code with host privileges.
4. **Install repeatably.** Provide a documented idempotent installer and an example environment file with placeholders. Validate Compose configuration. Run unprivileged with a read-only root, bounded temporary storage, dropped capabilities, no privileged mode and explicit CPU, RAM and process limits. Mount only dedicated writable data paths. Bind to loopback with an SSH tunnel until authenticated private access is verified. For LAN/VPN access use an authenticated HTTPS entry point on the private network. Keep all other ports internal.
5. **Verify the live container.** Check actual limits, mounts, image identity, health and readiness. In M0 use a temporary project and the native test fixture to prove worker execution inside the deployed image. Restart only the AeroCAD app and verify its probe again. Confirm other services still respond. Report the working URL or exact tunnel command, full SHA and image ID. Repeat with the full browser scenario in M2.
6. **If host access is unavailable**, still build and test independently wherever possible. Deliver the installer with an exact copy/paste command for the missing authorized step, needed privilege, expected output and rollback. Flag GMK deployment as unverified. Resume local implementation without waiting for access. Never claim deployment from a local run.

Initial staging ceiling to try after preflight is 4 CPU cores and 8 GiB for the app. Measure actual memory pressure during import, save and regeneration. Start the solver experiment separately with one job, at most 4 CPU cores and 8 GiB if headroom permits. Ensure OpenFOAM process count respects the assigned budget. Reassess using measured peak use, concurrent services and storage growth. Do not resize volumes, prune Docker globally or reserve disk on the basis of installed RAM.

### Release and recovery model

Borrow the tested-SHA, restore rehearsal and format checks from ACTrackEditor. Keep AeroCAD's GitHub branch and review process. Implement independent tooling with `preflight`, `deploy-staging`, `status`, `backup`, `restore-check` and `rollback` operations. Add automatic release checks only after a manual rehearsal succeeds.

- **Candidate.** Match test evidence to the exact commit and image. Staging uses disposable or explicitly copied data. A local candidate may be marked unreviewed on isolated staging. Stable deployment accepts only reviewed, merged, green main builds with fresh evidence for the actual deployed SHA.
- **Backup.** Before upgrades and on a daily timer, take a consistent snapshot of catalogue, native revisions, uploaded assets, retained exports, case inputs, settings, job metadata and retained results. Coordinate active writers and use a consistent SQLite backup. Keep regenerable caches outside recovery requirements. Use a dedicated restic repository or isolated destination on the NAS through the existing backup infrastructure. Keep a manifest with format versions, hashes and snapshot ID.
- **Rehearsal.** Restore into a new empty directory. Verify checksums and SQLite integrity, open an actual project, regenerate a part, verify retained results and run the candidate against this copy. Never point a rehearsal at live data. Abort promotion on failed verification or insufficient space.
- **Switch.** Hold a release lock, drain writes, pin the previous image and capture a final consistent checkpoint. Switch only AeroCAD, run health plus a disposable project test, and record the result. Keep running simulations pinned to their original solver version.
- **Failure.** On first installation stop only the failed new container and retain its data and logs. On upgrade roll back the image only after proving the old binary can read every active format on a copy. Otherwise preserve current data, prevent incompatible writes and report the required forward fix. Never restore over a live directory automatically. Test both rollback branches.

## 6. Required evidence

### Baseline and first delivery

Run these commands from a clean checkout in a Linux build environment with the repository dependencies. This is a proposed verification procedure. Record actual results and failures.

```sh
cmake -S . -B build/gmk -G Ninja -DCMAKE_BUILD_TYPE=Release \
  -DAEROCAD_BUILD_APP=OFF -DAEROCAD_BUILD_TESTS=ON \
  -DAEROCAD_WARNINGS_AS_ERRORS=ON
cmake --build build/gmk --parallel 4
ctest --test-dir build/gmk --output-on-failure -LE 'gui|openfoam' --parallel 4
printf '%s\n' '[{"name":"commands.list","params":{}}]' | build/gmk/bin/aerocad-cmd -
```

Keep the existing Linux and macOS checks. Maintain a separate headless build check and a repeatable browser suite. Run real GUI, OpenFOAM and validation checks separately under the repository agreement. A skipped solver check provides no evidence of a working solver.

| Test | Evidence needed |
|---|---|
| Small repeatable fixture | Import `tests/data/models/dome_scan.stl` in the browser. Compare part count, triangle count and bounds in mm with the CLI on the same input. Confirm orientations with an asymmetric marker. |
| Real interaction | Use Playwright with actual pointer and keyboard events. Orbit, zoom, fit, rename, undo, redo, save, close, restart the service and reopen from a new browser context. Verify the saved name, geometry, revision and visible pixels. Include reproducible steps and screenshots using public fixtures. |
| Persistence and faults | Test invalid upload, interrupted save, missing mount, stale tab, duplicate request, worker crash, reconnect and denied access. Failed actions must leave the last saved revision readable. |
| Large private scan | With the owner's local bumper scan, record original checksum, triangles, import time, first interactive frame, network bytes, peak server and client memory, frame-time distribution during orbit, save and reopen times. Verify the full source survives preview simplification. Keep private geometry and screenshots out of public artefacts. |
| Geometry accuracy | Match the engine reference in native units. Compare bounds within 0.01 mm for the STL fixture and exact source triangle count when no explicit repair was requested. Report floating-point discrepancies separately from rendering precision. |

**LOD rule.** Render a coarse preview promptly, then request finer geometry only for the relevant view or selected part. Cache by geometry revision. Show when preview detail is reduced. Resolve picks on authoritative geometry using an exact ray or an explicit mapping. Never apply a decimated face number directly to the original mesh. Verify known surface points at two detail levels. Preserve original precision through export and simulation preparation.

**Proposed performance targets for the first benchmark.** On the agreed LAN and reference client, target an interactive preview within 10 seconds after the large upload finishes and p95 orbit frame time at or below 33 ms at 1920 × 1080 with adaptive detail. Record client GPU, browser, resolution, network conditions and cold/warm runs. Measure before committing to these targets. A missed target requires a measured bottleneck and a follow-up test.

### Aerodynamic validation

- At M2 run a short, real OpenFOAM case from a known fixture via the isolated solver prototype. Record mesh settings, solver version, run ID and logs. Close the browser, restart the app only, reconnect and confirm progress continues without a duplicate run. Test cancellation, solver failure and job recovery. A solver restart must reconcile the previous job explicitly, never mark an interrupted run successful.
- At M5–M6 compare the same bumper with and without the new lip. Freeze input revision, included parts, orientation, speed, yaw, ground, turbulence, reference area and mesh policy. Show drag, lift, side force in N, Cd/Cl/Cs, sign convention, convergence, iteration history and warnings. Label a bumper-only result as a component study. Avoid whole-vehicle claims.
- Capture the case settings and raw outputs. Compare parsed results against the native reader on the same files. For separate solver runs quantify repeatability and mesh sensitivity before interpreting small changes. Display mismatched conditions and unresolved differences. Use `docs/cfd-validation.md` and the existing validation tests for physical checks. A successful solver exit alone is insufficient.
- For MCP, issue an explicit per-project session grant, log effects, revoke on disconnect, replacement, recovery and logout, and test that old tokens cannot act on another project. Keep solver administration and host paths outside agent access.

## 7. Review and handoff

Follow `AGENTS.md`, `CONTRIBUTING.md`, `docs/COLLABORATION.md` and the [shared working agreement](https://kozucharkadiusz.atlassian.net/wiki/spaces/AE/pages/51281950). Record the owner's web-first decision as a change to the prior macOS target. Retain the collaboration process, existing CI and regression reference. Use the CAD board, one owner per issue, feature branches from current main, Jira-keyed PRs and independent review of the latest head. Keep repository material in English. Report to Arek in Polish.

Each handoff must include issue, branch, PR, base/head/tested/deployed SHAs, image ID, exact commands and pass/fail/skip counts, evidence from the running UI, data compatibility, recovery status, known gaps and next action. Distinguish built locally, running on GMK, reviewed, merged and promoted. Keep a dated checkpoint in the agreed project records. Never mark a milestone complete with a missing exit test.

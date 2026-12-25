# M6 Web functional audit

**25 December 2026 · [CAD-307](https://kozucharkadiusz.atlassian.net/browse/CAD-307) · Codex Web session**

**NO-GO for staging.** The Web changes are ready for integration review. The tested commit contains the Web fixes in isolation. Combine the independently developed numerical and gateway changes in a separate candidate, repeat the full check from M4 and obtain independent review of that exact revision. The public open dome exercises failure handling and the UI. Its loads cannot determine a design choice.

## Scope and reproducibility

| Item | Evidence |
|---|---|
| Application and documentation bases | `5b29302af638562d8a83df8a992222a4b3976491` and `a9447341ef5824862a4525a32ce298b154808356` |
| Branch | `codex/CAD-398-399-m6-web-audit` |
| Tested Web commit | [`c733064183fd2eaa7b53314720d2cd20893e7f25`](https://github.com/FlappedEar/AeroCAD/commit/c733064183fd2eaa7b53314720d2cd20893e7f25) |
| M4 release | `4ed31f87c5cb7c08b9a4ac7da654e91d894b55e4` |
| GMK full job | `20261225T131706-46634b9b71` |
| Release image | `sha256:55ac56eee995e17045219f571b7fa4b02001809e2c2a080bc1db4045b323bf39` |
| Manifest SHA-256 | `cb0cd780d229047318780c509d2416f8ec1b2813dc8df3d68535fb1f1ea77cfa` |
| Evidence | [GMK receipt, comparison rows and browser measurements](m6-audit.json) |

The gateway, solver configuration, C++ sources, staging installation, main and user workspaces were outside the change set. The test controller used isolated GMK projects, an application container and a separate OpenFOAM v2506 container. The CFD audit used the public dome, a generated deflector, a box and the controlled responses identified below. No PR was opened because this repository starts GitHub Actions for PRs.

```bash
sha=c733064183fd2eaa7b53314720d2cd20893e7f25
previous=4ed31f87c5cb7c08b9a4ac7da654e91d894b55e4
deploy/web/remote gmk migration "$sha" --previous "$previous"
deploy/web/remote gmk build "$sha" --previous "$previous"
```

Record each returned ID. Inspect the final status, logs and images using the [GMK procedure](remote.md). Both commands create disposable data. The full job runs both installed scenarios. Run the focused command alone to repeat the CFD workflows during development.

## Findings and browser checks

| Jira | Reproduction and change | Before | After |
|---|---|---|---|
| [CAD-398](https://kozucharkadiusz.atlassian.net/browse/CAD-398) | M6 offered to lock B to an M4 result with no variant or members. M4 remains readable. Incompatible references are disabled and the form explains how to rerun A. A valid same-build pair still locks and solves. | [Legacy locked](../images/m6-audit/legacy-before.png) | [View only](../images/m6-audit/legacy-after.png) |
| [CAD-399](https://kozucharkadiusz.atlassian.net/browse/CAD-399) | Hold a native plan for 0° and edit yaw to 12°. The old preview used to reopen. The editor now drops obsolete results on form, part, assembly, revision, panel or variant change. A fresh plan is checked against the submitted body and direction. | [Old yaw](../images/m6-audit/stale-before.png) | [New assembly](../images/m6-audit/assembly-after.png) |
| [CAD-403](https://kozucharkadiusz.atlassian.net/browse/CAD-403) | Two controlled records with the same part, speed and mesh were hard to distinguish. Each row now shows variant, revision and run ID. One click jumps from the header to Runs. | [Ambiguous list](../images/m6-audit/records-before.png) | [Identified runs](../images/m6-audit/records-after.png) |
| [CAD-404](https://kozucharkadiusz.atlassian.net/browse/CAD-404) | The form accepted 10001 m². Native browser constraints now check area, reference length and floor limits before a request. Invalid controls in collapsed air settings are revealed. Construction entities cannot become measured bodies. | [Above limit](../images/m6-audit/limits-before.png) | [Validation](../images/m6-audit/limits-after.png) |
| [CAD-405](https://kozucharkadiusz.atlassian.net/browse/CAD-405) | Release the dialog and project WebGL contexts when their canvases leave the page. A retained browser handle checks actual loss separately from garbage collection. | [Field view](../images/m6-audit/comparison-before.png) | [Field and direction](../images/m6-audit/comparison-after.png) |
| [CAD-406](https://kozucharkadiusz.atlassian.net/browse/CAD-406) | Delay the comparison and change the selected B. The old dialog could show a different B. The request now pins both IDs and locks both selectors until completion. | [Changed B](../images/m6-audit/loading-before.png) | [Loading state](../images/m6-audit/loading-after.png) |
| [CAD-407](https://kozucharkadiusz.atlassian.net/browse/CAD-407) | Set both Cp bounds to zero on a short dark display. Keep the last valid map and legend, explain the invalid interval beside the controls and keep the comparison actions visible. | [Empty stage](../images/m6-audit/scale-before.png) · [Clipped report](../images/m6-audit/narrow-before.png) | [Valid map](../images/m6-audit/scale-after.png) · [Compact report](../images/m6-audit/narrow-after.png) |
| [CAD-411](https://kozucharkadiusz.atlassian.net/browse/CAD-411) | The 1440 px toolbar hid the project name and clipped Save. Labels now fit the available space in stages, keeping Wind tunnel visible as text from 960 px. | [Cropped header](../images/m6-audit/toolbar-before.png) | [Complete header](../images/m6-audit/refusal-after.png) |

### Reproduction record

| GMK job | Commit | Observations on the affected UI |
|---|---|---|
| `20261225T120621-3ca8f0e491` | `89cba3a2b439974795c572d8694f229b6e7bcb83` | Original M6 client. The setup locked to the legacy run. A delayed preview displayed 0° while the input behind it showed 12°. |
| `20261225T121236-caa106d863` | `5bb2b23d7b7486bcbb2b54b5e87949ccc063e69a` | The first complete saved-B rehearsal passed. The [matched report](../images/m6-audit/loads-before.png), paired field, short report and invalid scale captures precede CAD-403–407. |
| `20261225T121620-1846aa71cf` | `79ba8541f10750911c5b0ed11eeafd6037151d87` | Captured the ambiguous list and accepted area before the diagnostic stopped at a selector. |
| `20261225T123328-81f44119b8` | `6264fed86d968c9bb21eff4a1260c447729a9f08` | Diagnostic branch `codex/CAD-406-m6-repro`. B displayed `run-1` while the report named `run-2`. Both rows had identical captions, 10001 m² passed client validation and all four retained WebGL contexts remained live. |

The full job `20261225T123902-a086da9df4` at `bc0a30a1f09764ca29bcff2fc4c8afcbae9543f7` passed the original automated checks, including saved-B recovery with restic `490e1747`. Visual review of its 1440 px capture exposed CAD-411. The new check covers a saved and a dirty project at 12 widths from 768 through 1920 px, including both sides of each label breakpoint.

All images marked “after” come from the full GMK job in the scope table. A screenshot records presentation. The Playwright assertions and GMK logs establish request order, numerical checks and resource release.

### Setup and data ownership

- The original M4 API omitted the per-run geometry digest. The migration test compares the shared run inventory across versions and independently checks the M6 digest against the saved M4 part.
- Chromium exercises the mesh controls at 960 and 1280 pixels, lower boundary changes, rotation controls, incidence, a turbulence model change and a reference area override, a Mach warning, the open-edge warning and duplicate clicks. A second tab changes the project while a submission is held. The stale POST must receive 409 and leave the queue empty.
- A public open shell deliberately exercises geometry warnings. The pressure, velocity and load records in the installed scenarios come from OpenFOAM. Controlled data is used for the ambiguous list, deterministic warning and near-zero cases, delayed comparison and a mismatch injected into a response copy.

### Fields and reports

- [Pressure in Pa](../images/m6-audit/pressure-after.png), [speed and vectors](../images/m6-audit/velocity-after.png) and [animated tracks](../images/m6-audit/tracks-after.png) use real fields. Cp is dimensionless. At 20 m/s and 1.205 kg/m³, a unit of Cp corresponds to 241 Pa of gauge pressure. The test visits all three plane stacks, changes slices rapidly and exercises opacity, fit, animation and pause.
- [Matched comparison](../images/m6-audit/loads-after.png) and [incompatible history](../images/m6-audit/refusal-after.png). Both map halves use a single scale checked against the largest absolute Cp in the two binary surfaces. A drag on either half must update both projection and model-view matrices consistently.
- The table uses B minus A and divides percentages by the magnitude of A. Values at or below 10⁻¹² in magnitude leave the percentage empty. Negative lift, missing side coefficients and a near-zero reference are tested separately. The installed pair compares every CSV value with JSON and every Markdown row with the five-significant-digit screen. CSV adds both run IDs and the warning flag after the original columns. Consumers that assume exactly five columns need adjustment. Mismatches disable CSV and paired maps and suppress deltas.

### Interaction review

The usability references were Fusion for model selection, SimScale for preflight checks and ParaView for linked field views. The evaluation follows tasks in AeroCAD. It includes no timings in those other applications.

| Starting point | User action | Outcome and remaining friction |
|---|---|---|
| Saved design with the tunnel closed | Pick a body, open Wind tunnel, preview the domain. Three clicks with default settings. | A secondary body takes two more clicks to reveal and select. The count survives collapsing the list. The [preview](../images/m6-audit/tunnel-after.png) shows dimensions and estimated cost. An open scan still needs repair before engineering use. |
| Open setup with saved runs | Click Runs, expand a record and choose Inspect flow. Three clicks. | The jump skips the long form. Check the revision and run ID before following [iteration history](../images/m6-audit/result-after.png) and [residuals](../images/m6-audit/residuals-after.png). Detailed checks still require vertical scrolling. |
| Two compatible runs selected | Click Compare runs, then Compare pressure. Two clicks. | Both pressure maps share one camera. A mismatched pair retains the reason and the individual values. With a short window, scroll the table and checks independently of the actions. |
| Two equal range endpoints | Click Auto range. One click. | The last valid scale stays visible while typing. The warning clears on reset. |

The CFD walkthrough covered 960 × 640 in dark mode, 960 × 800 and 1280 × 800 in light mode, and 1440 × 900 in dark mode. The narrow report stacks its chart below the table. The desktop sidebar, toolbar icons on narrower displays and the need to scroll through long warnings remain usability constraints. This was a task walkthrough with scripted browser checks, without a participant study.

## Upgrade, recovery and release decision

1. M4 imported and saved the 9,375-triangle public dome at revision 1. Its real four-process OpenFOAM v2506 simulation finished before the upgrade. M6 verified both files and [opened the historical result](../images/m6-audit/history-after.png) with 14,071 cells. The run reached its 300-iteration cap with convergence warnings that were still visible in M6. Its missing variant and member list prevent its use as a matching reference.
2. In Chromium, the operator workflow duplicated A and named the new variant **B deflector**. A same-origin Web API command placed a 140 × 30 × 18 mm solid. The UI saved revision 4 with both bodies, no pending changes and a matching saved revision. The original scan geometry ID stayed `061fd5468a9efb86a81db23bd300ad3d`. The deflector ID was `1f69ae72346f575329215f2bded24fa9`. The two-body case finished at yaw 12°. The submitted body list, settings and revision matched the fresh preview. The model-space flow vector matched (−sin 12°, cos 12°, 0).
3. After an application restart, the test checked the clean revision, absence of recovery, variant names, complete part records, bounding boxes, timeline, both run records and result objects. It switched to A, checked the original one-body design, returned to B, compared the two-body design and **saved B again before backup**. A separate project saved its changed B too. It exercised an application restart during the A solve and a matched B solve.
4. Restic snapshot `10df61b7` passed the repository check and restored to a new directory. Both saved projects opened and all seven files passed checksum verification. The M4 rollback and the M6 return each repeated that 2/2 project and 7/7 file check. The M4 browser reopened the clean active assembly, verified its design and both run entries, and made no edits.
5. On returning to M6 the test rechecked the saved active B, both designs, run metadata, results and surface hashes. The [return capture](../images/m6-audit/restored-after.png) follows the final A → B switch. Switching variants itself changes the active revision, which explains “Unsaved changes” in this last screenshot. The clean-state assertions ran before those switches.

| Run | Source | SHA-256 of the ACF1 surface after upgrade, after restart and after return |
|---|---|---|
| `20261225-132250-dome-scan` | M4 original · r1 | `0dcc5a4f767d49f132fad05bd3d974f287edb5708cfec91c006885dc928899d0` |
| `20261225-132308-dome-scan` | M6 assembly · r4 | `f8bb091e6c509fea0bc9be82f150466109a6820b8b4d2f08be35b1f20d5ae70a` |

The rollback test is read-only in M4. M4 has no variant selector. It reopens the saved active assembly. Only the return to M6 verifies switching both designs again. The release backup contains saved project revisions and uploads. The solver directories persisted separately across restarts and image changes. Restoring an empty host from the project backup alone would not reconstruct the simulations.

## Measurements and remaining checks

All 13 stages passed. The dry release check verified the tested image, archive, manifest, commit and deployment files without accessing staging.

| Check | Result |
|---|---|
| Tooling, worker and CTest | 26 tests, 40 worker cases with 1,670 assertions, 595 CTest passes |
| OpenFOAM v2506 | Box 49 assertions and Ahmed 7 assertions passed |
| Chromium | 110 temporary-environment passes. Two installed scenarios ran separately. The migration scenario passed all four phases and the matched-pair scenario passed after a restart during A. |
| Gateway | 163 passes with one Starlette TestClient deprecation warning for httpx |
| Lab resources | 584.62 s active, 0 s queued, 14.00 GiB peak for the whole lab slice including cache, 2.31 GiB peak storage growth |
| Field animation | SwiftShader, 1195 × 416 canvas, 44,269 track points. A 45-interval sample recorded 46 particle draws, median 16.7 ms and 95th percentile 66.7 ms between animation callbacks. |
| WebGL cleanup | Three preview contexts, the project viewport and four reopened field contexts all reported loss after closure with handles retained. The next project view worked. |
| Browser memory | After forced garbage collection, used JS heap changed from 7,762,728 to 7,954,544 bytes across four field reopenings. Backing storage changed from 2,419,495 to 2,419,434 bytes. This short run cannot exclude a slow leak or quantify GPU memory. |

The matched M6 pair used `20261225-132323-dome-scan` and `20261225-132336-dome-scan`. The two surfaces had 1,454 and 1,719 samples. The displayed Y slice had 503. The comparison checked all 12 exported rows. For example, drag moved from 0.81190 to 0.97504 N, a difference of +0.16314 N (+20.09%). The scan has 329 open edges. The exports identify a warning, and these figures illustrate report arithmetic only.

Intermediate jobs exposed a mistaken M4 metadata assumption (`015f7f8`), a Playwright selector issue (`79ba854`), a test handle typing error (`f7bce83`) and the short-screen report problem (`bd1fb19`). Their failures are excluded from the final counts.

The first attempt at the toolbar build stopped before checkout with 21.5 GiB free. Normal cleanup reclaimed no space. With both lab locks held, maintenance removed 5.43 GB of unused regular build cache older than two hours from the dedicated rootless lab builder. The retry kept the 22 GiB preflight limit.

The browser timings cover software-rendered Chromium and the public fixture. They cannot establish interactive performance on a workstation GPU, the two-million-point limit or a large private vehicle. Verify the integrated candidate against CAD-395–397, CAD-400–402 and CAD-408–410, preserve solver evidence separately, and repeat the migration and review gates before considering staging.

# AeroCAD Web M5 and M6 integration review

The [subsequent physics audit](m6-physics.md) evaluates aerodynamic accuracy independently.
Its solver and reporting changes are outside the RC1 archive reviewed here.

**25 December 2026 · GO for an operator-controlled staging trial on GMK.** The incoming `59e7efc` is superseded. The recommendation covers the specific tested release and the M4 baseline below. Staging remains on M4. This review does not authorize deployment, production use or aerodynamic sign-off.

## Release receipt

| Item | Value |
|---|---|
| Branch | `codex/CAD-307-m5-m6-rc1` |
| Tested application and installer | [`fb476d145ad4a0891d3fac7b049063f85ae6267d`](https://github.com/FlappedEar/AeroCAD/commit/fb476d145ad4a0891d3fac7b049063f85ae6267d) |
| Git tree | `ef33cc1dddf6c465045dda4bf9b65c5b58ddc3bf` |
| Previous version, confirmed by API and installer record | `4ed31f87c5cb7c08b9a4ac7da654e91d894b55e4` |
| Focused migration | `20261225T200904-a5fdf633ff` · 9 stages passed |
| Full build | `20261225T201136-dd54a3b565` · 13 stages passed in 658.8 s |
| CFD study | `20261225T201138-f9df1edf05` · 4 stages passed |
| Controller | `e0c281f3a292e620eae501ee8d16cb100f5ec4876b8a6b16cd93736833bb9db3` |
| GMK image | `sha256:02e9fcf21b58f1328dc182cbccfab5e161c1b3ff91da0060b355a274e8935eb8` |
| Manifest SHA-256 | `a5184076ee754335bfae814f9e1b24a85e8d72dd773278a6e2a7a23f9fee615a` |
| Compressed image SHA-256 | `2426dac351e15b29ee8454b3a7f3878c46f3abb6e0a31527bfeedc7267f0f05f` · 212,246,017 bytes |
| Private installer SHA-256 | `b5156058d26ad948df30c5df65052bb9fc7094e0e45017d8713bb373873aafdd` |
| Data compatibility | Catalogue 1, project format 1 |

[Machine-readable receipts, checksums and reference cases](m5-m6-rc1.json) · [Jira release record](https://kozucharkadiusz.atlassian.net/browse/CAD-307) · [Operator guide](deployment.md#prepared-m5-and-m6-update)

The documentation commit is separate from the application SHA. A clean checkout of the application SHA performed dry verification and `ship --prepare`. The latter copied the tested image between accounts on GMK, checked all deployment files against Git, then verified the independent package and receipt with `install --verify`. The private package is outside automatic lab cleanup. Nothing was installed on the live service.

## Tests run by Codex

| Area | Outcome |
|---|---|
| Tooling, worker and native | 28 tooling tests, 46 worker cases with 1,936 assertions, 611 CTest cases passed |
| Chromium | 143 passed. The two installed-only scenarios ran separately, including four migration phases and a real solver journey |
| Gateway and release tools | 215 passed. Two warnings about the Starlette test client and asynchronous transport cleanup (CAD-448) |
| OpenFOAM v2506 | Box controls passed 95 assertions. Ahmed passed 11 assertions. The build's medium Cd was 0.321145 |
| Regression coverage | Stable outline selection, the earlier fillet, face matching, persistence of fitted variants, long export names, stale Save replies and a cylinder pick matched to its actual body |
| Rejected data | A controlled browser response for truncated loads retained the provisional trace and rejection reasons. On the installed application, the UI withheld final deltas and CSV for incompatible conditions. A separate compatible pair exercised linked views and exports |
| Backup and recovery | The full build repeated the focused rehearsal from M4. The restored M4 snapshot ID was `816be2ff6ddc1bd10c870251dee7ca5daabe48d317636f95785673be5f7bfa7e`. All snapshot IDs here are disposable lab evidence |

The original run `20261225-201759-dome-scan` stayed at revision 1. The assembly run `20261225-201831-dome-scan` stayed at revision 4 with variant ID 2. Their surface SHA-256 values were respectively `74372c8f2342ebc1f411876dd392dcc88663ec5b30be8d3544ee2e713f3edec5` and `c8cef77d6ff4b8646b5c9a4f185ab213e490ede1866b6aa4e854e9cc158847d3`. Both values survived restart and return from M4.

## What was reviewed

Codex reviewed Claude's M5 audit `6a0a12970afd18f05b84aba6b2a4f25feb073d31` against `901ee56280a483eb590bf2d56332c8f1b6cd73b3`, then checked the combined tree with M6 `56d2f2e0b868d0b5179d8b946df9248c191e2f2f`. The two parents of the [incoming merge](https://github.com/FlappedEar/AeroCAD/commit/59e7efce5c4cec5c676afd1deae44731b9bb6487) match the handoff in CAD-307 comments 13924 and 13934. The original standalone M5 recommendation does not cover this integration.

The five conflicts were in `src/worker/Worker.cpp`, `deploy/web/lab/checks.py`, `deploy/web/remote`, `docs/web/client.md` and `docs/web/index.md`. The [follow-up diff](https://github.com/FlappedEar/AeroCAD/compare/59e7efce5c4cec5c676afd1deae44731b9bb6487...fb476d145ad4a0891d3fac7b049063f85ae6267d) excludes this evidence commit. All builds and runtime tests used `deploy/web/remote` on GMK under `/srv/lab`.

| Integration point | Verification |
|---|---|
| Worker dispatch | The exception boundary and preview recovery enclose the M6 planning, run preparation and field paths. Native regressions and real solver journeys use the combined worker. |
| Lab controller | Preserved the M4 migration mode, cleanup limits and candidate's installed rollback tool. Distinct test projects and the original project ID prevent a successful open of the wrong project. |
| Browser | Local tests use separate catalogues. The installed bridge preserves the project and job directories across browser and application restarts. M4 omits the box support field, which M6 represents as null. Only the cross-version representation is normalized. |
| Documentation | Kept both audit guides, graphics guidance, deployment and lab instructions. |
| Scope | The integration follow-up changes the Web UI, release and lab tools, tests and docs. No new edits to C++, the Python gateway or the solver configuration. No merge, workflow dispatch, staging installation or user projects. |

## Reproductions and corrections

| GMK job | Result and action |
|---|---|
| `20261225T191745-4bd28ecc48` | The incoming SHA completed six Ahmed and nine NACA cases. Repeated on the candidate below. |
| `20261225T191747-d279be47f5` | Incoming build stopped in Chromium. Fit all included two older sketches. The trace showed a ray at y = −10.216 mm directed nearly along −X, outside the 10 mm cylinder radius. The test now frames the cylinder from the front and verifies the support ID. Picking tolerance is unchanged. |
| `20261225T192426-f8acbfe278` | Test-only change on the incoming application. A thickness edit erased a selected point. A later rectangle enlarged the part. The corrected dialog retains an explicit selection until the user changes it. |
| `20261225T193036-10b61a5e82` | 215 gateway tests passed, including wrong previous SHA, work appearing during backup and a mismatched snapshot receipt. An intermittent asyncio cleanup warning is tracked in CAD-448. |
| `20261225T193326-c5806a4db7` | The corrected outline passed. New tests reproduced a late Save reply enabling Undo after restart and identical download names for A and B. The cylinder miss also repeated. The browser now ignores obsolete session replies and protects the variant designation in long or ambiguous names. |
| `20261225T194618-677bcff112` | Preflight stopped before checkout for insufficient disk space. Used the GMK lab's own cache cleanup. Resource limits stayed in force. |
| `20261225T200438-88ee3650c6` | The first saved lip check found about 3 × 10⁻¹⁴ mm of BREP round-off. Compare rebuilt body bounds within 10⁻⁹ mm and require byte-identical full-resolution display meshes. The original imported scan and the saved deflector remain exact comparisons. |

## Migration and rollback

1. Installed M4 in a fresh isolated Compose project. Imported and saved the public dome, then completed an OpenFOAM v2506 simulation before the upgrade. The guarded updater checked the previous commit, API, unsaved count, idle solver and queue. It restored the specific M4 restic snapshot by full ID with file verification and opened the saved project in both engines.
2. Opened the original run on M6. Duplicated A as **B deflector**, added a 140 × 30 × 18 mm body and saved the changed variant. The new two-member assembly ran at 12° yaw. The different conditions intentionally exclude this pair from a quantitative comparison. The UI rejected a stale preview and an incompatible comparison. A second project covered a matched pair, a browser disconnect and restart during a solve.
3. Restarted, checked the saved project and both runs, switched to A and back and saved B again. Compared the timeline, variant names and IDs, part metadata and geometry, run records, result details and SHA-256 of both surface fields. The project backup reopened **3 projects and 9 files**. The test retained solver jobs separately across the engine changes. The backup covers neither job directories nor unsaved recovery data.
4. Saved a fourth project with an intentionally missing outline. M4 had to refuse it first. Only the isolated lab retried the named part-count mismatch. Both engines verified **4 projects and 11 files** at rollback and return. M4 read B and the healthy lip without editing. M6 reopened both designs and both runs, and the lost outline was still reported as failed.
5. The modelling fixtures compare A/B/A with 2 mm and 4 mm thicknesses. From before save to reopen, the checks retain all metadata and require identical LOD 0 mesh payloads for rebuilt bodies. They compare the reopened part records exactly across subsequent engine starts. File checksums, project identity and the independent field digests remain separate checks.

## CFD study on the release SHA

These are repeatability and sensitivity checks with OpenFOAM v2506. See the [numerical audit](m6-numerics.md) for the controls, reference data and differences from the experiments. The [full case data](m5-m6-rc1.json) include residuals, mesh warnings, wall resolution and force components. A successful study job means that the controls ran and the results could be evaluated. It does not certify physical accuracy.

### Ahmed body at 25°

| Mesh | Probe | Domain factor | Cells | Steps | Cd | Cl |
|---|---|---:|---:|---:|---:|---:|
| coarse | preset | 1 | 10388 | 118 | 0.462002 | 0.292818 |
| medium | preset | 1 | 65875 | 180 | 0.321020 | 0.259365 |
| medium | preset | 1 | 65889 | 179 | 0.321110 | 0.260030 |
| medium | preset | 1.5 | 78310 | 179 | 0.319644 | 0.260911 |
| medium | surface | 1 | 159950 | 175 | 0.298731 | 0.289684 |
| medium | gap | 1 | 119959 | 152 | 0.306989 | 0.265756 |

All six force histories settled before residual convergence. The two medium repeats differ in Cd by 0.000089. Changing surface or gap refinement produces a much larger shift. Small differences between designs need a mesh sensitivity check.

### NACA 0012

| Grid | Angle | Re (millions) | Wall | Steps | Stop | Cl | Cd | Cd error |
|---|---:|---:|---|---:|---|---:|---:|---:|
| 113 × 33 | 4.04° | 6.00 | standard | 1800 | limit | 0.455367 | 0.008914 | 8.32% |
| 225 × 65 | 4.04° | 6.00 | standard | 672 | residual | 0.449279 | 0.008216 | -0.17% |
| 225 × 65 | 10.12° | 6.00 | standard | 1317 | residual | 1.103945 | 0.009607 | -20.01% |
| 225 × 65 | 10.12° | 6.00 | standard | 3200 | fixed | 1.103062 | 0.009224 | -23.20% |
| 225 × 65 | 10.12° | 6.00 | low Re | 3200 | fixed | 1.101816 | 0.009180 | -23.57% |
| 449 × 129 | 4.04° | 6.00 | standard | 1800 | limit | 0.424185 | 0.009136 | 11.01% |
| 225 × 65 | 10.12° | 5.95 | standard | 3200 | fixed | 1.102632 | 0.009245 | -23.03% |
| 113 × 33 | 10.12° | 6.00 | standard | 3200 | fixed | 1.109893 | 0.005194 | -56.75% |
| 449 × 129 | 10.12° | 6.00 | standard | 3200 | fixed | 0.999514 | 0.015486 | 28.94% |

All nine cases reported high aspect ratio cells. Fixed-step runs disable residual stopping. At 10.12° the medium run reached the residual criterion after 1,317 steps, yet its drag was 20.01% below the reference. The coarse fixed-step pressure contribution to Cd was -0.001251. The finest fixed-step grid gave a total Cd 28.94% above the reference. These data do not establish grid independence.

## Screenshots and interpretation

The first outline capture comes from the reproduction on `d3bd8e9`. The remaining eight captures come from the full GMK build on `fb476d1`. All use test data. The open dome intentionally produces warnings about 329 open edges. Its loads exercise the UI and storage workflow only.

| Explicit selection before correction | Same edit with the correction |
|---|---|
| ![Both rectangles enter the lip](../images/m5-m6-rc1/outline-before.png) | ![Only the originally chosen rectangle enters the lip](../images/m5-m6-rc1/outline-after.png) |

| Installed application | What to look for |
|---|---|
| [M4 history on M6](../images/m5-m6-rc1/history.png) | Legacy attribution, original saved revision and iteration history |
| [Saved assembly domain](../images/m5-m6-rc1/assembly.png) | B deflector, both members, positive 12° yaw and the open geometry warning |
| [Invalid comparison](../images/m5-m6-rc1/refusal.png) | Different conditions and missing variant provenance. Differences are absent and CSV is disabled |
| [Matched Cp comparison](../images/m5-m6-rc1/comparison.png) | Two geometries with the same camera and colour scale, dimensionless Cp and warnings |
| [Pressure](../images/m5-m6-rc1/pressure.png) and [streamlines](../images/m5-m6-rc1/tracks.png) | Gauge pressure in Pa and speed in m/s |
| [After rollback and return](../images/m5-m6-rc1/restored.png) | Both runs and B's geometry. This view follows two more variant switches. They mark the working copy dirty after the clean reopen assertion |

## Independent review by issue

The following findings refer to Claude's original changes and the integrated GMK runs. Codex authored follow-ups to CAD-416, CAD-419, CAD-431, CAD-438, CAD-439 and CAD-446, plus CAD-447. They still need a separate reviewer for merge. No ticket was closed by this report.

| Issue | Review and evidence |
|---|---|
| [CAD-413](https://kozucharkadiusz.atlassian.net/browse/CAD-413) | The preview boundary now follows undo entry IDs even when the 200-step stack evicts the oldest entry. The full-history worker regression checks the document after cancellation. |
| [CAD-414](https://kozucharkadiusz.atlassian.net/browse/CAD-414) | Reviewed persistence of copied bodies and topology hints. The gateway regression saves and reopens a duplicate and checks its edges. |
| [CAD-415](https://kozucharkadiusz.atlassian.net/browse/CAD-415) | Worker state and command replies omit the large triangle and topology lists. The large-region fit tests check reply size and continued access to the project. |
| [CAD-416](https://kozucharkadiusz.atlassian.net/browse/CAD-416) | Checked explicit interior points, legacy profile indices and the intentional implicit all-outlines case for lips, fins and trims. The extra Chromium case removes an unselected rectangle, edits thickness and adds another rectangle. It checks both the saved point and the resulting body bounds. |
| [CAD-417](https://kozucharkadiusz.atlassian.net/browse/CAD-417) | New edge and face hints come from the design rolled back to the edited step. Native and gateway tests add an edge to an earlier fillet after a later join changed the body extent. |
| [CAD-418](https://kozucharkadiusz.atlassian.net/browse/CAD-418) | Reviewed normalized position, kind and direction when resolving face references. The growing box and repeat edge pick tests cover a supported sketch and deselection. Legacy references without hints and hole placement by point retain their previous limitations. |
| [CAD-419](https://kozucharkadiusz.atlassian.net/browse/CAD-419) | Reviewed evaluated parameter values, sketch and source geometry in the fit key, legacy lookup and per-variant results. Native tests count evaluator calls after an unrelated edit and after reopening an inactive variant. The lab also switches between the saved 2 mm and 4 mm lips on return from M4. |
| [CAD-420](https://kozucharkadiusz.atlassian.net/browse/CAD-420) | Reviewed the early thickness guard before expensive surface construction. The gateway exercises a pathological thickness and continuing to use the project. |
| [CAD-421](https://kozucharkadiusz.atlassian.net/browse/CAD-421) | Chromium exercises a second mouse button during navigation and release outside the timeline. Reviewed drag cleanup and pointer ownership. |
| [CAD-422](https://kozucharkadiusz.atlassian.net/browse/CAD-422) | The export check reports failed or rolled-back steps on modelled bodies. Reviewed the warning path and the regression for a later step missing from the body. |
| [CAD-423](https://kozucharkadiusz.atlassian.net/browse/CAD-423) | The installer retains its release tool beside the manifest. The lab actually runs the installed candidate tool for both rollback and return. The release regression also removes the original bundle. |
| [CAD-424](https://kozucharkadiusz.atlassian.net/browse/CAD-424) | Uploads without catalogue entries are quarantined. The lost-catalogue regression checks that originals survive. An operator must still reconcile orphaned files. |
| [CAD-425](https://kozucharkadiusz.atlassian.net/browse/CAD-425) | Reviewed the OCCT exception boundary around dispatch including CFD, preview restoration and notification of other tabs when a worker dies. Worker and browser regressions exercise both paths. |
| [CAD-426](https://kozucharkadiusz.atlassian.net/browse/CAD-426) | Undo snapshots share immutable entries. The picking cache retains recently used meshes with limits on both tree count and triangle count. Native tests exercise copying and reuse. This does not establish a hardware GPU budget. |
| [CAD-427](https://kozucharkadiusz.atlassian.net/browse/CAD-427) | Reviewed cleanup of metadata for abandoned feature IDs and the high-water mark across variants. Gateway tests cover both undo and cancelled previews. Shared variant names and visibility remain tracked in CAD-441. |
| [CAD-428](https://kozucharkadiusz.atlassian.net/browse/CAD-428) | Reviewed recovery discovery before state changes, removal of refused empty projects and handling of bad names. Tests cover interrupted reopening, refused creation and duplicate clicks. |
| [CAD-429](https://kozucharkadiusz.atlassian.net/browse/CAD-429) | A project-wide Save stays queued through a variant switch. A running fit records the originating variant and cannot be committed to another active variant. Reviewed the Chromium switch-and-save and native task checks. |
| [CAD-430](https://kozucharkadiusz.atlassian.net/browse/CAD-430) | Reviewed dimension reference handling and forward and inverse transforms on move and undo. Gateway and worker tests exercise the kept dimension and selection semantics. |
| [CAD-431](https://kozucharkadiusz.atlassian.net/browse/CAD-431) | Reviewed revision and variant binding of export approval and dropping disconnected requests before work starts. Chromium downloads distinguish A and B including a part longer than the server filename limit. Direct HTTP clients still need a separate gateway fix for truncated names. Cancellation once a check has started remains CAD-445. |
| [CAD-432](https://kozucharkadiusz.atlassian.net/browse/CAD-432) | Parameter repair is incremental. Reviewed guards on pattern sizes, quantities and arc angles and the gateway regressions for invalid and extreme inputs. |
| [CAD-433](https://kozucharkadiusz.atlassian.net/browse/CAD-433) | Reviewed the sketch support reported by the worker, facing direction and default lip side. Chromium checks inward scan normals and the guide's choice of lip or fin. |
| [CAD-434](https://kozucharkadiusz.atlassian.net/browse/CAD-434) | Numbered sketch operations carry the displayed revision. Chromium covers rapid trim, double deletion of a constraint and undo during a tangent-circle operation. |
| [CAD-435](https://kozucharkadiusz.atlassian.net/browse/CAD-435) | Reviewed decimal commas, numeric input before blur, section offset entry and polygon size. Chromium covers move, section and sketch entry. |
| [CAD-436](https://kozucharkadiusz.atlassian.net/browse/CAD-436) | Reviewed delayed completion in a replaced panel, keyboard ownership and navigation during an import. Chromium exercises the slow OK, Delete, Escape and pending upload cases. |
| [CAD-437](https://kozucharkadiusz.atlassian.net/browse/CAD-437) | Reviewed context restoration, redraw on device pixel ratio changes and sketch contrast. Chromium exercises context loss and pixel ratio. Hardware GPU, Safari and touch remain outside this run. |
| [CAD-438](https://kozucharkadiusz.atlassian.net/browse/CAD-438) | Reviewed session identity separately from revision. Chromium exercises reconnect, the older server warning and holding a committed Save reply across an actual gateway restart. The old response must not restore undo history. |
| [CAD-439](https://kozucharkadiusz.atlassian.net/browse/CAD-439) | Reviewed pre-start state recording, retry and recovery after interruption, snapshot retention and the installed baseline guard. Release tests exercise an interrupted and repeated update. The new operator path also rechecks readiness inside the release lock and restores the exact backup before switching. |
| [CAD-446](https://kozucharkadiusz.atlassian.net/browse/CAD-446) | The real M4 engine must refuse a deliberately lost outline by its exact project ID. The lab alone retries the isolated part-count mismatch, then checks the healthy lip read-only on M4 and both modelling projects on return. Missing saves and equal part counts with damaged triangle data still block rollback. |
| [CAD-447](https://kozucharkadiusz.atlassian.net/browse/CAD-447) | The installer records the full restic ID returned by backup, verifies that exact ID and restores it with file verification before upgrading. Negative tests cover a mismatched receipt, the wrong baseline, queued work and a dirty project after the restore. |

## Operational limits

- Follow the [prepared update procedure](deployment.md#prepared-m5-and-m6-update). Arek must choose the maintenance window. Use the private installer command from CAD-307 after checking the matching receipt, saves, closed tabs and idle queue. The operator path requires interactive sudo and the configured restic repository. The isolated lab used a local disposable repository. The live off-host repository was not exercised.
- After an update inspect the application and image commits, solver heartbeat, project inventory, saved geometry and run history. The installed tool stays under `/srv/apps/aerocad-staging/releases/<application SHA>/aerocad_release.py`. Use its `status` after an interrupted command. A rollback must pass the compatibility check. M4 has no variant selector. Keep M5/M6 projects read-only while on M4. Do not automatically accept part-count mismatches.
- [Open M5 issues](audit-m4-m5.md#not-corrected) include scan deletion policy (CAD-440), shared visibility and part names (CAD-441), variant comparison coverage (CAD-442), surface gaps (CAD-443), STL tolerances (CAD-444), cancellation of running exports (CAD-445) and large-model GPU work (CAD-386). Prefer STEP for dimension-sensitive exchange. No new evidence for a hardware GPU, touch, Firefox, Safari or private scans.
- The lab used Linux Chromium with software graphics. The browser fallback for CAD-431 protects Web downloads. Direct HTTP clients should preserve the variant identity themselves pending the gateway follow-up. CAD-448 records an intermittent Python transport warning in the quick job and full build. Neither the Python gateway nor OpenFOAM settings were changed.
- This is release-candidate evidence. Independent review of the Codex delta and the project's usual merge checks are still outstanding. GitHub Actions, main and staging were excluded from this task.

# Audit of M4 and M5

This is the original M5 author report. See the [combined M5 and M6 review](m5-m6-rc1.md)
for the independent audit of those changes, additional regressions and the tested release.

Audit of 25 December 2026, ordered by Arek. It covers M4 as installed on staging (`4ed31f8`) and M5 as
handed over (`901ee56`, branch `codex/CAD-378-web-export`). The corrections are on `claude/m5-audit`.
The exact commit to install, its build and the decision are recorded in
[CAD-307](https://kozucharkadiusz.atlassian.net/browse/CAD-307), because a commit cannot name itself.

!!! note "Scope of the original report"
    Claude found the problems and wrote the corrections and their tests. Claude also wrote parts of
    M4 (CAD-343 to CAD-346). The original GMK results preceded the independent integration review.

## How it was done

Seven areas were read in the code: saving and recovery, the worker, modelling, parts on scans, variants, exports,
and the browser with its state and drawing; then the release tool and the evidence in the documentation.
A second reviewer tried to refute the findings, except those of the drawing area. Each confirmed problem got a
reproduction. The tests ran against the unmodified M5 first and had to fail, then against the corrections.

| Run on the lab | Commit | Result |
|---|---|---|
| Full build of the M5 that was handed over, update from M4 | `901ee56` | all 13 stages passed, job `20261225T090818-f2fe7291f3` |
| New gateway tests on unmodified M5 | test-only | 33 failed as expected, four of them for CAD-440 to CAD-442, job `20261225T162914-3c9051a759` |
| New engine and worker tests on unmodified M5 | test-only | worker tests failed as expected, job `20261225T162916-b7d5c98e9b` |
| New browser tests on unmodified M5 | test-only | 27 failed, job `20261225T162917-a335506730`; two of them, about outlines, for a wrong reason, see the next row |
| These two, corrected, on unmodified M5 | test-only | both failed because the part moved to another outline (CAD-416), job `20261225T165913-c2bfd82ea5` |

| Sharpness test, on unmodified M5 | test-only | failed as expected, job `20261225T172324-b777ef004b` |

So M5 passed every check it had, and still had problems that lose work. Tests of single workflows did not
cover long sessions, big fits, copies, two windows and edits of earlier steps.

What was not reached on unmodified M5 is said in the issue: the tests of CAD-419, CAD-426 and a part of CAD-425
only ran against the corrections.

## Corrected

### Saving and recovery

| Issue | Priority | Problem |
|---|---|---|
| [CAD-414](https://kozucharkadiusz.atlassian.net/browse/CAD-414) | Highest | A project with a duplicated body could never be saved again |
| [CAD-413](https://kozucharkadiusz.atlassian.net/browse/CAD-413) | Highest | After 200 undoable steps every cancelled preview stayed in the project |
| [CAD-415](https://kozucharkadiusz.atlassian.net/browse/CAD-415) | High | Surfaces fitted to big areas ended the worker, and unsaved work was lost |
| [CAD-424](https://kozucharkadiusz.atlassian.net/browse/CAD-424) | High | A missing or older catalogue made the next start delete the uploaded scans |
| [CAD-425](https://kozucharkadiusz.atlassian.net/browse/CAD-425) | Medium | One Open CASCADE error in a pick, sketch or preview ended the worker; other tabs were not told |
| [CAD-428](https://kozucharkadiusz.atlassian.net/browse/CAD-428) | Medium | Interrupted reopening could cost the unsaved copy; refused projects stayed as empty ones; a name that is not UTF-8 stopped every save |
| [CAD-429](https://kozucharkadiusz.atlassian.net/browse/CAD-429) | Medium | Switching the variant dropped a Save; a running fit landed in the wrong variant |
| [CAD-438](https://kozucharkadiusz.atlassian.net/browse/CAD-438) | Medium | An open tab did not notice another server version or a restarted session |

### Modelling

| Issue | Priority | Problem |
|---|---|---|
| [CAD-416](https://kozucharkadiusz.atlassian.net/browse/CAD-416) | High | Editing the sketch moved a lip, fin or trim to another outline (new in M5) |
| [CAD-417](https://kozucharkadiusz.atlassian.net/browse/CAD-417) | High | Editing an earlier fillet, chamfer, shell or press pull changed another edge than the one clicked |
| [CAD-418](https://kozucharkadiusz.atlassian.net/browse/CAD-418) | High | A sketch, mirror, split or plane on a face jumped to another face when an earlier dimension changed |
| [CAD-419](https://kozucharkadiusz.atlassian.net/browse/CAD-419) | High | Changing any parameter, or the first switch of a variant, fitted every scan surface again |
| [CAD-420](https://kozucharkadiusz.atlassian.net/browse/CAD-420) | High | A large thickness of a lip blocked the project for minutes, also from the live preview |
| [CAD-426](https://kozucharkadiusz.atlassian.net/browse/CAD-426) | Medium | Every preview copied the whole history; picking over five parts rebuilt the search tree of the scan |
| [CAD-427](https://kozucharkadiusz.atlassian.net/browse/CAD-427) | Medium | A new body got the name of an undone step |
| [CAD-430](https://kozucharkadiusz.atlassian.net/browse/CAD-430) | Medium | Kept dimensions did not follow a moved part and could measure other faces |
| [CAD-432](https://kozucharkadiusz.atlassian.net/browse/CAD-432) | Medium | Broken parameters could not be repaired one by one; huge patterns and angles blocked the project |
| [CAD-433](https://kozucharkadiusz.atlassian.net/browse/CAD-433) | Medium | *Make a lip* built into the car body (new in M5) |

### Export

| Issue | Priority | Problem |
|---|---|---|
| [CAD-422](https://kozucharkadiusz.atlassian.net/browse/CAD-422) | High | *Ready to export* although steps of the part had failed or were rolled back |
| [CAD-431](https://kozucharkadiusz.atlassian.net/browse/CAD-431) | Medium | Files of variants could not be told apart; abandoned checks blocked the project; a preview ended an approval |

### Browser

| Issue | Priority | Problem |
|---|---|---|
| [CAD-421](https://kozucharkadiusz.atlassian.net/browse/CAD-421) | High | A second mouse button, or a press that slips off the timeline, left the drag running |
| [CAD-434](https://kozucharkadiusz.atlassian.net/browse/CAD-434) | Medium | Quick clicks changed curves that were not clicked; undo during a 3-tangent circle blanked the page |
| [CAD-435](https://kozucharkadiusz.atlassian.net/browse/CAD-435) | Medium | Typed numbers were changed or ignored: "1,5" became 15 |
| [CAD-436](https://kozucharkadiusz.atlassian.net/browse/CAD-436) | Medium | A slow OK closed another panel; Delete in a dialog deleted the part; leaving during an import dropped files |
| [CAD-437](https://kozucharkadiusz.atlassian.net/browse/CAD-437) | Medium | Blank view after a lost graphics context; blurred after a change of zoom; sketch lines invisible on a scan in the dark theme |
| [CAD-411](https://kozucharkadiusz.atlassian.net/browse/CAD-411) | Medium | *Save* was cut off at a window width of 1440 px (found and corrected by Codex for M6, taken over) |

### Deployment

| Issue | Priority | Problem |
|---|---|---|
| [CAD-423](https://kozucharkadiusz.atlassian.net/browse/CAD-423) | High | After `ship --apply` the server had no tool for rollback, status or backup |
| [CAD-446](https://kozucharkadiusz.atlassian.net/browse/CAD-446) | High | One saved project with a failing step could stop the rollback or the update of the whole server |
| [CAD-439](https://kozucharkadiusz.atlassian.net/browse/CAD-439) | Medium | An interrupted update rolled back to the wrong version; failing steps and the rehearsed version were not checked |

Each issue has the reproduction, the correction and the names of its tests.

### Found in the corrections themselves

A last read of the changes of this audit, by a reviewer without its conclusions but on the same side, found three
defects. They are corrected: the refused rollback (CAD-446), a lip whose lost outline could not be replaced in
the browser when the sketch has several (CAD-416), and a repeated update that did not return to the version
before (CAD-439).

## Not corrected

| Issue | Priority | Problem | Until then |
|---|---|---|---|
| [CAD-440](https://kozucharkadiusz.atlassian.net/browse/CAD-440) | Medium | Deleting a scan breaks the parts built on it, also in variants that are not open, without a question | Undo at once and do not save. Whether to ask or refuse is a product decision |
| [CAD-441](https://kozucharkadiusz.atlassian.net/browse/CAD-441) | Medium | Names and visibility of parts are shared by all variants | Show the part with the eye; exported files carry the variant |
| [CAD-443](https://kozucharkadiusz.atlassian.net/browse/CAD-443) | Medium | A small outline over a hole of the scan gets an invented surface without a warning | Look at the scan below each outline, or use the deviation map |
| [CAD-386](https://kozucharkadiusz.atlassian.net/browse/CAD-386) | Medium | Orbiting big scans is slow where the browser draws without a GPU (improved, see below) | Use a browser with graphics acceleration |
| [CAD-442](https://kozucharkadiusz.atlassian.net/browse/CAD-442) | Low | The comparison of variants does not report another order, a rolled back timeline or a new name | Look at both timelines |
| [CAD-444](https://kozucharkadiusz.atlassian.net/browse/CAD-444) | Low | The facet error of STL grows with the part, calculated 0.36 to 0.44 mm for a lip of 2 m | Export STEP |
| [CAD-445](https://kozucharkadiusz.atlassian.net/browse/CAD-445) | Low | A running export check cannot be cancelled | Wait |

Smaller remainders: the face of a hole placed by a point still jumps when an earlier dimension moves it (CAD-418),
and a pasted "1,5" is read by the browser as it likes (CAD-435).

## What changes for users and saved projects

- A lip starts on the *outside* of the scan. Saved lips keep their side.
- Patterns have at most 1000 instances. A saved project with more opens, but that step is red.
- An outline that no longer contains its point turns the step red instead of moving to another outline.
- Failed and rolled back steps are warnings of an export that have to be accepted.
- Unknown upload folders are moved to `orphans/`. The operator empties it after a look.
- After a rollback M4 shows lips, fins and trims in their saved shape, but see
  [the limits](deployment.md#update-to-m5-step-by-step) for steps with chosen outlines.

## Orbiting without a GPU

CAD-386 asked what is the limit of the software renderer in the lab (SwiftShader) and what is the choice of the
application. Measured in one run, with each choice switched off in turn (median time per frame while orbiting):

| Scan | Choice | Median | 95 % within |
|---|---|---|---|
| 9 375 triangles | as before, and every single choice alone | 17 ms | 17 to 33 ms |
| 320 000 triangles | as before | 117 ms | 183 ms |
| 320 000 triangles | half the width and height | 100 ms | 167 ms |
| 320 000 triangles | without smooth edges | 17 ms | 83 ms |

- **Application:** smooth edges cost seven times the frame time there. The client now leaves them out when the
  processor draws (job `20261225T170638-82794eee9b`). Everything else is sound: one frame per change, three draw calls,
  no drawing at rest.
- **Renderer:** every frame still sends all triangles through the processor, and so does each move of the pointer over a
  resting model. Scans above that size stay slow without a GPU. A lighter mesh while moving stays open in CAD-386.
- With a GPU this does not matter: 3.6 million triangles took 4.8 ms on an Apple M2 Pro (measured before the audit).

## What was not tested

- Your own scans and projects. The tests use the models in the repository, and generated meshes.
- Real computers with a GPU, Safari and Firefox, touch screens, and several people at once over a real network.
- The installation on staging. The lab rehearses the update from M4, the restore and the rollback on test data.
- Wind tunnel results. Problems of M6 belong to its own issues.

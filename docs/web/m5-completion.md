# Completion of M5

**26 December 2026.** This work continues the [M5 and M6 integration review](m5-m6-rc1.md). It has two parts: a review
of the changes that Codex made after the M5 audit, and the issues that the audit had left open. Physics, solver
settings and the CFD configuration were not touched. Staging runs the candidate `fb476d1` (read from its `/api/ready`
on 26 December), and nothing was installed there for this work.

!!! note "Who checked what"
    Claude wrote the corrections below and their tests, so they still need an independent review. The review of the
    Codex changes is independent: Claude did not write them.

## Release receipt

| Item | Value |
|---|---|
| Branch | `claude/CAD-307-m5-finish`, made from `7c08824` of `codex/CAD-307-m5-m6-rc1` |
| Tested application | `0f965284e1e7f9885328f7d4657f5ab89aadf639` |
| Full build, with the update from `fb476d1` as on staging, and the way back | `20261226T161649-156a2b16e4`, all 13 stages passed |
| Tests in it | 618 C++, 47 worker cases, 148 Chromium (2 more run only against an installed server) and one with the real solver there, 233 gateway, OpenFOAM box and Ahmed body |
| Migration of M4 projects and runs, and the way back to M4 | `20261226T161651-bb36d44c78`, all 9 stages passed. M4 refused the project that is broken on purpose, and went back with `--accept-parts` |
| Image | `sha256:ab48c5e9d9fde4c6ed6619b540dc6b47e65098d6fcafd032038c717a9610628d` |
| Manifest | `bcb5c752d2fd0862d06f633189d33562acca3490a72b61a2ee6e3ec231e34b80` |
| Package | A dry `ship` verified job, commit, image and the update from `fb476d1` |
| Data | Catalogue 1 and project format 1 as before. New fields are optional |

## Review of `6a0a129` to `fb476d1`

| Area | What was read | Result |
|---|---|---|
| Projects and recovery | Session identity, late replies after a restart, recovery copies, queued saves | No defect found |
| Geometry and outlines | Explicit choice of outlines, editing a step, picking on a cylinder | No defect found |
| Export | Approval of a check, names of variants in the browser | The browser is right. The server still gave two variants the same file name, see CAD-431 below |
| Backup, update and rollback | Backup verified by its full ID, checks inside the release lock, refusal of a wrong previous version, return to M4 | No defect found. After a failed restore check its folder stays in `checks/`, as documented |
| Rehearsal in the lab | Mesh checksums across engines, exact project that M4 must refuse, A/B/A after the return | The checks prove what they claim |
| Simulations | Only the ties to projects, variants and files | No defect found. The physics was not reviewed |

This review was done by reading, and by the tests of the full build. It is not a proof that no defect exists.

## Corrected

CAD-431 and CAD-440 to CAD-445 were first reproduced on the unmodified candidate: 14 new gateway tests failed there
and the 216 others passed (jobs `20261226T082023-7841ba23fe` and `20261226T113425-1503f00db1`). The warning of CAD-448
stood in the log of that run and is gone now.

| Issue | Before | Now |
|---|---|---|
| [CAD-440](https://kozucharkadiusz.atlassian.net/browse/CAD-440) | Deleting a scan silently broke the parts built on it, also in variants that are not open | A question lists the steps and parts of every variant. *Cancel* is the default. One undo brings all back |
| [CAD-441](https://kozucharkadiusz.atlassian.net/browse/CAD-441) | Variants shared visibility, names and colours | Each variant keeps its own, also after saving. Imported scans keep one name |
| [CAD-442](https://kozucharkadiusz.atlassian.net/browse/CAD-442) | The comparison was silent about order, rolled back steps and new names | It reports all three |
| [CAD-443](https://kozucharkadiusz.atlassian.net/browse/CAD-443) | A small outline over a hole got an invented surface without a warning, and a small gap under one of several outlines could warn about the wrong one | Missing skin is measured for each outline, and the warning names the place |
| [CAD-444](https://kozucharkadiusz.atlassian.net/browse/CAD-444) | The facet error of STL grew with the part | At most 0.1 mm is asked for. The check shows the measured error |
| [CAD-445](https://kozucharkadiusz.atlassian.net/browse/CAD-445) | A running export check blocked the project and could not be cancelled | It runs beside other work, shows progress and can be cancelled. Closing the panel cancels it |
| [CAD-431](https://kozucharkadiusz.atlassian.net/browse/CAD-431) | Direct downloads of two variants, or of two parts with one name, could get the same file name | The server gives different names, also when they are long or hold characters that files cannot have |
| [CAD-448](https://kozucharkadiusz.atlassian.net/browse/CAD-448) | Warnings about pipes that were still open when the gateway stopped | The gateway closes the pipes of each worker and waits for it |

The [independent acceptance on staging](https://kozucharkadiusz.atlassian.net/wiki/spaces/AE/pages/67305540) reproduced
CAD-441 and CAD-442 and found three more problems of the application. They are corrected too. These three were
reproduced by that acceptance, not once more in the lab before the correction:

| Issue | Before | Now |
|---|---|---|
| [CAD-453](https://kozucharkadiusz.atlassian.net/browse/CAD-453) | A failed import named the file twice | It is named once |
| [CAD-454](https://kozucharkadiusz.atlassian.net/browse/CAD-454) | Chrome held a checked file back, because staging has no HTTPS, and nothing explained it | The export panel says so and tells what to do. **The block itself stays until staging has HTTPS** |
| [CAD-456](https://kozucharkadiusz.atlassian.net/browse/CAD-456) | A kept dimension stayed in the view when its part was hidden, and looked like one of another part | It is hidden with its part. The panel still lists it, as *part hidden* |

One gap against the desktop application was found and filled: a variant that is not shown can now be deleted.

### Facets of a big part

Measured in the lab on a lip of 1.8 m × 0.12 m (job `20261226T120647-88f22efa7a`):

| Asked for | Measured error | Triangles | STL | Meshing |
|---|---|---|---|---|
| 0.4 mm, close to the old setting | 0.382 mm | 2,412 | 0.12 MB | 9 ms |
| 0.2 mm | 0.197 mm | 5,736 | 0.29 MB | 17 ms |
| **0.1 mm, used now** | **0.100 mm** | **11,632** | **0.58 MB** | **42 ms** |
| 0.05 mm | 0.050 mm | 20,800 | 1.04 MB | 77 ms |

### Found in these corrections

- The first version of the question for CAD-440 also listed sketches drawn over the scan. They do without it, so the
  question was wrong. A browser test that existed before found this. Only lips and fins made from such a
  sketch count now, and a test compares the question with the steps that fail afterwards.
- The first version of CAD-448 waited for the end of every engine process when the gateway stopped. A gateway test
  gives up a session while its process still runs, so the run hung and took the full build behind it down (job
  `20261226T130952-f56d4e7178`). A session that is lost now always ends its process. A test that hangs ends the run
  after five minutes and shows where it stood.
- One of the new test steps used old revision numbers. That was an error of the test (job
  `20261226T161242-f36f12c7cf`, 232 of 233 passed).
- The descriptions of commands for agents grew over their size limit. They were shortened, and the limit stayed.

## What users notice

- Saved fits keep their old report. The new warning about missing skin appears when the step is computed again.
- STL files of parts above about 0.5 m have more triangles than before.
- A project of the older M5 opens as before. Its variants share the names they had until one of them is changed.
- M4 and `fb476d1` ignore what a variant shows. If they **save** such a project, this is lost for the variants that are
  not open ([more](deployment.md#update-to-m5-step-by-step)).

## State of M5

The rows of M5 in the [parity matrix](parity.md) are done, and the work of M5 in the
[plan](https://github.com/FlappedEar/AeroCAD/blob/main/PLAN.md) is covered: make a lip or a fin on a curved scan, change it, compare
two variants, check the export and read the STL and STEP back.

What stays open:

- [CAD-386](https://kozucharkadiusz.atlassian.net/browse/CAD-386): big scans turn slowly in a browser without a GPU. This does not block M5.
- CAD-454: Chrome blocks downloads from a page without HTTPS. Whether staging gets a certificate is a decision of Arek.
- A hole placed by a point can still move to another face when an earlier dimension changes (rest of CAD-418).
- The new question about a scan was checked by browser tests, not looked at by a person.
- Not tested: private scans, a real GPU, Safari, Firefox, touch, and a printed part.
- Not done here: the installation on staging. It needs a person at the server and a quiet window.

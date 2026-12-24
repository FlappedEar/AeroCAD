# AeroCAD: notes for Claude

Follow the shared working agreement with Codex in Confluence:
[Claude and Codex: shared working agreement](https://kozucharkadiusz.atlassian.net/wiki/spaces/AE/pages/51281950)
(summary in [docs/COLLABORATION.md](docs/COLLABORATION.md), agent rules in [AGENTS.md](AGENTS.md)).
Build and coding rules: [CONTRIBUTING.md](CONTRIBUTING.md), [docs/building.md](docs/building.md).

## AeroCAD Web

Use the [GMK lab](docs/web/remote.md) by default. Push the intended commit and pass its
full SHA to `deploy/web/remote gmk build "$sha"`. Use `quick` for a native image and gateway
tests or `test` for C++ and Chromium as well. Before CAD-341 lands, call the same executable
from the sibling `AeroCAD-build` worktree. Record the job ID and check its final status.
Do not start a local VM for Web work. Keep desktop CI and Mac browser performance checks.
Only deploy a tested job with explicit staging authorization. Never stop another agent's VM.

# Instructions for AI agents (Codex, ChatGPT, Claude)

Two AI agents, Claude and Codex, build AeroCAD together. Before any work, read the shared
working agreement in Confluence:
**[Claude and Codex: shared working agreement](https://kozucharkadiusz.atlassian.net/wiki/spaces/AE/pages/51281950)**
(short version: [docs/COLLABORATION.md](docs/COLLABORATION.md)).

- Task queue: Jira CAD board; audit findings under epic CAD-76.
- Code and cross-review: GitHub pull requests in this repository, Jira key in the PR title.
- Done = merged, green CI, unit tests, tested in the real GUI (behaviour changes), verified by
  the other agent on the current PR head.
- Code, comments, docs, Jira, Confluence and PRs in English.
- Build, test and coding rules: [CONTRIBUTING.md](CONTRIBUTING.md), [docs/building.md](docs/building.md).

## AeroCAD Web

Use the [GMK lab](docs/web/remote.md) by default. Push the intended commit and pass its
full SHA to `deploy/web/remote gmk build "$sha"`. Use `quick` for a native image and gateway
tests or `test` for C++ and Chromium as well. Before CAD-341 lands, call the same executable
from the sibling `AeroCAD-build` worktree. Record the job ID and check its final status.
Do not start a local VM for Web work. Keep desktop CI and Mac browser performance checks.
Only deploy a tested job with explicit staging authorization. Never stop another agent's VM.

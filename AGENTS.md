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

## Shared workspace and data protection

- Use the existing AeroCAD checkout on the laptop. Never create extra local clones, Git worktrees or copies for agents or releases.
- Only one author may edit the checkout at a time. Agree on the handoff and check Git status before editing.
- Before every large task, check free space with `df -h` on the execution host. Allow for temporary files and expected output.
- Keep shared source data, scans, CAD models, project history and results on the private NAS. Preserve a consistent database snapshot with its journals and dependent assets.
- Run builds, imports, heavy tests and computations on GMK. Run the development version in a dedicated server environment isolated from production and active projects.
- Hand off code through Git. Never transfer entire applications manually over SCP. Review the outgoing commits and files, exclude secrets and private material, then publish completed work to a working branch on the correct remote. Verify the remote commit ID.
- Clean up your own artifacts after every session. Before finishing, verify that important work and data are readable off the laptop. Check file copies with SHA-256 and a restore test. Never finish with the only copy on the laptop.

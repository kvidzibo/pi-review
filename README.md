# pi-review

Independent reviews for [Pi](https://pi.dev). Review committed changes, reports and plans, and recheck fixes. No `pi-delegate` installation or separate API key required.

## Install

Requires Pi 1.10.0 or newer, Node.js 22.19+ and Git.

```sh
pi install npm:@kvidzibo/pi-review
```

From a checkout, run `npm ci --ignore-scripts` to install the Codemode runtime, then try `pi -e ./src/index.ts` or install with `pi install /absolute/path/to/pi-review`. Start a new session or use `/reload`. Don't load multiple copies.

## Quick start

Commit the change on a feature branch. Run `/review main` in that worktree, or ask Pi:

> Review this branch against main. The change should retain logged issues when a job is cancelled. Address blocking findings and re-review when required.

- `/review [base]` starts a review. In Pi's terminal it runs in the background, so you can keep typing. The optional base is a local Git revision, not a PR URL. No fetch occurs.
- `/review file PATH` checks a [report, plan, other text file or folder](docs/file-reviews.md) instead of code changes.
- `/review recap` opens all rounds from the most recent review task in this Pi session, including reviews of other worktrees. Consecutive manual reviews of the same changes count as one task. It still works after a reload or resume. Use ←/→ to switch rounds, ↑/↓ or Page Up/Down to scroll, and Esc to close.
- `/review history` lists attempts, saved Pi sessions and findings for this worktree, newest first.
- `/pi-review` (also `/review settings`) opens the menu. Choose **Review summary** to read the latest saved attempt in this worktree without starting a review. Scroll with the arrow keys or Page Up/Down and press Escape to return. Settings apply across projects via `review.json` in Pi's agent directory.
- `/review stop` cancels the current review in this Pi session, even during Git discovery. If several are running, it cancels the one started with `/review`. Cancelling the agent call or its Pi turn also stops that review.

The reviewer starts with the worktree path and pinned review range. No patch is sent up front. Pinned reads exclude staged, unstaged and untracked changes, except the files you name in `/review file`. A `clean` review means no blocking findings or coverage limits, not that tests passed. It can still include advisory findings. Run tests separately.

Choosing a reviewer? [Compare model scores and costs by thinking level](MODEL-COMPARISON.md) on FrontierCode-AA 2.0, a coding benchmark rather than a test of review accuracy.

Blocking findings mean changes are required. Advisory findings are optional. After fixing, request another review only when the result says so. See [Policy and settings](docs/policy.md).

Each selected provider receives the worktree path, requirements, commit IDs, requested diffs and source excerpts. Only review repositories you may share with it. See [Data and limits](docs/data.md).

## Topics

| Topic | Covers |
| --- | --- |
| [Review a report or plan](docs/file-reviews.md) | What is checked, folders, size limits |
| [Agent interface and results](docs/agent-interface.md) | Session CLI, direct tools, options, result fields, warnings, Codemode |
| [Policy and settings](docs/policy.md) | Blocking and advisory findings, re-review rules, `review.json` |
| [Reviewer process and models](docs/reviewers.md) | Pi Context presets, provider extensions, adaptive switching, fallback |
| [Review status and recap](docs/status.md) | Costs, bottom bar, Reviews panel, Kitty icons, after-task recap |
| [Inspect and share reviews](docs/sessions.md) | Reviewer transcripts, posting to a GitHub PR |
| [Data and limits](docs/data.md) | Reviewer tools, coverage checks, omitted diffs, history and locks |
| [Development and releases](docs/development.md) | Tests, evals, font, publishing |
| [Model comparison](MODEL-COMPARISON.md) | Benchmark scores and costs by thinking level |
| [Changelog](CHANGELOG.md) | Changes by release |

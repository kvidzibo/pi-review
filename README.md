# pi-review

Independent code reviews for [Pi](https://pi.dev). Review committed changes, record what happened to each finding, then recheck the fixes. No `pi-delegate` installation or separate API key required.

## Install

Requires Pi 1.10.0 or newer, Node.js 22.19+ and Git. After publication:

```sh
pi install npm:@kvidzibo/pi-review
```

From a checkout, try `pi -e ./src/index.ts` or install with `pi install /absolute/path/to/pi-review`. Start a new session or use `/reload`. Don't load multiple copies.

## Quick start

Commit the change on a feature branch. Run `/review main` in that worktree, or ask Pi:

> Review this branch against main. The change should retain logged issues when a job is cancelled. Record my completed validation separately. Address confirmed findings, record their dispositions and re-review when required.

- `/review [base]` starts a foreground review. The optional base is a local Git revision, not a PR URL. No fetch occurs.
- `/review history` lists attempts and dispositions for this worktree, newest first.
- `/pi-review` (also `/review settings`) opens the settings menu for the user-level `review.json` in Pi's agent directory.
- `/review stop` cancels the current review in this Pi session. A tool call also respects Pi cancellation.

The reviewer sees the **committed diff only**. Staged, unstaged and untracked files are not included. A manual review without recorded parent validation can find issues but cannot be marked clean.

## Tools

`review` accepts optional `cwd`, `base`, `requirements`, `focus`, `validation`. For example:

```json
{
  "base": "origin/main",
  "requirements": "Cancelling a job retains confirmed findings.",
  "focus": ["interrupted writes"],
  "validation": [{"check":"npm test","result":"passed","details":"42 tests"}]
}
```

`cwd` may be absolute or relative to Pi. Use one worktree per task. If the target is omitted, pi-review reuses the last target on the same branch, then looks for a single remote's symbolic HEAD or a unique main/master branch. Specify the target if detection fails. The full patch runs from the merge base to HEAD. Empty patches are rejected.

The result includes the pinned `base` and `head` SHAs, `round`, `scope`, `model`, `status`, `outcome`, `rereview`, `summary`, `limits`, `findings` and a local `report` path. Each finding has a stable attempt-based ID, severity, title, evidence and optional file/line. Inspect the evidence before acting. A review is not permission to merge or publish.

In Pi’s terminal, the `review` tool shows elapsed time while running, then the final duration and up to four findings with severity labels and file locations. Expand tool output (default **Ctrl+O**) to see all findings, evidence, the summary and report path. Coverage limits stay visible when collapsed. The `/review` command still shows the full result as a notification.

`review_resolve` takes optional `cwd` and a `resolutions` array. Supply exactly one fix SHA (7+ hex digits) or dismissal reason per finding. The fix must follow the reviewed commit and be reachable from HEAD. A disposition is a claim, not verification.

```json
{
  "resolutions": [
    {"id":"R1-F1","fix":"a83c291"},
    {"id":"R1-F2","dismiss":"The caller checks this before dispatch."}
  ]
}
```

Call `review` again with new validation after committing fixes. Requirements and focus are retained on the same branch; validation (`passed`, `failed`, `inconclusive`) is reused only for the same HEAD and is never sent to the reviewer. The reviewer independently reassesses previous findings and dispositions, not earlier verdicts.

## Policy

- Any finding means `changes_required` on a completed review. One critical or high, or more than two mediums, requires re-review. Lows never trigger it. Address all findings even if `rereview` is false.
- Failed, cancelled and partial reviews require another pass after the blocker is addressed. A second partial review on the same HEAD stops automatic retries for coverage gaps; resolve it manually. No findings plus missing, failed or inconclusive parent validation means `incomplete`, not `clean`. Missing validation alone does not force another review.
- The first nine complete rounds cover the full diff. Later rounds review fixes since the last fully assessed head, falling back to the full range on an unchanged head. Partial or failed attempts don't move the baseline. A branch switch, moved target, changed merge base or rewritten head lineage starts a fresh cycle.

Defaults use Pi's current model and thinking level (clamped to supported levels) in a new conversation, **not** the parent transcript. Use `/pi-review` to pin a reviewer without changing your session. Type to filter settings, then press Enter to edit. Search models by provider or ID. The picker excludes provider names containing `/` because the first slash separates the provider from the model ID. Choose `session` to remove a model or thinking override. Each confirmed change saves immediately across projects; Escape goes back without undoing earlier changes. **Restore defaults** asks for confirmation. Saves briefly take a `review.json.lock` directory beside the file. If a crash leaves it behind, verify no other session is saving before removing the empty directory.

**Edit raw JSON** opens the original editor, also used for RPC clients or to repair an invalid file. All fields are optional:

```json
{
  "model": "provider/model-id",
  "thinking": "high",
  "fullRounds": 9,
  "mediumLimit": 2
}
```

Use a real provider/model available in Pi. Thinking levels: `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max` (provider support varies). `fullRounds` accepts 1–100, `mediumLimit` 0–100. No model fallback. Nested usage is recorded in Pi.

## Data and limits

The selected provider receives the patch, requirements, focus, previous findings and requested committed source excerpts. Only review repositories you trust and are authorized to share with that provider. The reviewer can read and search text at the two pinned commits, log an issue and finish. It has no shell, write tools, parent tools, extensions or delegation. **Static review only:** the parent owns testing and integration. The extension itself runs local Git commands and is not a sandbox.

Patches over 384 KiB are refused rather than silently truncated. Binary, submodule and potentially misdecoded changes require manual inspection. They prevent a clean result but do not force paid retries or stop completed text reviews from advancing. These limits carry forward during fix-only rounds. The reviewer can correct up to five rejected tool calls per pass. A model context overflow, missing completion call or 60-turn limit fails the pass. Reads and searches have size limits. Results are model judgments, not proof of full coverage.

`$(git rev-parse --absolute-git-dir)/pi-review/` contains private `history.json` and the current cycle's generated `comment.md`. Confirmed findings are checkpointed before the next request. Inspect the final report for sensitive content before sharing. Nothing is posted automatically. The `.lock` directory excludes concurrent writers, including across Pi sessions. After a crash, verify no review is running before manually removing a stale lock. History is authoritative; a report after a crash or write failure may be stale.

## Development and releases

Run `npm ci --ignore-scripts`, `npm test` and `npm pack --dry-run`. Tests use temporary repositories, an isolated Pi loader and a scripted provider; no live model requests. The tarball contains the extension, manifest, license and docs, with Pi libraries supplied by the host.

First publication requires an authorized npm publisher for `@kvidzibo/pi-review`. For subsequent releases configure npm trusted publishing for `kvidzibo/pi-review` and `publish.yml`. After merging the version bump and changelog, dispatch **Publish** on `main` with the exact version. It verifies the version, runs tests via `prepublishOnly` and publishes with provenance. PRs and pushes alone never publish.

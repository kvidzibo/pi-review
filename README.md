# pi-review

Independent code reviews for [Pi](https://pi.dev). Review committed changes and recheck fixes. No `pi-delegate` installation or separate API key required.

## Install

Requires Pi 1.10.0 or newer, Node.js 22.19+ and Git. After publication:

```sh
pi install npm:@kvidzibo/pi-review
```

From a checkout, try `pi -e ./src/index.ts` or install with `pi install /absolute/path/to/pi-review`. Start a new session or use `/reload`. Don't load multiple copies.

## Quick start

Commit the change on a feature branch. Run `/review main` in that worktree, or ask Pi:

> Review this branch against main. The change should retain logged issues when a job is cancelled. Address confirmed findings and re-review when required.

- `/review [base]` starts a foreground review. The optional base is a local Git revision, not a PR URL. No fetch occurs.
- `/review history` lists attempts, saved Pi sessions and findings for this worktree, newest first.
- `/pi-review` (also `/review settings`) opens the menu. Choose **Review summary** to read the latest saved attempt in this worktree without starting a review. Scroll with the arrow keys or Page Up/Down and press Escape to return. Settings apply across projects via `review.json` in Pi's agent directory.
- `/review stop` cancels the current review in this Pi session. A tool call also respects Pi cancellation.

By default, the reviewer starts with the worktree path and pinned review range, then uses read-only tools to discover and inspect changes. No patch is sent up front. The built-in tools exclude staged, unstaged and untracked changes. A `clean` review means no findings or coverage limits, not that tests passed. Run tests separately.

## Review tool

Pi calls `review` directly so its card stays visible even in codemode’s `only` mode. Codemode scripts can’t call `tools.review()`.

`review` accepts optional `cwd`, `base`, `requirements`, `focus` and `tools`. For example:

```json
{
  "base": "origin/main",
  "requirements": "Cancelling a job retains confirmed findings.",
  "focus": ["interrupted writes"]
}
```

`cwd` may be absolute or relative to Pi. Use one worktree per task. If the target is omitted, pi-review reuses the last target on the same branch, then looks for a single remote's symbolic HEAD or a unique main/master branch. Specify the target if detection fails. A full review compares the merge base to HEAD (like `git diff main...HEAD` for target `main`). Empty ranges are rejected.

The result includes the pinned `base` and `head` SHAs, `round`, `scope`, `model`, `status`, `outcome`, `rereview`, `summary`, `limits`, `findings` and a local `report` path. Each finding has a stable attempt-based ID, severity, title, evidence and optional file/line. Inspect the evidence before acting. A review is not permission to merge or publish.

Pi’s terminal uses borderless cards for live reviews, results, saved summaries and `/review history`. Automatic and saved review summaries use cobalt blue adapted to your theme’s light or dark appearance. Other cards use your theme’s backgrounds: neutral for running reviews or findings, success for clean reviews, error for failed or cancelled reviews, and the custom message color for history.

The `review` card shows the reviewer model and effective thinking level. While running, it shows elapsed time, reviewer tool calls and findings. The call count starts at zero for each review and includes reads, searches, issue logging, retries and the final submission. When finished, it shows the final duration and up to four findings with severity labels and file locations. Expand tool output (default **Ctrl+O**) to see all findings, evidence, the summary and report path. Coverage limits stay visible when collapsed. The `/review` command still shows the full result as a notification.

Call `review` again after committing fixes. Requirements and focus are retained on the same branch. The reviewer independently reassesses previous findings, not earlier verdicts.

### Bash only

Turn on **Bash only** in `/pi-review` (`"bashOnly": true` in `review.json`, off by default) to give the reviewer exactly one tool: `bash`. This applies to all projects. **Bash is not sandboxed.** The reviewer is asked to use read-only commands but can modify files, access secrets or use the network. Commands and output can be saved in session history and sent to the reviewer provider.

Ask Pi to call `review` with Bash enabled. Manual `/review` cannot run in this mode because Pi only exposes nested tool calls to tools, not slash commands. Commands start at the live worktree root with Pi’s Bash hooks, a 15-second timeout and the last 16,000 characters of output. Custom inspections are ignored.

The host sends one pinned diff page per turn. If Git cannot deliver a page or the reviewer approaches its context or turn limit with pages outstanding, the host requests a partial report and records the gap. Findings are saved when the reviewer submits a valid JSON report, not during inspection. The 60-turn limit still applies.

### Custom inspections

When committed files alone don't answer a question, the parent can supply up to eight fixed Bash commands for **one** `review` call. For example:

```json
{
  "requirements": "Check compatibility with the installed Pi SDK.",
  "tools": [
    {
      "name": "inspect_sdk",
      "description": "Show the installed SDK declaration for executeTool.",
      "command": "grep -A 4 'executeTool(name:' node_modules/@earendil-works/pi-coding-agent/dist/core/extensions/types.d.ts"
    }
  ]
}
```

The reviewer sees the name and description and decides when to call `inspect_sdk()` with no arguments. It cannot change the command. Names must be unique, start with an ASCII letter, use only letters, digits and underscores (64 characters total), and not shadow a built-in tool. Descriptions are limited to 512 characters and commands to 4,096. Supply tools again for a re-review; `/review` never inherits them.

Pi runs each requested command through its `bash` tool from the reviewed worktree root, with normal hooks, cancellation and a 15-second timeout. If Bash is unavailable or blocked, the reviewer receives an error. The reviewer receives up to the last 16,000 characters of Pi's text result. Live output is supplemental evidence, not pinned to either commit, and never counts toward diff coverage.

**Only supply trusted, read-only commands.** Bash can modify files and access credentials or the network; pi-review does not sandbox commands or enforce read-only behavior. Avoid secrets: commands can appear in the parent session and output goes to the reviewer provider and, when enabled, its saved transcript.

### Review status

Once a review starts in Pi’s terminal, its status appears alongside other extensions on the bottom line of Pi’s footer. Both the tool and `/review` show the current round, elapsed time and finding count here. When the review finishes, the row shows the latest result, number of attempts (including retries) and total recorded review time for that worktree’s current review cycle. A running review takes priority over a finished one. The row resets on session change or reload.

In fullscreen mode with Pi’s built-in footer, click the review status to see the reviewed worktree, live progress, findings, file locations and evidence. The view follows that attempt through completion. Use ↑/↓ or Page Up/Down to scroll and Esc to close it. Custom footers control how they display extension statuses and handle clicks. Without mouse support, use `/pi-review` → **Review summary** in the reviewed worktree for the latest saved attempt.

The footer uses the Nerd Fonts code-review bubble (U+F4AF). Set `"statusIcon": false` in `review.json` to use `[review]` starting with the next review.

#### Larger icon in Kitty

The optional **Pi Review Icons** font draws the same bubble across the icon cell and the space after it, without moving the status text. On Linux, run these commands from the package or checkout directory:

```sh
mkdir -p ~/.local/share/fonts ~/.config/kitty
cp fonts/PiReviewIcons.ttf ~/.local/share/fonts/
fc-cache -f ~/.local/share/fonts
cp fonts/pi-review.conf ~/.config/kitty/
```

Add `globinclude pi-review.conf` to `kitty.conf` if not already present, then restart Kitty. The mapping applies to U+F4AF in all Kitty windows. Remove `~/.config/kitty/pi-review.conf` before uninstalling the font to restore normal rendering.

### After Pi finishes

When Pi uses the review tool, a terminal notification shows one card per worktree once Pi finishes retries and queued follow-ups. The headline is the **latest review's verdict**, not approval of every range in the task. For multiple attempts, the card shows their count, total review time and the latest finding count. Earlier reviewer gaps remain unconfirmed unless a later review covers the same pinned base and head without reviewer gaps in the same cycle. Static exclusions such as binary files don't prevent a complete text review. Limits repeated on the latest range and inherited static exclusions appear as current limits, not new warnings.

The notification adds nothing to model context and doesn't run another review. Manual `/review` commands don't trigger a second notification.

Choose **After task** in `/pi-review` or set `taskSummary` in `review.json`:

- `compact` (default): latest summary, up to three finding titles, review history and up to three distinct earlier unconfirmed limits. Across cycles, the history shows pinned ranges and groups identical retries. After a clean full review, it highlights findings not reported again within that cycle. This isn't proof of a fix.
- `detailed`: the latest verdict and next step, followed by a section for each attempt, newest first. Each section shows the finding count, commit range, scope, reviewer model, duration, full summary, coverage limits and all findings with evidence. After a clean full review, the latest section lists the IDs of earlier findings not reported again in that cycle. The recap omits report links because a later review cycle can overwrite the file.
- `issues`: compact summary for worktrees with unconfirmed gaps or any cycle ending with findings, coverage limits, failure or cancellation.
- `off`: no automatic summary. Inline cards and the saved **Review summary** remain available.

## Inspect a review session

Each attempt that reaches the reviewer gets a separate native Pi session named `Review · <commit> · Round <n> · <scope>`. From the directory where you ran the review (the tool's `cwd` if specified), use `/resume` or copy the `pi --session <id>` command from `/review history`, the command result or the expanded review card. If you use a custom session directory, use the same directory when reopening. The tool result and worktree history include the saved `sessionId`; the generated report does not.

Pi saves the review prompt, model replies and usage, tool calls, requested diffs and other results, and validation errors as the review runs. Failed and cancelled attempts keep their partial transcript. These files can contain sensitive source code; they use Pi's normal session storage and permissions. With `--no-session`, no reviewer transcript is saved; worktree history and reports are still written.

Pi chooses the most recently written session for `--continue`. After a review, pi-review records a link in the working session without adding to its model context. This normally keeps the working conversation most recent. Pi can still select the transcript if file timestamps tie, there is no saved conversation yet, the review runs in a different directory, or Pi exits mid-review. Use `/resume` to choose the exact session.

Opening a transcript doesn't restart the review loop. Any follow-up uses normal Pi tools, not the restricted reviewer tools. Run a new review to recheck changes.

## Policy

- Any finding means `changes_required` on a completed review. One critical or high, or more than two mediums, requires re-review. Lows never trigger it. Address all findings even if `rereview` is false.
- Failed, cancelled and transiently interrupted reviews request another pass. A completed review with coverage limits but no findings is `incomplete`.
- For gaps or skipped diffs, the reviewer must say whether the same tools and files could cover them on retry. Missing source or inaccessible dependencies need intervention: the tool returns `blocked: true` and doesn't request a retry for that gap. A second consecutive partial review on the same HEAD also sets `blocked`. Serious findings can still require re-review after fixes and unblocking. These flags guide the agent; they don't disable manual reviews.
- The first nine complete rounds cover the full diff. Later rounds review fixes since the last fully assessed head, falling back to the full range on an unchanged head. Partial or failed attempts don't move the baseline. A branch switch, moved target, changed merge base or rewritten head lineage starts a fresh cycle.

Defaults use Pi's current model and thinking level (clamped to supported levels) in a new conversation, **not** the parent transcript. Use `/pi-review` to pin a reviewer without changing your session. Type to filter settings, then press Enter to edit. Search models by provider or ID. The picker excludes provider names containing `/` because the first slash separates the provider from the model ID. Choose `session` to remove a model or thinking override. Each confirmed change saves immediately across projects; Escape goes back without undoing earlier changes. **Restore defaults** asks for confirmation. Saves briefly take a `review.json.lock` directory beside the file. If a crash leaves it behind, verify no other session is saving before removing the empty directory.

**Edit raw JSON** opens the original editor, also used for RPC clients or to repair an invalid file. All fields are optional:

```json
{
  "model": "provider/model-id",
  "thinking": "high",
  "fullRounds": 9,
  "mediumLimit": 2,
  "taskSummary": "compact"
}
```

Use a real provider/model available in Pi. Thinking levels: `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max` (provider support varies). `fullRounds` accepts 1–100, `mediumLimit` 0–100. No model fallback. Nested usage is recorded in Pi.

## Data and limits

The selected provider receives the absolute worktree path, target, pinned commit IDs, review scope, requirements, focus, prior findings and known exclusions. It also receives requested Git results and committed source excerpts. Only review repositories you trust and are authorized to share with that provider.

With **Bash only** off, the following inspection and reporting rules apply. At either pinned commit (default head), the reviewer can read files (`read_file`), search text with `grep` (POSIX extended regex by default, or `literal: true` for a substring), find files recursively by glob (`find`) and list a directory (`ls`). `grep`, `find` and `ls` accept a repository-relative path. Both `grep` modes support `ignoreCase: true`. `find` matches basenames unless the glob contains `/`, in which case it matches paths relative to the selected directory. Use simple globs like `*.ts` or `src/**/*.ts` (at most four stars, no braces or extglobs, explicit leading dots).

The reviewer uses a read-only `git` tool. The host fixes the range to the current review’s base and head, including in fix-only rounds. Paths are literal and repository-relative. No raw commands, flags or revisions are accepted.

- `changes`: list changed paths and their status, optionally filtered by path.
- `diff`: show the patch for the whole range or a path with 0–200 lines of context (default 3).
- `log`: list commit hashes and subjects in `base..head`, optionally filtered by path.
- `blame`: show up to 200 lines of a head file from a starting line (default 1). Blank hashes mark history boundaries. Author names and timestamps are omitted.

The reviewer records findings with `log_an_issue` and ends with `finish_review`. It cannot write shell commands or directly access parent tools, extensions or delegation. Only explicit [custom inspections](#custom-inspections) can invoke Bash. **Static review only:** the parent owns testing and integration. The extension itself runs local Git commands and is not a sandbox.

Git reports files marked `-diff` as binary, even for text. For generated text explicitly marked `linguist-generated=true -diff`, pi-review keeps the file notices without counting them as coverage limits. It checks the attributes and contents at each commit where the file exists. If it cannot verify the text (for example, Git lacks `check-attr --source` or a blob exceeds 4 MiB), the limit remains.

`changes` and `diff` return numbered pages. Each `diff` page shows how many changed paths still need a complete diff and lists up to five. The reviewer must request every changed path’s complete diff, either together or separately. If that is impossible, `finish_review` requires a separate `skippedDiffReason`. The host records the count, sample paths and reason as a coverage limit. Other limits cannot excuse missing diffs. A path-specific review of a rename must cover both paths. The host checks delivery, not comprehension. There is no fixed patch-size cutoff, but Git metadata, tool outputs and model context are still bounded.

Binary, submodule and potentially misdecoded changes require manual inspection. They prevent a clean result but do not force paid retries or stop completed text reviews from advancing. These limits carry forward during fix-only rounds. The reviewer can correct up to five rejected tool calls per pass. A model context overflow, missing completion call or 60-turn limit fails the pass. Reads and searches have size limits. Results are model judgments, not proof of full coverage.

`$(git rev-parse --absolute-git-dir)/pi-review/` contains private `history.json` and the current cycle's generated `comment.md`. Confirmed findings are checkpointed before the next request. Inspect the final report for sensitive content before sharing. Nothing is posted automatically. The `.lock` directory excludes concurrent writers, including across Pi sessions. After a crash, verify no review is running before manually removing a stale lock. History is authoritative; a report after a crash or write failure may be stale.

## Share a review on GitHub

The menu shows the latest attempt. The Markdown report includes **all attempts in the current cycle**, newest first. From the reviewed worktree, inspect it for sensitive details and verify the latest reviewed commit matches the PR head. Replace `123` with your PR number:

```sh
report="$(git rev-parse --absolute-git-dir)/pi-review/comment.md"
gh pr view 123 --json url,headRefOid
less "$report"
```

To post it as a single review without approving or requesting changes, run:

```sh
gh pr review 123 --comment --body-file "$report"
```

For a regular conversation comment instead, use `gh pr comment 123 --body-file "$report"`. Both commands use your signed-in GitHub CLI account.

## Development and releases

Run `npm ci --ignore-scripts`, `npm test` and `npm pack --dry-run`. Tests use temporary repositories, an isolated Pi loader and a scripted provider; no live model requests. The tarball contains the extension, optional icon font, manifest, licenses and docs, with Pi libraries supplied by the host.

The font uses [Octicons](https://github.com/primer/octicons)' `code-review-16.svg` from `@primer/octicons` 19.44.0 ([MIT](fonts/LICENSE-Octicons.txt)). Rebuild it with `uv run --with fonttools==4.69.1 fonts/build.py`. No Python dependency is needed at runtime.

First publication requires an authorized npm publisher for `@kvidzibo/pi-review`. For subsequent releases configure npm trusted publishing for `kvidzibo/pi-review` and `publish.yml`. After merging the version bump and changelog, dispatch **Publish** on `main` with the exact version. It verifies the version, runs tests via `prepublishOnly` and publishes with provenance. PRs and pushes alone never publish.

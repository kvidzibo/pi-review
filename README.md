# pi-review

Independent reviews for [Pi](https://pi.dev). Review committed changes, reports and plans, and recheck fixes. No `pi-delegate` installation or separate API key required.

## Install

Requires Pi 1.10.0 or newer, Node.js 22.19+ and Git. After publication:

```sh
pi install npm:@kvidzibo/pi-review
```

From a checkout, run `npm ci --ignore-scripts` to install the Codemode runtime, then try `pi -e ./src/index.ts` or install with `pi install /absolute/path/to/pi-review`. Start a new session or use `/reload`. Don't load multiple copies.

## Quick start

Commit the change on a feature branch. Run `/review main` in that worktree, or ask Pi:

> Review this branch against main. The change should retain logged issues when a job is cancelled. Address blocking findings and re-review when required.

- `/review [base]` starts a foreground review. The optional base is a local Git revision, not a PR URL. No fetch occurs.
- `/review file PATH` checks a [report, plan, other text file or folder](#review-a-report-or-plan) instead of code changes.
- `/review recap` opens all rounds from the most recent settled review task in this terminal session, including reviews of other worktrees. Use ←/→ to switch rounds, ↑/↓ or Page Up/Down to scroll, and Esc to close.
- `/review history` lists attempts, saved Pi sessions and findings for this worktree, newest first.
- `/pi-review` (also `/review settings`) opens the menu. Choose **Review summary** to read the latest saved attempt in this worktree without starting a review. Scroll with the arrow keys or Page Up/Down and press Escape to return. Settings apply across projects via `review.json` in Pi's agent directory.
- `/review stop` cancels the current review in this Pi session, even during Git discovery. Cancelling the agent call or its Pi turn also stops that review.

The reviewer starts with the worktree path and pinned review range. No patch is sent up front. Pinned reads exclude staged, unstaged and untracked changes. A `clean` review means no blocking findings or coverage limits, not that tests passed. It can still include advisory findings. Run tests separately.

Choosing a reviewer? [Compare model scores and costs by thinking level](MODEL-COMPARISON.md) on FrontierCode-AA 2.0, a coding benchmark rather than a test of review accuracy.

## Review a report or plan

Run `/review file audit/report.md`, or ask Pi to review the file. `PATH` can also be a folder, such as `audit/`. Agents use `--file PATH` (repeatable) or `"files": ["audit/report.md"]`. The reviewer checks:

- **Claims:** references, numbers, quotes and described behavior against the repository at HEAD.
- **Assumptions:** stated and unstated ones the conclusions depend on, and whether evidence supports them.
- **Reasoning:** whether conclusions follow, and whether contrary evidence or better options were ignored.

Errors that could change a conclusion or action are blocking. Wording and other minor points are advisory. If a conclusion depends on something the reviewer can't check, such as a benchmark or web source, the review is `incomplete` and `blocked`. Supply the evidence as another file and name it in `requirements`.

You don't need to commit the files. Ignored and untracked files work, as do files outside the worktree, which appear under `.pi-review/` in findings. Paths are relative to the review's `cwd`, which must be in a Git repository with at least one commit. A review covers up to 20 UTF-8 text files, 256 KiB in total. The reviewer must read them in full; large diffs aren't omitted.

A folder includes the text files in it and its subfolders:

- Git-ignored files inside are left out, so `node_modules` or `.env` aren't sent if ignored. If the folder itself is ignored, everything in it is included. `.gitignore` files also apply in folders outside a repository. A nested repository named directly follows its own rules.
- The summary lists files skipped because they are empty, symlinks or not UTF-8 text.
- A folder over the limits stops the review with an error. It is never reviewed in part.

Only these files are added to HEAD. Other uncommitted changes stay excluded. The snapshot adds unreferenced Git objects, which Git eventually removes, and leaves your index, files and refs unchanged. Every round covers the full files. Consecutive reviews of the same files or folder at the same HEAD share a cycle, separate from code reviews and other files. Adding or removing files in the folder doesn't restart it. `base` can't be combined with files.

## Agent interface

Choose **/pi-review → Agent interface**. The setting saves immediately for all projects. Use `/reload` or start a new session to apply it. The current session and Pi Context preview keep the loaded interface until then.

- **CLI** (default, `"agentInterface": "cli"` in `review.json`) gives the agent a session command and no review tool.
- **Direct tools** (`"agentInterface": "tools"`) registers the native `review` tool instead, with no CLI instructions or socket. It doesn't require Bash and isn't callable from Codemode scripts.

Both use the same review workflow, cancellation, results and re-review policy. The choice doesn't affect manual `/review` or the reviewer's tools.

### Direct tools

Call `review` with `{}` for defaults. Optional inputs are `cwd` (relative to Pi’s working directory), `base` or `files`, `requirements` (up to 16,000 characters) and `reviewer` (only when the user specifies both model and thinking). For example:

```json
{ "cwd": "/tmp/feature", "base": "main", "requirements": "Check cancellation." }
```

### Session CLI

Pi gets one instruction with a runnable command, not a `review` tool declaration. The agent runs it through Pi’s built-in Bash. The script path and private socket are supplied by the extension; the following examples use placeholders:

```sh
node '<extension>/src/cli.mjs' '<socket>'
node '<extension>/src/cli.mjs' '<socket>' --help
node '<extension>/src/cli.mjs' '<socket>' --file audit/report.md
node '<extension>/src/cli.mjs' '<socket>' --cwd /tmp/feature --base main --requirements 'Cancelling a job retains confirmed findings.'
```

Pi Context 0.50.0+ previews this instruction in Startup when built-in Bash is selected. The preview uses `<session-dir>/cli` until the first request opens the private socket.

`context:sources-v1` labels the `pi_review` section and the preview or live session rule as **CLI instructions**. Querying these labels does not open the socket or add model input. Review results remain Bash output.

The CLI requires a live Pi turn and local built-in Bash on Unix. It is not a standalone shell command. If unavailable, use `/review` in Pi. Don't reuse a command from another session or before a reload. The CLI returns JSON including next steps in `guidance`. Commit first. Once the commit succeeds, run the review alone with a long Bash timeout, never in parallel with a commit. If Bash times out, the review is cancelled. Failed and cancelled reviews exit nonzero; a completed review can still require changes. Check `/review history` before retrying a lost reply.

### Review options and results

Only pass `--model provider/model-id --thinking high` or `"reviewer": { "model": "provider/model-id", "thinking": "high" }` when the user specifies both. An unavailable model or unsupported level fails the review. Adaptive switching and fallback are disabled for that call. Saved settings, later calls and manual `/review` are unchanged.

`--cwd` defaults to the CLI's working directory. Relative paths resolve there. Use one worktree per task. If the target is omitted, pi-review reuses the last target on the same branch, then looks for a single remote's symbolic HEAD or a unique main/master branch. Specify the target if detection fails. A full review compares the merge base to HEAD (like `git diff main...HEAD` for target `main`). Empty ranges are rejected.

The verdict applies only to the commits pinned at the start. Moving HEAD, switching branches or updating the target during review does not change that verdict. Review the new range separately.

`warnings` in the result lists changes the review may have missed. They never affect the verdict or `rereview`:

- **HEAD moved during the review:** only the original commit was reviewed.
- **Uncommitted changes:** tracked files, staged or not, that differed from HEAD when the review started. Untracked files are ignored. Reviews of named files skip this check.

If the JSON exceeds 32 KiB, both interfaces return the verdict, counts and a `fullResult` path instead of risking truncated findings. Read the complete, line-formatted JSON there before acting. The file stays private to the session and is removed on shutdown or reload.

The result includes the pinned `base` and `head` SHAs, `round`, `scope`, `model`, `status`, `outcome`, `rereview`, `summary`, `limits`, `findings`, any `warnings` and a local `report` path. Each finding has a stable attempt-based ID, `disposition` (`blocking` or `advisory`), severity, title, evidence and optional file/line. Findings in older reports without a disposition count as blocking. After updating, use `/reload` in open Pi sessions to enable advisory findings. Inspect the evidence before acting. A review is not permission to merge or publish.

Pi’s terminal uses borderless cards for live reviews, results, saved summaries and `/review history`. Automatic and saved review summaries use cobalt blue adapted to your theme’s light or dark appearance. Other cards use your theme’s backgrounds: neutral for running reviews, required changes or incomplete reviews, success for clean reviews, error for failed or cancelled reviews, and the custom message color for history.

The `review` card shows the reviewer model and effective thinking level. While running, it shows elapsed time, reviewer tool calls and findings. The call count starts at zero for each review and includes reads, searches, issue logging, retries and the final submission. When finished, it shows the final duration and up to four findings with disposition, severity and file locations. Short previews show blocking findings first. Expand the result card (default **Ctrl+O**) to see all findings, evidence and the summary. The JSON includes the report path. Coverage limits stay visible when collapsed. The `/review` command still shows the full result as a notification.

Running and finished agent review cards show the size of the pinned diff beside the model, for example **Diff: 8 files +342 −86**. This counts files and lines added and removed, not review progress. A fix-only round counts just the fixes. Git counts a detected rename once and binary changes as files without text lines. The totals wrap together on narrow cards. If Git can't compute them, the card shows **Diff size unavailable** and the review continues.

Finished cards with blocking findings and the after-task and saved review summaries show whether another review is required. The bottom bar and **Reviews** panel show `↻` only when it is. When `rereview` is true, request another review after committing fixes or resolving blockers. When it is false, fix all blocking findings and verify locally without another review. If checks pass and nothing is blocked, proceed with authorized delivery. Never retry while blocked. Requirements are retained on the same branch. With a detached HEAD, only reviews of the same commit can supply a previous target or requirements. The reviewer independently reassesses previous findings, not earlier verdicts. Even with custom checks or a fix-only diff, the reviewer must log unresolved findings again; they do not carry over automatically.

### Bash and Codemode

The reviewer always has pinned inspection tools, Codemode and structured reporting. There is no separate Bash-only mode. Old boolean `bashOnly` settings are ignored.

pi-review doesn’t load in Pi Child or pi-delegate workers, so only the parent gets its instructions, tool and commands.

Only the CLI interface needs Bash in the parent session. The reviewer itself has no Bash tool. Inspect live dependencies and run tests separately.

Reviewer `codemode` runs JavaScript in a fresh QuickJS sandbox to batch and filter results from `read_file`, `grep`, `find` and `ls`. It does not inherit Pi’s other tools or script state. Each script has 30 seconds, 16 calls and 16,000 output characters. The reviewer must call `git`, `log_an_issue` and `finish_review` directly. Scripts cannot satisfy pinned diff coverage.

### Review status

Review cards and the **Reviews** panel show each run’s cost beside its duration. **Combined cost** in the bottom bar sums recorded review costs across this Pi session, including retries and fallback responses. Amounts are in USD, using Pi’s provider-reported cost when available or its model price estimate. Totals use unrounded amounts. Older runs, responses without pricing and usage not received before cancellation are excluded, not counted as free.

Once a review starts in Pi’s terminal, its status appears alongside other extensions on the bottom line of Pi’s footer. Both agent reviews and `/review` show elapsed time and the current round here. The finding count appears only when it’s greater than zero. When the review finishes, the row shows total recorded review time, number of attempts, combined cost and latest result. The finished count and time include all agent and manual reviews across tasks and worktrees in this Pi session. Pi Review saves each attempt’s duration, worktree and result in the session, outside model context. Totals survive reload and resume, but start fresh in a new or forked session. Pi writes a new session to disk only after the conversation starts. A running review takes priority over a finished one.

Terminal round numbers count recorded attempts in each worktree, including manual reviews and retries. They continue across tasks, sessions and base changes. For example, `R4` in **Reviews** is Round 4, and its first finding is `R4-F1`. The panel only lists this session’s attempts, so numbers can have gaps or repeat for different worktrees. For older session entries without a finding ID, it shows `—` rather than guessing the review number.

In fullscreen mode with Pi’s built-in footer, click anywhere on the review status to toggle a panel above the editor. It stays open as reviews start and finish. Live progress appears above this session’s finished runs, newest first. Each run starts with its status, time, finding count and pinned diff size (for example, **Diff: 8 files +342 −86**), followed by the **worktree**, commit, model and findings. Diff totals are saved with the attempt, so they stay the same after a reload even if the worktree changes. The panel wraps to the available width up to 140 columns, with a one-column inset on each side. Scroll with the mouse wheel; click the status again or press Esc to close. Custom footers handle their own clicks. For full evidence or without mouse support, use `/pi-review` → **Review summary** in the reviewed worktree for the latest saved attempt.

Open **/pi-review → Bottom bar** to choose the fields. Use ↑/↓ and Space or Enter, or click a row in fullscreen. Each toggle saves immediately and updates the sample previews and current status. Esc returns to settings. Turn off all fields in a section to hide the review status for that phase.

| Phase | Fields | Full (default) | Short format |
| --- | --- | --- | --- |
| During review | Round, finding count, elapsed time | `Round 2 3 blocking 45s` | `R2 ⚠ 3 0:45` |
| After review | Result, run count, total time, combined cost | `Clean 3 runs 2m 15s $1.26` | `✓ ×3 2:15 $1.26` |

**Short format** shows `✓` for clean, `⚠` and a count for blocking findings and `✗` for failed. In both formats, `↻` after the result means another review is required. Incomplete and cancelled stay as words. The clock always includes minutes (`0:09` at nine seconds). Advisory counts are separate from blocking counts. For example, `1 blocking · 2 advisories` becomes `⚠ 1 ℹ 2` in short format. A clean review with suggestions shows `Clean 2 advisories` or `✓ ℹ 2`. Even in full format, Pi’s built-in footer shortens `Round 2` to `R2` when the shared line would overflow.

In `review.json`, the optional `bottomBar` object accepts `short` (default `false`) and `round`, `elapsed`, `findings`, `result`, `runs`, `total`, `cost` (default `true`). For example, `"bottomBar": { "short": true, "runs": false }` hides the run count and shortens the other fields.

The Nerd Fonts code-review bubble (U+F4AF) and the round or result follow the review state: accent while running, success for clean, warning for blocking findings or incomplete reviews, error for failures and muted for cancellations. Time, run count and cost are always muted. Set `"statusIcon": false` in `review.json` to use `[review]` instead.

#### Larger icons in Kitty

In direct, true-colour Kitty sessions, Pi Review draws its own icons. The bubble shows the result: [code](fonts/review.svg) while running, then [clean](fonts/review-clean.svg), [changes required](fonts/review-changes.svg), [incomplete](fonts/review-incomplete.svg), [failed](fonts/review-failed.svg) or [cancelled](fonts/review-cancelled.svg). In short format it replaces `✓`, `✗` and the `⚠` after a review. Findings also use a drawn [warning triangle](fonts/warning.svg), [advisory circle](fonts/advisory.svg) and [re-review loop](fonts/rereview.svg). Multiplexers and other terminals keep the text symbols.

The optional **Pi Review Icons** font enlarges the bubble, ✔, ✖ and the short format’s ⚠ by using the space after each symbol. The finding count stays in the same column. If you already use the font, update both files. On Linux, run these commands from the package or checkout directory:

```sh
mkdir -p ~/.local/share/fonts ~/.config/kitty
cp fonts/PiReviewIcons.ttf ~/.local/share/fonts/
fc-cache -f ~/.local/share/fonts
cp fonts/pi-review.conf ~/.config/kitty/
```

Add `globinclude pi-review.conf` to `kitty.conf` if not already present, then restart Kitty. The mappings apply in all Kitty windows, including outside Pi. To enlarge only the bubble, omit the second `symbol_map` line from `pi-review.conf`. For the standard warning triangle, remove just `,U+26A0` from that line. Remove `~/.config/kitty/pi-review.conf` before uninstalling the font to restore normal rendering.

### After Pi finishes

When the agent requests a review, a terminal notification shows one card per worktree once Pi finishes retries and queued follow-ups. Each reviewed set of files gets its own card. Each verdict applies only to its reviewed range. Compact cards lead with the latest verdict. For multiple attempts, the card shows their count and total review time. Earlier reviewer gaps remain unconfirmed unless a later review covers the same pinned base and head without reviewer gaps in the same cycle. Limits repeated on the latest range appear as current limits, not new warnings.

When a multi-round recap would overflow the terminal, Pi shows a shorter overview with the latest range and verdict, earlier coverage warnings and a link to `/review recap` for the full evidence. The recap is kept in memory until another review task settles, the session changes or Pi reloads. The notification adds nothing to model context and doesn't run another review. Manual `/review` commands don't trigger a second notification.

Choose **After-task recap** in `/pi-review` or set `taskSummary` in `review.json`:

- `compact` (default): latest summary, up to three finding titles, one row per round showing its result and whether it required re-review, and up to three distinct earlier unconfirmed limits. Across cycles, the rows show pinned ranges and group identical retries.
- `detailed`: every round and retry in chronological order, each with its own verdict, re-review requirement, finding count, commit range, scope, model, duration, full summary, coverage limits and all findings with evidence. If a new cycle starts, the recap shows each cycle’s target without restarting the displayed round number. Only the latest review sets the next step.
- `issues`: compact summary for worktrees with unconfirmed gaps or any cycle ending with findings (including advisories), coverage limits, failure or cancellation.
- `off`: no automatic summary. Inline cards and the saved **Review summary** remain available.

## Inspect a review session

The model-facing result, reviewer session, saved worktree history and report use the review policy’s round number, not the terminal’s attempt number. Only complete passes advance the policy round; a new cycle resets it. `highOnlyFrom` uses its own count, described under [Policy](#policy).

Each attempt that reaches the reviewer gets a separate native Pi session named `Review · <commit> · Round <n> · <scope>`. From the directory where you ran the review (`--cwd` if specified), use `/resume` or copy the `pi --session <id>` command from `/review history`, the command result or the expanded review card. If you use a custom session directory, use the same directory when reopening. The review result and worktree history include the saved `sessionId`; the generated report does not.

Pi saves the review prompt, model replies and usage, tool calls, requested diffs and other results, and validation errors as the review runs. Failed and cancelled attempts keep their partial transcript. These files can contain sensitive source code; they use Pi's normal session storage and permissions. With `--no-session`, no reviewer transcript is saved; worktree history and reports are still written.

Pi chooses the most recently written session for `--continue`. After a review, pi-review records a link in the working session without adding to its model context. This normally keeps the working conversation most recent. Pi can still select the transcript if file timestamps tie, there is no saved conversation yet, the review runs in a different directory, or Pi exits mid-review. Use `/resume` to choose the exact session.

Opening a transcript doesn't restart the review loop. Any follow-up uses normal Pi tools, not the restricted reviewer tools. Run a new review to recheck changes.

## Policy

- **Blocking** findings include correctness and security defects, regressions and material test coverage gaps. Any blocking finding means `changes_required` on a completed review, even a low-severity defect.
- **Advisory** findings are optional cleanup, redundant tests or other nonessential suggestions. They remain visible but never block approval or trigger re-review.
- Severity is separate from disposition. Only blocking findings count toward re-review: one critical or high, or more than `mediumLimit` mediums (default two). From round `highOnlyFrom` (default three), mediums no longer count: only a critical or high finding triggers another review. They are still reported as blocking. Set it to 1 to never count mediums, or above the rounds you expect to always count them. This count includes blocked reviews and all earlier reviews of the same branch, even after the base moves. Failed reviews and gaps worth retrying don’t count. Reviews of named files count only their current cycle. Address blocking findings even if `rereview` is false.
- Failed, cancelled and transiently interrupted reviews request another pass. A completed review with coverage limits but no blocking findings is `incomplete`, even with advisories.
- For gaps or skipped diffs, the reviewer must say whether the same tools and files could cover them on retry. Missing source or inaccessible dependencies need intervention: the review returns `blocked: true` and doesn't request a retry for that gap. A second consecutive partial review on the same HEAD also sets `blocked`. Serious findings can still require re-review after fixes and unblocking. These flags guide the agent; they don't disable manual reviews.
- The first nine complete rounds cover the full diff. Later rounds review fixes since the last fully assessed head, falling back to the full range if the reviewed tree is unchanged, even on a new commit. Partial or failed attempts don't move the baseline. A branch switch, moved target, changed merge base or rewritten head lineage starts a fresh cycle.

Defaults use Pi's current model and thinking level (clamped to supported levels) in a new conversation, **not** the parent transcript. Use `/pi-review` to pin a reviewer without changing your session. The menu groups settings by purpose. Use ↑/↓ or type to filter, then press Enter to open a row. Ctrl+U clears the filter. In fullscreen you can also click a row. Long model IDs and thinking levels use separate lines when needed.

Edit **Full review rounds**, **Medium finding limit**, **High-only from round** and **Time limit (minutes)** in place. Type a new number, then press Enter to save it for all projects or Esc to discard the edit. A second Esc closes the menu.

In **Reviewer model** or **Fallback model**, choose the model first, then its thinking level. Confirming the level saves both choices together. Escape cancels the pair. To change just the level, confirm the current model. The reviewer can follow the `session` model and thinking level independently.

The model picker works like Pi's `/model`: it opens on your scoped models, Tab switches between scoped and all, and typing searches the current list. It opens on all models if none are scoped or your saved reviewer is outside the scope. The picker excludes provider names containing `/` because the first slash separates the provider from the model ID. Each confirmed change saves immediately across projects; Escape goes back without undoing earlier changes. **Restore defaults** asks for confirmation. Saves briefly take a `review.json.lock` directory beside the file. If a crash leaves it behind, verify no other session is saving before removing the empty directory.

**Edit raw JSON** opens the original editor, also used for RPC clients or to repair an invalid file. All fields are optional:

```json
{
  "model": "provider/model-id",
  "thinking": "high",
  "fallbackModel": "other-provider/backup-id",
  "fallbackThinking": "low",
  "fullRounds": 9,
  "mediumLimit": 2,
  "highOnlyFrom": 3,
  "timeLimitMinutes": 60,
  "taskSummary": "compact"
}
```

Use a real provider/model available in Pi. Thinking levels: `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max` (provider support varies). `fullRounds` accepts 1–100, `mediumLimit` 0–100, `highOnlyFrom` 1–100 and `timeLimitMinutes` 1–1440. Nested usage is recorded in Pi.

### Reviewer process and optional pi-context preset

Each attempt runs the host’s bundled `pi --print` in a fresh process. Standalone reviews disable extension discovery, project context files, skills, prompt templates, MCP and built-in tools. Pi in the worker calls the provider, handles retries, runs the reviewer tools and saves its own transcript. The parent checkpoints findings and accounts for usage. The reviewer must submit a valid `finish_review`; text or a successful process exit alone never counts. If it stops without calling a tool, the worker asks it to continue in the same session, within the shared five-correction limit.

The worker must be able to load the exact model, thinking level and credentials independently. It does not inherit session-only keys or provider registrations. A missing provider extension fails the review rather than silently routing to a built-in provider with the same name.

**Breaking upgrade:** Update [Pi Context](https://github.com/kvidzibo/pi-context) to 0.36.0 or later and update its consumers at the same time. Old reviewer assignments are ignored. Before reviewing, manually reselect your saved local preset in **/pi-review → Pi Context**.

**Optional presets:** Choose a saved local copy of a preset such as **Bundled · Reviewer**. Pi Review saves its exact name in `review.json` (for example, `"contextPreset": "Focused"`). Omitting `contextPreset` is the same as choosing **Default**: follow each model’s assignment, if any. Opening or cancelling the picker changes nothing.

**Custom review checks:** In Pi Context, customize **Bundled · Reviewer** and toggle checks under **Instructions → Reviewer**. Select the copy in Pi Review. A named, provider-only preset replaces the built-in review checks only when it filters extensions, carries the `replace-review-methodology` tag and reports an active `reviewer/` rule. **Default** and other presets keep the built-in checks. Pi Review always supplies the read-only and safety rules, pinned diff coverage, disposition and severity definitions, reporting and completion protocol.

Each attempt, including fallback, resolves the preset for its model and worktree. Without Pi Context or a model assignment, **Default** runs standalone. A locally saved non-Default name requires Pi Context 0.36.0+ and an exact match. If you rename or delete a preset, select another one before reviewing.

A filtered preset loads only its selected extensions alongside the reviewer. Other presets allow Pi’s normal extension discovery. Use trusted extensions only. If the plan fails or the worker cannot verify the same preset before the first model request, the review stops.

For a provider-only preset like **Bundled · Reviewer**, list any extension-backed providers in `review.json` via **Edit raw JSON**. Use an absolute path to each enabled user extension. Pi-context selects the matching provider for each attempt. Built-in providers need no entry.

```json
{
  "providerExtensions": ["claude-bridge=/absolute/path/to/pi-claude-bridge/index.ts"]
}
```

### Adaptive reviewer

In **/pi-review → Adaptive model**, select **Primary reviewer** and **Conserve quota with**, then turn on **Automatic switching**. Choose two different Claude Bridge models. The primary is the same reviewer as in **Reviewer model** and can follow the session. Changing either model here keeps your thinking and error fallback settings.

Switching is off by default. It affects manual and agent reviews, not your chat model. The quota-saving model defaults to Sonnet 5.6, including for existing settings without `adaptive.savingModel`. Example `review.json`:

```json
{
  "model": "claude-bridge/claude-opus-5-6",
  "adaptive": {
    "enabled": true,
    "savingModel": "claude-bridge/claude-sonnet-5-6",
    "switchAt": 15,
    "returnAt": 5
  }
}
```

Pi Review compares the percentage used with the percentage of time elapsed in Claude’s five-hour and weekly windows. With the defaults:

- If either window is at least **15 percentage points ahead**, the next review uses the quota-saving model. For example, after one hour (20% of five hours), 35% used triggers the switch.
- Return to the primary when **both** windows are at most **5 points ahead**. The gap prevents frequent switches. Use ←/→ to adjust whole points (`0 ≤ returnAt < switchAt ≤ 100`).

The running card and live details show the readings used for that decision. With switching enabled, Pi Review shares Claude Bridge readings from chat and review responses across sessions using the same Pi agent directory. Even the first review in a new session can switch. The local `review-usage-5h.json` and `review-usage-7d.json` files contain only utilization, reset time and receipt time. Use separate Pi agent directories for different Claude accounts.

Each window has its own short-lived `.json.lock` directory so a delayed writer cannot replace a newer reading. If a lock is unavailable, the session keeps its reading locally. After a crash, verify no session is writing before removing a leftover empty lock directory.

Readings expire at reset or after 30 minutes, whichever comes first. If neither window is fresh, Pi Review tries once to refresh Claude Code’s plan usage before choosing a reviewer. It uses the SDK bundled with Pi’s user-level npm installation of `pi-claude-bridge`, waits up to five seconds and sends no model prompt. There is no background polling.

If usage is still unavailable (including when the SDK doesn’t support the check), Pi Review uses the quota-saving model, Sonnet 5.6 by default. If that model isn’t registered, it uses the primary. Each session applies the thresholds independently. One fresh window can trigger a switch; returning to the primary in that session requires both windows.

Pacing never changes an in-progress review. Both models use the reviewer’s thinking setting and share Claude quota. Keep a separate [fallback reviewer](#fallback-reviewer) for actual quota or availability errors. If the saving model is also the configured fallback, conserving quota reverses the order: the saving model goes first, with the primary as backup. Thinking levels still follow the reviewer and fallback roles.

### Fallback reviewer

The fallback model is off by default. Set it in `/pi-review` or use `fallbackModel` in `review.json`. Choose a different model, ideally one with a separate credit balance. Choose **Off** in the model picker to clear both fallback settings. This does not change Pi’s session model.

By default, the fallback follows the `reviewer` thinking setting (omit `fallbackThinking` in JSON). Choose `session` to follow Pi’s active level instead, or pin a level such as `low`. Pi adjusts the requested level separately for each model.

- On a recognized credit or quota error, or if the primary model is unavailable, pi-review switches immediately. If the provider says a smaller request is affordable, the next review still tries the primary. With fallback enabled, pi-review skips models that reported exhausted quota for the rest of this Pi session. Reload to try them again after topping up.
- For temporary provider errors such as throttling or outages, Pi retries the failed request using the worker’s `retry` settings. This applies with or without a fallback and to the backup itself. Cancellation, Git errors, context overflow and invalid review output do not trigger a switch.
- The backup starts **one fresh review** of the same pinned commits in the same round. It gets its own transcript and must inspect the diff itself. Only its findings count toward the verdict. Any interrupted findings stay in local history. The card and report show the switch; the result’s `model` names the final reviewer. If both fail, the result reports both errors.

Both attempts can incur charges. Only configure a fallback provider you trust with the same review data and tool access.

## Data and limits

For file reviews, the provider also receives the complete files under review, the names of files skipped in folders, and the absolute paths of any outside the worktree. Each selected provider receives the absolute worktree path, target, pinned commit IDs, review scope, requirements and prior findings. It also receives requested Git results and committed source excerpts. Only review repositories you trust and are authorized to share with that provider.

At either pinned commit (default head), the reviewer can read files (`read_file`), search text with `grep` (POSIX extended regex by default, or `literal: true` for a substring), find files recursively by glob (`find`) and list a directory (`ls`). `grep`, `find` and `ls` accept a repository-relative path. Both `grep` modes support `ignoreCase: true`. `find` matches basenames unless the glob contains `/`, in which case it matches paths relative to the selected directory. Use simple globs like `*.ts` or `src/**/*.ts` (at most four stars, no braces or extglobs, explicit leading dots).

The reviewer uses a read-only `git` tool. The host fixes the range to the current review’s base and head, including in fix-only rounds. Paths are literal and repository-relative. No raw commands, flags or revisions are accepted.

- `changes`: list changed paths and their status, optionally filtered by path.
- `diff`: show the patch for the whole range or a path with 0–200 lines of context (default 3).
- `log`: list commit hashes and subjects in `base..head`, optionally filtered by path.
- `blame`: show up to 200 lines of a head file from a starting line (default 1). Blank hashes mark history boundaries. Author names and timestamps are omitted.

The reviewer records findings with `log_an_issue` and ends with `finish_review`. **Static review only:** the parent owns testing and integration. The extension itself runs local Git commands and is not a sandbox.

`changes` and `diff` return numbered pages. Each `diff` page shows how many changed paths still need a complete diff and lists up to five. The reviewer must request every changed path’s complete diff, either together or separately. If that is impossible, `finish_review` requires a separate `skippedDiffReason`. The host records the count, sample paths and reason as a coverage limit. Other limits cannot excuse missing diffs. A path-specific review of a rename must cover both paths. The host checks delivery, not comprehension.

For both full and path-specific diffs, pi-review keeps the Git headers but replaces hunks with a notice for `.svg` files (case-insensitive) and any file reaching **1,000 added plus removed lines** or **64,000 patch characters** (including headers and requested context). This happens before pagination. The notice counts as diff delivery, not inspection. Changed paths and diff totals stay intact. The reviewer should use targeted pinned reads or searches for relevant content and report material gaps in `limits`.

Binary notices (including text marked `-diff`), submodule changes and possible encoding errors don't automatically make a review incomplete. The reviewer is asked to inspect the relevant content using the available tools and report material gaps. It leaves images, audio and other binaries it can’t decode to the main agent, naming them in `summary` as **Not decoded**. This doesn’t make the review incomplete or blocked, so check those files yourself.

The reviewer can correct up to five rejected tool calls per pass. A model context overflow, missing completion call or 60-turn limit fails the pass. Each reviewer process also stops after `timeLimitMinutes` (default 60, well above normal review times). Its findings are kept and the unfinished coverage is recorded as a limit, so the result is `incomplete`, or `changes_required` with blocking findings. It does not trigger the fallback. A second timeout on the same HEAD sets `blocked`. Reads and searches have size limits. Results are model judgments, not proof of full coverage.

`$(git rev-parse --absolute-git-dir)/pi-review/` contains private `history.json` and the current cycle's generated `comment.md`. Findings are checkpointed before the next request. In version-1 history, `findings` holds defects and `advisories` holds suggestions so older sessions never pass them back as defects. Both interfaces return defects and advisories in `findings`, in logging order. Inspect the final report for sensitive content before sharing. Nothing is posted automatically. The `.lock` directory excludes concurrent writers, including across Pi sessions. After a crash, verify no review is running before manually removing a stale lock. History is authoritative; a report after a crash or write failure may be stale. If the initial report cannot be written, the review does not start or consume an attempt. If the final report cannot be written, the attempt keeps its findings and reports the error without advancing the policy round.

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

Run `npm ci --ignore-scripts`, `npm test` and `npm pack --dry-run`. Tests use temporary repositories, isolated Pi processes and a scripted loopback provider; no live model requests. `npm run eval` measures review accuracy on pinned real cases with **paid** model calls; see [the eval guide](https://github.com/kvidzibo/pi-review/blob/main/eval/README.md). The tarball contains the extension, optional icon font, manifest, licenses and docs, with Pi libraries supplied by the host.

The font uses [Octicons](https://github.com/primer/octicons)' `code-review-16.svg` from `@primer/octicons` 19.44.0 ([MIT](fonts/LICENSE-Octicons.txt)). Rebuild it with `uv run --with fonttools==4.69.1 fonts/build.py`. No Python dependency is needed at runtime.

First publication requires an authorized npm publisher for `@kvidzibo/pi-review`. For subsequent releases configure npm trusted publishing for `kvidzibo/pi-review` and `publish.yml`. After merging the version bump and changelog, dispatch **Publish** on `main` with the exact version. It verifies the version, runs tests via `prepublishOnly` and publishes with provenance. PRs and pushes alone never publish.

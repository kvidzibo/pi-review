# Agent interface and results

How agents start a review and what they get back.

## Choose an interface

Choose **/pi-review → Agent interface**. The setting saves immediately for all projects. Use `/reload` or start a new session to apply it. The current session and Pi Context preview keep the loaded interface until then.

- **CLI** (default, `"agentInterface": "cli"` in `review.json`) gives the agent a session command and no review tool.
- **Direct tools** (`"agentInterface": "tools"`) registers the native `review` tool instead, with no CLI instructions or socket. It doesn't require Bash and isn't callable from Codemode scripts.

Both use the same review workflow, cancellation, results and re-review policy. The choice doesn't affect manual `/review` or the reviewer's tools.

## Direct tools

Call `review` with `{}` for defaults. Optional inputs are `cwd` (relative to Pi’s working directory), `base` or `files`, `requirements` (up to 16,000 characters) and `reviewer` (only when the user specifies both model and thinking). For example:

```json
{ "cwd": "/tmp/feature", "base": "main", "requirements": "Check cancellation." }
```

## Session CLI

Pi gets one instruction with a runnable command, not a `review` tool declaration. The agent runs it through Pi’s built-in Bash. The script finds the session’s private socket through the environment of Pi’s Bash, so the command, and the prompt cache, survive a reload or resume. In these examples `<extension>` is the install path:

```sh
node '<extension>/src/cli.mjs'
node '<extension>/src/cli.mjs' --help
node '<extension>/src/cli.mjs' --file audit/report.md
node '<extension>/src/cli.mjs' --cwd /tmp/feature --base main --requirements 'Cancelling a job retains confirmed findings.'
```

Pi Context 0.50.0+ previews this instruction in Startup when built-in Bash is selected.

`context:sources-v1` labels the `pi_review` section and the preview or live session rule as **CLI instructions**. Querying these labels does not open the socket or add model input. Review results remain Bash output.

The CLI requires a live Pi turn and local built-in Bash on Unix. It is not a standalone shell command. If unavailable, use `/review` in Pi. The CLI returns JSON including next steps in `guidance`. Commit first. Once the commit succeeds, run the review alone with a long Bash timeout, never in parallel with a commit. If Bash times out, the review is cancelled. Failed and cancelled reviews exit nonzero; a completed review can still require changes. Check `/review recap` before retrying a lost reply.

## Review options and results

Only pass `--model provider/model-id --thinking high` or `"reviewer": { "model": "provider/model-id", "thinking": "high" }` when the user specifies both. An unavailable model or unsupported level fails the review. Adaptive switching and fallback are disabled for that call. Saved settings, later calls and manual `/review` are unchanged.

`--cwd` defaults to the CLI's working directory. Relative paths resolve there. Use one worktree per task. If the target is omitted, pi-review reuses the last target on the same branch, then looks for a single remote's symbolic HEAD or a unique main/master branch. Specify the target if detection fails. A full review compares the merge base to HEAD (like `git diff main...HEAD` for target `main`). Empty ranges are rejected.

The verdict applies only to the commits pinned at the start. Moving HEAD, switching branches or updating the target during review does not change that verdict. Review the new range separately.

Agent reviews of commits are refused while tracked files, staged or not, have uncommitted changes, because the review would miss them. Untracked files are ignored. Reviews of named files and manual `/review` still run.

`warnings` in the result lists changes the review may have missed. They never affect the verdict or `rereview`:

- **HEAD moved during the review:** the new commits were not reviewed.
- **Uncommitted changes:** tracked files, staged or not, that differed from HEAD when a manual `/review` started, or that changed while an agent review was starting. Untracked files are ignored. Reviews of named files skip this check.

If the JSON exceeds 32 KiB, both interfaces return the verdict, counts and a `fullResult` path instead of risking truncated findings. Read the complete, line-formatted JSON there before acting. The file stays private to the session and is removed on shutdown or reload.

The result includes the pinned `base` and `head` SHAs, `round`, `scope`, `model`, `status`, `outcome`, `rereview`, `summary`, `limits`, `findings`, any `warnings` and a local `report` path. Each finding has a stable attempt-based ID, `disposition` (`blocking` or `advisory`), severity, title, evidence and optional file/line. Findings in older reports without a disposition count as blocking. After updating, use `/reload` in open Pi sessions to enable advisory findings. Inspect the evidence before acting. A review is not permission to merge or publish.

Pi’s terminal uses borderless cards for live reviews, results, recaps and `/review recap`. The last two use cobalt blue adapted to your theme’s light or dark appearance. Other cards use your theme’s backgrounds: neutral for running reviews, required changes or incomplete reviews, success for clean reviews, and error for failed or cancelled reviews.

The `review` card shows the reviewer model and effective thinking level. While running, it shows elapsed time, reviewer tool calls and findings. The call count starts at zero for each review and includes reads, searches, issue logging, retries and the final submission. When finished, it shows the final duration and up to four findings with disposition, severity and file locations. Short previews show blocking findings first, then the most severe; the expanded card keeps the reviewer's order. Cards for named files show their names after the folder. Expand the result card (default **Ctrl+O**) to see all findings, evidence and the summary. The JSON includes the report path. Coverage limits stay visible when collapsed. In Pi’s terminal, `/review` shows the same live card and then adds its full result to the transcript as a card, outside model context. It stays there after a reload or resume.

With the session CLI, the collapsed Bash output leaves out the JSON, because the card below says the same. Errors, other output and the time stay. Expand it to see everything. The agent always gets the full output.

Running and finished agent review cards show the size of the pinned diff beside the model, for example **Diff: 8 files +342 −86**. This counts files and lines added and removed, not review progress. A fix-only round counts just the fixes. Git counts a detected rename once and binary changes as files without text lines. The totals wrap together on narrow cards. If Git can't compute them, the card shows **Diff size unavailable** and the review continues.

Finished cards with blocking findings, the after-task recap and `/review recap` show whether another review is required. The bottom bar and **Reviews** panel show `↻` only when it is. When `rereview` is true, request another review after committing fixes or resolving blockers. When it is false, fix all blocking findings and verify locally without another review. If checks pass and nothing is blocked, proceed with authorized delivery. Never retry while blocked. Requirements are retained on the same branch. With a detached HEAD, only reviews of the same commit can supply a previous target or requirements. The reviewer independently reassesses previous findings, not earlier verdicts. Even with custom checks or a fix-only diff, the reviewer must log unresolved findings again; they do not carry over automatically.

## Bash and Codemode

The reviewer always has pinned inspection tools, Codemode and structured reporting. There is no separate Bash-only mode. Old boolean `bashOnly` settings are ignored.

pi-review doesn’t load in Pi Child or pi-delegate workers, so only the parent gets its instructions, tool and commands.

Only the CLI interface needs Bash in the parent session. The reviewer itself has no Bash tool. Inspect live dependencies and run tests separately.

Reviewer `codemode` runs JavaScript in a fresh QuickJS sandbox to batch and filter results from `read_file`, `grep`, `find` and `ls`. It does not inherit Pi’s other tools or script state. Each script has 30 seconds, 16 calls and 16,000 output characters. The reviewer must call `git`, `log_an_issue` and `finish_review` directly. Scripts cannot satisfy pinned diff coverage.

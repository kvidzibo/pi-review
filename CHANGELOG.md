# Changelog

## Unreleased

- **Breaking:** Remove `/review history` and **Review summary** in `/pi-review`. `/review recap` replaces both: it lists every finished review of this Pi session, newest first, and shows the chosen one with its reasons, limits, warnings and session command. A click on a review in the Reviews panel opens the same screen. Reviews from other Pi sessions are no longer listed.

- Say when commits followed a review that required changes, such as `1 blocking, then 1 commit`. The bottom line, Reviews panel and recap turn grey unless another review is due. Previously they kept asking for changes that were already committed. Merges don't count.

- Keep the after-task recap in the chat. Previously the next notification replaced it, a narrower window broke it and a reload lost it.

- Show the most severe findings first in collapsed cards and recaps. Previously a high finding could be hidden behind lesser ones.

- Keep paragraphs and steps in a finding's reasons, and indent every line.

- Link each finding to its file and line in terminals that support links.

- Say in the Reviews panel why a review failed, what an incomplete one didn't cover and whether it is blocked.

- Show a live card for a manual `/review`, and name the files on cards of file reviews. While the Reviews panel is open, a running review shows only there.

- Suggest subcommands after `/review`, and explain unknown words and a missing path instead of showing a Git error.

- Leave the JSON reply out of the collapsed output of the agent's review command. The card below says the same.

- Block on missing tests only when user-visible logic or a bug fix has none. Incomplete tests and untested internals are now advisory, so they no longer require changes or count toward another review.

- Send diffs and lists of changed files to the reviewer in pages of up to 40,000 characters instead of 16,000. Large diffs take fewer model turns, so their reviews finish sooner. Other results keep their limits.

## 0.4.1

- Refuse an agent's review of commits while tracked files have uncommitted changes, and tell the agent to commit first. Previously a review started beside a commit could review the old code and only warn about it. Manual `/review` and reviews of named files are unchanged.

- Refuse a review if the branch changes while it starts. Previously it could be saved under the wrong branch.

- Search for the regex a reviewer's script wrote, such as `'\.open\('`. Previously JavaScript dropped the backslashes, so the search could miss matching lines without saying so. Repairing an invalid regex now escapes only unmatched parentheses.

- Prepare reviewer searches once per reviewer process instead of before every search. Repeated searches are faster and no longer replace files, which could stall when the disk was busy.

- Return a review as soon as its report arrives. Previously Codex reviews waited about 2 seconds for the server to close its connection. A reviewer process that then exits with an error or has to be killed is logged. See [Data and limits](docs/data.md).

- Keep the result of a manual `/review` in Pi's transcript. Previously the next notification, such as a thinking-level change, replaced it, and resizing could garble it. `/review recap` now includes manual reviews and still works after a reload.

- Let `/review stop` cancel a manual `/review` in Pi's terminal. Previously Pi held the command until the paid review had finished. You can now also keep chatting during the review, and a second `/review` is refused instead of queued.

- Say when a reviewer search skipped files that a partial clone hasn't downloaded. Previously it answered "No matches" or listed only matches from local files.

- Keep a rejected finding pending until that finding is corrected. Previously logging a different finding with its `retryId` cleared it, so a blocker could vanish and the review could finish clean.

- Release the review lock when Pi quits during a review. Previously later reviews in that worktree were refused until the lock was removed by hand.

- Keep a base such as `HEAD~1` at its original commit in later default reviews. Previously it moved after a fix, so the next review skipped the original changes and earlier findings.

- Find text in reviewer searches even when Git attributes mark it `-diff` or `binary`.

- Log every review, including ones rejected before they start, to `~/.local/state/pi-review/runs.jsonl`. The log survives worktree deletion. See [Data and limits](docs/data.md).

- Repair reviewer searches whose script strings lost a backslash. `\b` works as a word boundary again instead of silently finding nothing. An invalid regex is retried once with literal parentheses, and the result says so.

- Name the unknown or invalid keys when `review.json` can't be used.

- Save why adaptive switching chose the model (usage, saving and reason) with each finished review, including after a fallback. See it in `/review history` or the expanded card. A failed usage check now says whether it timed out or Claude Code was not signed in.

- Shorten the README and move reference details to topic guides in `docs/`, included in the package.

- Use a 5-minute prompt cache for Claude Bridge reviewers instead of 1 hour, which makes cache writes 37.5% cheaper at API rates. Set `CLAUDE_CODE_PROMPT_CACHE_TTL` to choose another lifetime.

- Count blocked reviews, and reviews before the base moved, toward **High-only from round**. Previously these kept the count low, so medium findings kept triggering more reviews. Fix-only reviews still start from the last full review.

- Warn when HEAD moved during a review, or when tracked files had uncommitted changes at the start. The warning doesn't change the verdict or trigger another review. Agents are now told never to run a review in parallel with a commit.

- Leave images and other binaries the reviewer can't decode to the main agent. The summary names them, and they no longer mark the review as blocked.

- When a review is blocked, tell the agent to list anything still unchecked in its final summary.

- From round 3, only critical or high findings trigger another review. Medium findings are still reported and need fixing. Change the round with **/pi-review → High-only from round** or `highOnlyFrom`.

- Don’t load in Pi Child workers. They received the parent’s review instructions, including “commit first”, although reviews belong to the parent.

- Keep the pinned diff size on finished review cards. Previously it disappeared when the review ended.

- Review all text files in a folder with `/review file DIR`, `--file` or `files`. Git-ignored files inside are left out unless the folder itself is ignored. Adding a file doesn't restart the folder's rounds.

- Review reports, plans and other text files with `/review file PATH`, `--file` or `files`. The reviewer checks claims, assumptions and reasoning against the repository at HEAD. No commit is needed, and code review rounds are unaffected.

- Tell the parent agent to commit first, then run the review alone with a long timeout. Agents sometimes started a review alongside the commit and reviewed the old code.

- When a review is blocked, tell the agent that another review won't help until the gaps are resolved, and that the result is not a clean review.

- Explain invalid `grep` patterns to the reviewer, including backslashes dropped by JavaScript strings in Codemode. Previously these failed with a generic read error.

- Ask the reviewer to continue when it stops without calling `finish_review`, for example after printing its report as text. Previously the whole review failed.

- Show whether each round required re-review in the compact and detailed review summaries. The compact summary now lists one round per row.

- Mark finished reviews that need another round with `↻` in the bottom bar, cards, summaries and Reviews. Cards with blocking findings now also say when re-review isn’t required.

- Stop a reviewer that is still running after 60 minutes. Change this with **/pi-review → Time limit (minutes)**. Keep its findings and report the review as incomplete instead of waiting forever.

- Lead the bottom bar with the round or result and mute time, run count and cost. Short format now marks clean and failed reviews with `✓` and `✗`, not colour alone. In Kitty, the review bubble itself shows the result.

- Keep rejected findings pending when an unrelated issue is repeated. Wait for each finding to be saved before the next provider request.

- Retry abbreviated short-window throttles such as `requests/min` or `requests/sec` without skipping the primary for the rest of the session.

- Returning to a branch restores its review target and requirements while starting a fresh review cycle. Detached reviews reuse inputs only for the same commit.

- Keep the quota-saving reviewer after a failed refresh until both windows recover from measured pressure. Delayed updates no longer overwrite newer shared quota readings.

- Stopping a review during range discovery now cancels the active Git command and frees the worktree for an immediate retry.

- Label the review CLI section and live rule via `context:sources-v1`.

- Show review costs on live and saved cards and in Reviews. Toggle the session total with **Bottom bar → Combined cost** in either format.

- Preview the review CLI instruction in Pi Context Startup without opening the session socket.

- **Breaking default:** Pi now gets a session CLI instead of the model-facing `review` tool. Choose **Direct tools** in **/pi-review → Agent interface** to use the native tool. Changes save immediately and apply after `/reload` or in a new session. Both interfaces use pinned reviewer reads, not live Bash. Manual commands are unchanged.

- Show the re-review decision in review summaries. When no re-review is requested, direct the agent to fix blockers, verify locally and proceed with authorized delivery if checks pass and nothing is blocked.

- Refresh missing or expired Claude quota readings before adaptive reviews. If usage is still unavailable, use the quota-saving model (Sonnet 5.6 by default) instead of the primary.

- Keep the clickable review region aligned when other extensions compact or divide the shared row.

- Let users request an exact model and thinking level for one review without changing settings or allowing automatic substitutions.

- Distinguish advisory suggestions from blocking defects in review results, reports and terminal views. Advisories alone allow a clean review and never require another pass. Older findings remain blocking.

- Show notices instead of SVG patches and per-file diffs reaching 1,000 changed lines or 64,000 characters. Reviewers can still inspect pinned content directly.

- **Breaking:** Update Pi Context to 0.36.0 or later and its consumers together. Old reviewer assignments are ignored. Before reviewing, manually reselect your saved local preset in `/pi-review → Pi Context`. Without a selection, Default follows the model or runs standalone.

- Stop the review worker at the correction and turn limits without sending an extra provider request.

- Show files changed and lines added and removed in the Reviews panel for live and finished reviews, including manual `/review` runs.

- Fall back to a full review after empty commits, start fresh after pruned rewrites, and let `/review stop` cancel Git discovery. Report-write failures no longer consume an invisible attempt or advance the policy round.

- Keep reviews working without `/reload` when an open Pi session sends the previous model format to an updated worker.

- Keep paged diffs complete when Git ordering changes, retry short-window usage limits, and keep the primary eligible when a smaller request is affordable. Count corrected findings only once.

- Keep reviews on the selected provider when provider names and model IDs contain slashes. Scoped pickers exclude providers that cannot be saved, and only the exact Claude Bridge provider activates adaptive switching.

- Show files changed and lines added and removed for the pinned range on the running `review` tool card.

- Group `/pi-review` settings by purpose, keep long reviewer IDs and thinking levels readable, and edit review rounds and finding limits in place without losing the filter.

- Match Pi Child’s overview layout: align review status, time and findings above each worktree, separate runs with dividers and wrap content at 140 columns or less.

- Share fresh Claude Bridge usage readings across Pi sessions so the first review in a new session can switch to the quota-saving model.

- Allow named provider-only presets with the replacement tag and an active reviewer rule to replace the default checks while retaining Pi Review’s safety, inspection and reporting protocol.

- Run each review in a separate Pi process with its own provider, tools and transcript. Provider extensions must be enabled in the worker.

- Hide zero finding counts in the review footer and separate fields with spaces instead of dots.

- Add opt-in **Adaptive model** switching between two selectable Claude Bridge models based on five-hour and weekly usage. The quota-saving model defaults to Sonnet 5.6. Running reviews show the usage and reason for the choice.

- Show time first in the review footer and colour it and the run count to match the review icon. Replace checks and crosses with status colour in short format and plain verdict labels in full format.

- Enlarge the short footer’s warning triangle in direct true-colour Kitty sessions without moving the count.

- Keep finished review counts and total review time across tasks, worktrees, reloads and resumes in the same Pi session.

- Click anywhere on the review status to toggle live details and expanded session history above the editor. The panel stays open through completion and scrolls without taking focus from the prompt.

- Choose a model and then its thinking level for each reviewer in `/pi-review`. The fallback follows the main reviewer’s setting unless you set `fallbackThinking`.

- Add an optional fallback model in `/pi-review` to restart the same round once on exhausted credits, model unavailability or persistent provider errors.

- Enlarge the review bubble, ✔, ✖ and the short-format ⚠ in Kitty without adding columns. Update both the optional Kitty font and its mapping.

- Choose which fields appear during and after reviews in `/pi-review` → **Bottom bar**, with live previews and an optional short format.

- Match terminal review numbers to finding IDs across tasks, retries and manual reviews in each worktree. Clean recaps no longer repeat earlier findings under “Not reported again”. Use `/review recap` to inspect all rounds when a long summary is shortened.

- Color the footer icon by review state and use heavier ✔ and ✖ marks.

- Give the review icon a clear gap, remove the running dot and shorten “Round 2” to “R2” when Pi’s shared footer would overflow.

- Use Pi's `/model` selector for the reviewer model in `/pi-review`. It opens on scoped models, with Tab to switch between scoped and all.

- Remove the `focus` and `tools` arguments from `review`. Use `requirements` for task-specific context. Older reviews remain readable.

- Keep verdicts tied to the pinned commits even if refs move. Let reviewers assess binary, submodule and encoding gaps instead of automatically marking reviews incomplete.

- Replace Bash-only mode with reviewer Codemode and automatic Bash access when Pi permits nested Bash. Bash has live worktree access and is not sandboxed. Manual `/review` stays shell-free. All reviews use pinned diff checks and structured findings.

- Bundle an optional Pi Review Icons font and Kitty mapping for a larger code-review bubble in the existing footer row.

- Show a clickable review status alongside other extensions in Pi’s footer with live progress, the latest result, attempt count and total review time. Click in fullscreen mode to inspect findings without starting another review.

- Show every round and retry in chronological order in detailed after-task summaries. Group rounds by cycle and target, with each verdict beside its round and all findings and evidence intact.

- Combine review cycles into one task recap per worktree. Lead compact recaps with the latest verdict and show earlier unconfirmed coverage gaps separately.
- Flag missing sources and other blockers on the first review instead of requesting an unchanged retry. Transient gaps remain retryable.

- Show remaining paths after each diff and require a separate reason for any skipped diffs, even when other coverage limits are reported.

- Start reviews with the worktree path and pinned range instead of sending a patch up front. The read-only `git` tool lists changes, pages through diffs and provides commit subjects and line attribution. Remove the 384 KiB patch cutoff and check for missed diffs before accepting a complete review.

- Replace the reviewer’s `search` tool with `grep` (regex by default, `literal: true` for substrings). Add `find` and `ls` for file discovery at either pinned commit.

- Use borderless, theme-aware review cards and summaries, with aligned findings and file locations in Pi’s terminal.
- Keep the `review` card visible with codemode enabled by making `review` a direct model call only.
- Show a live tool call count on the running `review` card and in the `/review` status line.
- Save each review attempt as a native Pi session for inspection via `/resume` or `/review history`, unless Pi is running with `--no-session`.
- Show a terminal-only review recap after Pi finishes. Choose Compact, Detailed, Only when issues remain or Off in `/pi-review`.
- View the latest saved review summary, findings and limits from `/pi-review`.
- Shrink the `review` tool definition and remove `review_resolve`. Re-reviews still receive prior findings.
- Remove the `validation` argument from `review`. A clean static review no longer depends on test results.
- Show elapsed review time and responsive `review` tool cards with severity labels, file locations and expandable evidence.
- Add a searchable `/pi-review` settings menu with model and thinking pickers, review limits, raw JSON editing and reset.

## 0.1.0

- Add independent, committed-diff reviews with read-only Git inspection.
- Record structured findings, resolutions, rerun policy, and private per-worktree reports.
- Add the `review` and `review_resolve` tools, `/review` for reviews, and `/pi-review` for settings.

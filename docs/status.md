# Review status and recap

What Pi shows during and after a review, and how to change it.

## Review status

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

### Larger icons in Kitty

In direct, true-colour Kitty sessions, Pi Review draws its own icons. The bubble shows the result: [code](../fonts/review.svg) while running, then [clean](../fonts/review-clean.svg), [changes required](../fonts/review-changes.svg), [incomplete](../fonts/review-incomplete.svg), [failed](../fonts/review-failed.svg) or [cancelled](../fonts/review-cancelled.svg). In short format it replaces `✓`, `✗` and the `⚠` after a review. Findings also use a drawn [warning triangle](../fonts/warning.svg), [advisory circle](../fonts/advisory.svg) and [re-review loop](../fonts/rereview.svg). Multiplexers and other terminals keep the text symbols.

The optional **Pi Review Icons** font enlarges the bubble, ✔, ✖ and the short format’s ⚠ by using the space after each symbol. The finding count stays in the same column. If you already use the font, update both files. On Linux, run these commands from the package or checkout directory:

```sh
mkdir -p ~/.local/share/fonts ~/.config/kitty
cp fonts/PiReviewIcons.ttf ~/.local/share/fonts/
fc-cache -f ~/.local/share/fonts
cp fonts/pi-review.conf ~/.config/kitty/
```

Add `globinclude pi-review.conf` to `kitty.conf` if not already present, then restart Kitty. The mappings apply in all Kitty windows, including outside Pi. To enlarge only the bubble, omit the second `symbol_map` line from `pi-review.conf`. For the standard warning triangle, remove just `,U+26A0` from that line. Remove `~/.config/kitty/pi-review.conf` before uninstalling the font to restore normal rendering.

## After Pi finishes

When the agent requests a review, a terminal notification shows one card per worktree once Pi finishes retries and queued follow-ups. Each reviewed set of files gets its own card. Each verdict applies only to its reviewed range. Compact cards lead with the latest verdict. For multiple attempts, the card shows their count and total review time. Earlier reviewer gaps remain unconfirmed unless a later review covers the same pinned base and head without reviewer gaps in the same cycle. Limits repeated on the latest range appear as current limits, not new warnings.

When a multi-round recap would overflow the terminal, Pi shows a shorter overview with the latest range and verdict, earlier coverage warnings and a link to `/review recap` for the full evidence. `/review recap` covers the most recent task and is restored from the session after a reload or resume. Reviews saved by older versions can't be restored there. The notification adds nothing to model context and doesn't run another review. Manual `/review` results appear in the transcript and in `/review recap`, without this notification.

Choose **After-task recap** in `/pi-review` or set `taskSummary` in `review.json`:

- `compact` (default): latest summary, up to three finding titles, one row per round showing its result and whether it required re-review, and up to three distinct earlier unconfirmed limits. Across cycles, the rows show pinned ranges and group identical retries.
- `detailed`: every round and retry in chronological order, each with its own verdict, re-review requirement, finding count, commit range, scope, model, duration, full summary, coverage limits and all findings with evidence. If a new cycle starts, the recap shows each cycle’s target without restarting the displayed round number. Only the latest review sets the next step.
- `issues`: compact summary for worktrees with unconfirmed gaps or any cycle ending with findings (including advisories), coverage limits, failure or cancellation.
- `off`: no automatic summary. Inline cards and the saved **Review summary** remain available.

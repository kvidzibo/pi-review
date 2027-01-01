# Policy and settings

What blocks a change, when another review is needed, and how to configure Pi Review.

- **Blocking** findings include correctness and security defects, regressions, and user-visible logic or bug fixes with no test. Any blocking finding means `changes_required` on a completed review, even a low-severity defect.
- **Advisory** findings are optional cleanup, redundant or incomplete tests, untested internals or other nonessential suggestions. They remain visible but never block approval or trigger re-review.
- Severity is separate from disposition. Only blocking findings count toward re-review: one critical or high, or more than `mediumLimit` mediums (default two). From round `highOnlyFrom` (default three), mediums no longer count: only a critical or high finding triggers another review. They are still reported as blocking. Set it to 1 to never count mediums, or above the rounds you expect to always count them. This count includes blocked reviews and all earlier reviews of the same branch, even after the base moves. Failed reviews and gaps worth retrying don’t count. Reviews of named files count only their current cycle. Address blocking findings even if `rereview` is false.
- Failed, cancelled and transiently interrupted reviews request another pass. A completed review with coverage limits but no blocking findings is `incomplete`, even with advisories.
- For gaps or skipped diffs, the reviewer must say whether the same tools and files could cover them on retry. Missing source or inaccessible dependencies need intervention: the review returns `blocked: true` and doesn't request a retry for that gap. A second consecutive partial review on the same HEAD also sets `blocked`. Serious findings can still require re-review after fixes and unblocking. These flags guide the agent; they don't disable manual reviews.
- The first nine complete rounds cover the full diff. Later rounds review fixes since the last fully assessed head, falling back to the full range if the reviewed tree is unchanged, even on a new commit. Partial or failed attempts don't move the baseline. A branch switch, moved target, changed merge base or rewritten head lineage starts a fresh cycle. Without a new base, later reviews follow a branch or tag as it moves. Any other base, such as `HEAD~1`, stays at the commit it first named.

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

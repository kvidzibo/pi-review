# Inspect and share reviews

Reopen a reviewer’s session or post its report on GitHub.

## Inspect a review session

The model-facing result, reviewer session, saved worktree history and report use the review policy’s round number, not the terminal’s attempt number. Only complete passes advance the policy round; a new cycle resets it. `highOnlyFrom` uses its own count, described under [Policy](policy.md).

Each attempt that reaches the reviewer gets a separate native Pi session named `Review · <commit> · Round <n> · <scope>`. From the directory where you ran the review (`--cwd` if specified), use `/resume` or copy the `pi --session <id>` command from `/review history`, the command result or the expanded review card. If you use a custom session directory, use the same directory when reopening. The review result and worktree history include the saved `sessionId`; the generated report does not.

Pi saves the review prompt, model replies and usage, tool calls, requested diffs and other results, and validation errors as the review runs. Failed and cancelled attempts keep their partial transcript. These files can contain sensitive source code; they use Pi's normal session storage and permissions. With `--no-session`, no reviewer transcript is saved; worktree history and reports are still written.

Pi chooses the most recently written session for `--continue`. After a review, pi-review records a link in the working session without adding to its model context. This normally keeps the working conversation most recent. Pi can still select the transcript if file timestamps tie, there is no saved conversation yet, the review runs in a different directory, or Pi exits mid-review. Use `/resume` to choose the exact session.

Opening a transcript doesn't restart the review loop. Any follow-up uses normal Pi tools, not the restricted reviewer tools. Run a new review to recheck changes.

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

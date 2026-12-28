# Data and limits

What the reviewer can read, what is sent to providers and what is stored.

For file reviews, the provider also receives the complete files under review, the names of files skipped in folders, and the absolute paths of any outside the worktree. Each selected provider receives the absolute worktree path, target, pinned commit IDs, review scope, requirements and prior findings. It also receives requested Git results and committed source excerpts. Only review repositories you trust and are authorized to share with that provider.

At either pinned commit (default head), the reviewer can read files (`read_file`), search text with `grep` (POSIX extended regex by default, or `literal: true` for a substring), find files recursively by glob (`find`) and list a directory (`ls`). `grep`, `find` and `ls` accept a repository-relative path. Both `grep` modes support `ignoreCase: true`. `find` matches basenames unless the glob contains `/`, in which case it matches paths relative to the selected directory. Use simple globs like `*.ts` or `src/**/*.ts` (at most four stars, no braces or extglobs, explicit leading dots).

The reviewer uses a read-only `git` tool. The host fixes the range to the current review’s base and head, including in fix-only rounds. Paths are literal and repository-relative. No raw commands, flags or revisions are accepted.

- `changes`: list changed paths and their status, optionally filtered by path.
- `diff`: show the patch for the whole range or a path with 0–200 lines of context (default 3).
- `log`: list commit hashes and subjects in `base..head`, optionally filtered by path.
- `blame`: show up to 200 lines of a head file from a starting line (default 1). Blank hashes mark history boundaries. Author names and timestamps are omitted.

The reviewer records findings with `log_an_issue` and ends with `finish_review`. **Static review only:** the parent owns testing and integration. The extension itself runs local Git commands and is not a sandbox.

`changes` and `diff` return numbered pages. Each `diff` page shows how many changed paths still need a complete diff and lists up to five. The reviewer must request every changed path’s complete diff, either together or separately. If that is impossible, `finish_review` requires a separate `skippedDiffReason`. The host records the count, sample paths and reason as a coverage limit. Other limits cannot excuse missing diffs. A path-specific review of a rename must cover both paths. The host checks delivery, not comprehension.

Reviews of named files always send their full text. In code reviews, for both full and path-specific diffs, pi-review keeps the Git headers but replaces hunks with a notice for `.svg` files (case-insensitive) and any file reaching **1,000 added plus removed lines** or **64,000 patch characters** (including headers and requested context). This happens before pagination. The notice counts as diff delivery, not inspection. Changed paths and diff totals stay intact. The reviewer should use targeted pinned reads or searches for relevant content and report material gaps in `limits`.

Binary notices (including text marked `-diff`), submodule changes and possible encoding errors don't automatically make a review incomplete. The reviewer is asked to inspect the relevant content using the available tools and report material gaps. It leaves images, audio and other binaries it can’t decode to the main agent, naming them in `summary` as **Not decoded**. This doesn’t make the review incomplete or blocked, so check those files yourself.

The reviewer can correct up to five rejected tool calls per pass. A model context overflow, missing completion call or 60-turn limit fails the pass. Each reviewer process also stops after `timeLimitMinutes` (default 60, well above normal review times). Its findings are kept and the unfinished coverage is recorded as a limit, so the result is `incomplete`, or `changes_required` with blocking findings. It does not trigger the fallback. A second timeout on the same HEAD sets `blocked`. Reads and searches have size limits. Results are model judgments, not proof of full coverage.

`$(git rev-parse --absolute-git-dir)/pi-review/` contains private `history.json` and the current cycle's generated `comment.md`. Findings are checkpointed before the next request. In version-1 history, `findings` holds defects and `advisories` holds suggestions so older sessions never pass them back as defects. Both interfaces return defects and advisories in `findings`, in logging order. Inspect the final report for sensitive content before sharing. Nothing is posted automatically. The `.lock` directory excludes concurrent writers, including across Pi sessions. After a crash, verify no review is running before manually removing a stale lock. History is authoritative; a report after a crash or write failure may be stale. If the initial report cannot be written, the review does not start or consume an attempt. If the final report cannot be written, the attempt keeps its findings and reports the error without advancing the policy round.

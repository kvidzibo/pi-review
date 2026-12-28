# Review a report or plan

Check text files instead of code changes.

Run `/review file audit/report.md`, or ask Pi to review the file. `PATH` can also be a folder, such as `audit/`. Agents use `--file PATH` (repeatable) or `"files": ["audit/report.md"]`. The reviewer checks:

- **Claims:** references, numbers, quotes and described behavior against the repository at HEAD.
- **Assumptions:** stated and unstated ones the conclusions depend on, and whether evidence supports them.
- **Reasoning:** whether conclusions follow, and whether contrary evidence or better options were ignored.

Errors that could change a conclusion or action are blocking. Wording and other minor points are advisory. If a conclusion depends on something the reviewer can't check, such as a benchmark or web source, the review is `blocked`, and `incomplete` unless it also has blocking findings. Supply the evidence as another file and name it in `requirements`.

You don't need to commit the files. Ignored and untracked files work, as do files outside the worktree, which appear under `.pi-review/` in findings. Paths are relative to the review's `cwd`, which must be in a Git repository with at least one commit. A review covers up to 20 UTF-8 text files, 256 KiB in total. The reviewer must read them in full; large diffs aren't omitted.

A folder includes the text files in it and its subfolders:

- Git-ignored files inside are left out, so `node_modules` or `.env` aren't sent if ignored. If the folder itself is ignored, everything in it is included. `.gitignore` files also apply in folders outside a repository. A nested repository named directly follows its own rules.
- The summary lists files skipped because they are empty, symlinks or not UTF-8 text.
- A folder over the limits stops the review with an error. It is never reviewed in part.

Only these files are added to HEAD. Other uncommitted changes stay excluded. The snapshot adds unreferenced Git objects, which Git eventually removes, and leaves your index, files and refs unchanged. Every round covers the full files. Consecutive reviews of the same files or folder at the same HEAD share a cycle, separate from code reviews and other files. Adding or removing files in the folder doesn't restart it. `base` can't be combined with files.

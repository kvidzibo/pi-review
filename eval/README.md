# Review accuracy eval

Replays real reviews at pinned commits and scores the reviewer in this checkout against checked answers. It makes **paid model calls**, so it is not part of `npm test`, CI or the npm package.

```sh
npm ci --ignore-scripts
npm run eval -- --dry-run   # fetch commits and show the expected cost
npm run eval                # 3 runs per case, then print the scores
npm run eval -- --help
```

Requires Linux or macOS and `pi` on your PATH. It uses your normal Pi setup: signed-in providers, `review.json` and the pi-context preset. The model and thinking level are fixed for the whole eval, without adaptive switching or a fallback. Results and reviewer sessions are saved in `eval/results/`.

To judge a change, run the eval before and after it with the same cases and runs. Results vary between runs, so don't read much into a difference of one or two findings.

## Scores

| Column | Meaning |
| --- | --- |
| target | Defects the case exists for, found across its runs. A case can have more than one |
| all real | The same for every confirmed defect. Only blocking findings count |
| severity ok | Found defects with a severity the code supports |
| false blockers | Blocking findings confirmed to be wrong |
| unlabelled | Blocking findings nobody has checked yet. They count neither for nor against the reviewer |
| blocked ok | Runs that correctly did or didn't end as blocked |
| USD/run | List price, not what a subscription charges |

Failed reviews are listed separately and don't affect accuracy.

## Baseline

Recorded 2026-12-27 at `bf5d53a`, whose reviewer is the one on `main` at `3fcbd57`: Pi 1.12.0, `openai-codex/gpt-6.3-astra` medium, 3 runs per case. All 30 reviews finished, for $11.00 at list price. File reviews were added to `main` afterwards (`43bfa97`) and leave the code review instructions unchanged. The saved results are not in Git. They were given the input fingerprint that `--rescore` checks after the run.

| Case | target | all real | severity ok | false blockers | blocked ok | USD/run | s/run |
| --- | --- | --- | --- | --- | --- | --- | --- |
| missed-section-names | 1/3 | 16/24 | 15/16 | 0 | 3/3 | 0.32 | 63 |
| regression-claim-crash | 3/3 | 13/15 | 13/13 | 0 | 3/3 | 0.33 | 68 |
| incomplete-empty-claim | 3/3 | 15/18 | 15/15 | 0 | 3/3 | 0.38 | 88 |
| requirement-existing-defects | 4/6 | 6/12 | 6/6 | 1 | 3/3 | 0.43 | 78 |
| disputed-kitty-tab | – | 0/3 | – | 1 | 3/3 | 0.80 | 124 |
| clean-reviewer-override | – | – | – | 0 | 3/3 | 0.24 | 32 |
| clean-selection-fallback | – | – | – | 0 | 3/3 | 0.15 | 26 |
| clean-busy-poll | – | – | – | 0 | 3/3 | 0.15 | 34 |
| clean-round-summary | – | – | – | 0 | 3/3 | 0.28 | 54 |
| blocked-unreadable-media (private) | – | 3/3 | 3/3 | 0 | 3/3 | 0.58 | 63 |
| **Total** | **11/15** | **53/75** | **52/53** | **2** | **30/30** | **0.37** | **63** |

`clean-busy-poll` and `clean-round-summary` got one blocker in every run. Each is true but debatable, so it is labelled `arguable` and not scored. Labels added later change these totals, so rescore old results before comparing.

## Cases

`cases.json` holds the commits, the original requirements and earlier rounds, and the labels. `base` must be an ancestor of every earlier round and `head`. Commits must be reachable from a branch that will stay, such as a public `main`. They are also kept under named refs in `~/.cache/pi-review-eval.git`.

Cases from private repositories go in `cases.local.json`, which Git ignores. The unreadable-media case is one, so a fresh clone runs one case fewer.

## Checking a finding

After a run, check each unlabelled blocker against the code, ideally by reproducing it. An agent accepting it is not proof. Then add a label and score the saved results again for free:

```sh
npm run eval -- --rescore eval/results/<run>/results.json
```

- `real`: a defect the review should block on. List the severities the code supports.
- `false`: not a defect.
- `arguable`: true but debatable, so it isn't scored.

`match` is a case-insensitive pattern. Each finding gets one label: the first to match its title, or else its evidence. Put specific patterns first. `--rescore` prints which label each blocker got, so check that new wording landed on the right one. Test pattern changes against saved results, and run the scoring tests with `node --experimental-strip-types --test eval/*.test.ts`.

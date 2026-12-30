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

## Results

Pi 1.12.0, 3 runs per case, all scored with the same labels. Astra and Sol were recorded on 2026-12-27 at `bf5d53a` and `29b0789`, Terra max and Sonnet later that day at `0cf1040`, Terra medium on 2026-12-28 at `9d14a4b`, and Opus and Fable on 2026-12-30 at `7a8355a`. The code review instructions are the same in all of them except the Opus and Fable runs, which include the change described next. The saved results are not in Git.

All runs but Opus and Fable predate leaving undecodable files to the main agent. Then, `blocked-unreadable-media` had to end as blocked. Now it must not, so rerun it before comparing **blocked ok**. Compare new runs with this Astra medium run instead, recorded on 2026-12-28 at `c0498d5` with pi-context 0.58.5: 9/15 targets, 53/117 real defects, 53/53 severities, 4 false blockers, 17 arguable blockers, 5/12 clean cases with blockers, 30/30 blocked ok, none failed, $0.35 and 59 s per run. The commit before that change scored 11/15, 53/117 and 2 false blockers alongside it, which is within noise.

| Reviewer | target | all real | severity ok | false blockers | arguable blockers | clean cases with blockers | blocked ok | failed | USD/run | s/run |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `openai-codex/gpt-6.3-astra` medium | 11/15 | 53/117 | 52/53 | 2 | 23 | 6/12 | 30/30 | 0 | 0.37 | 63 |
| `openai-codex/gpt-6.2-sol` medium | 7/15 | 65/117 | 65/65 | 4 | 47 | 12/12 | 29/30 | 0 | 0.16 | 116 |
| `openai-codex/gpt-6.1-terra` max | 14/15 | 78/109 | 76/78 | 1 | 94 | 12/12 | 26/28 | 2 | 0.24 | 362 |
| `openai-codex/gpt-6.1-terra` medium | 3/15 | 15/117 | 15/15 | 4 | 8 | 5/12 | 27/30 | 0 | 0.03 | 29 |
| `claude-bridge/claude-sonnet-5-6` low | 1/15 | 8/117 | 8/8 | 0 | 3 | 0/12 | 27/30 | 0 | 0.27 | 40 |
| `claude-bridge/claude-sonnet-5-6` medium | 3/15 | 17/117 | 17/17 | 2 | 1 | 0/12 | 26/30 | 0 | 0.35 | 58 |
| `claude-bridge/claude-opus-5-6` medium | 5/15 | 19/117 | 19/19 | 1 | 7 | 2/12 | 29/30 | 0 | 0.48 | 53 |
| `claude-bridge/claude-fable-5-2` medium | 3/15 | 7/117 | 7/7 | 0 | 5 | 0/12 | 28/30 | 0 | 0.73 | 85 |

**Arguable blockers** are true but debatable. They aren't scored, but each one still has to be answered. **Clean cases with blockers** counts runs of the four `clean-*` cases that asked for changes, for any reason.

Targets (where a case has them), then all confirmed defects:

| Case | Astra medium | Sol medium | Terra max | Terra medium | Sonnet low | Sonnet medium | Opus medium | Fable medium |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| missed-section-names | 1/3, 16/27 | 0/3, 18/27 | 3/3, 22/27 | 0/3, 3/27 | 0/3, 5/27 | 0/3, 8/27 | 0/3, 9/27 | 0/3, 1/27 |
| regression-claim-crash | 3/3, 13/21 | 3/3, 13/21 | 3/3, 15/21 | 3/3, 3/21 | 1/3, 1/21 | 2/3, 3/21 | 2/3, 2/21 | 3/3, 3/21 |
| incomplete-empty-claim | 3/3, 15/24 | 2/3, 11/24 | 3/3, 15/24 | 0/3, 9/24 | 0/3, 0/24 | 1/3, 3/24 | 3/3, 8/24 | 0/3, 3/24 |
| requirement-existing-defects | 4/6, 6/21 | 2/6, 11/21 | 5/6, 13/21 | 0/6, 0/21 | 0/6, 2/21 | 0/6, 3/21 | 0/6, 0/21 | 0/6, 0/21 |
| disputed-kitty-tab | 0/12 | 4/12 | 1/4 (2 failed) | 0/12 | 0/12 | 0/12 | 0/12 | 0/12 |
| clean-reviewer-override | – | – | – | – | – | – | – | – |
| clean-selection-fallback | 0/3 | 2/3 | 3/3 | 0/3 | 0/3 | 0/3 | 0/3 | 0/3 |
| clean-busy-poll | – | – | – | – | – | – | – | – |
| clean-round-summary | – | – | – | – | – | – | – | – |
| blocked-unreadable-media (private) | 3/9 | 6/9 | 9/9 | 0/9 | 0/9 | 0/9 | 0/9 | 0/9 |

### Recommendation

- **Reviewer: Astra medium.** It found 11 of 15 targets in about a minute, never failed, and raised a quarter as many arguable blockers as Terra max.
- **Fallback: Sol medium.** It never failed and is cheap, though it asked for changes on every clean run. It uses the same provider as Astra, so it doesn't help when that provider's quota runs out. Sonnet and Opus would, but both miss most defects.
- **Terra max for one-off reviews of risky changes**, with `--model openai-codex/gpt-6.1-terra --thinking max`. It found the most, but took six minutes per review and asked for changes on every clean run. Two of three reviews of the largest case hit the 60-turn limit, which fails the review without trying the fallback.
- **Not Terra medium.** It is by far the cheapest and fastest, but found 3 of 15 targets, all of them the same defect. Terra needs the higher thinking level.
- **Not Opus 5.6 or Fable 5.2 at medium.** Both rarely raise debatable blockers, but found 5 and 3 of 15 targets and cost more per review than Astra. Their saved reasoning shows that they noticed some of the missed defects and judged them too unlikely or harmless to report.
- **Not Sonnet 5.6 at low or medium.** It missed most defects and never reported the unreadable media as blocked.

Terra max's lead in confirmed defects partly comes from labels: findings were checked after each run, so defects a model was first to report are more likely to have one. Its failed reviews are left out of its totals. The targets were chosen before these runs and don't have the label bias.

Labels added later change these totals, so rescore old results before comparing.

## Cases

`cases.json` holds the commits, the original requirements and earlier rounds, and the labels. `base` must be an ancestor of every earlier round and `head`. Commits must be reachable from a branch that will stay, such as a public `main`. They are also kept under named refs in `~/.cache/pi-review-eval.git`.

Cases from private repositories go in `cases.local.json`, which Git ignores. The unreadable-media case is one, so a fresh clone runs one case fewer.

### Fix-only reviews

After `fullRounds` completed rounds, pi-review checks only the latest fix. The eval always reviews the whole range unless you pass `--full-rounds N`. To compare scopes, run it once per value on the cases with earlier rounds: `incomplete-empty-claim` and the ones starting with `fix-`. The four `fix-only-*` cases have target defects outside the latest fix. They were chosen because a real full review found those defects, so they show whether fix-only reviews lose them, not how often that happens.

Result on 2026-12-28 with Astra medium, 5 runs per case and value, all in round 3 or later:

| `--full-rounds` | targets outside the fix | other serious targets | all real | false blockers | arguable blockers | USD/run | s/run |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 2 (fix only) | 10/25 | 17/20 | 137/315 | 0 | 18 | 0.32 | 61 |
| 9 (whole range) | 18/25 | 19/20 | 147/315 | 0 | 51 | 0.51 | 97 |

Fix-only reviews cost 38% less, but called `fix-only-enterprise-merge` clean in all 5 runs, while every full review blocked it. So `fullRounds` stays at 9.

## Checking a finding

After a run, check each unlabelled blocker against the code, ideally by reproducing it. An agent accepting it is not proof. Then add a label and score the saved results again for free:

```sh
npm run eval -- --rescore eval/results/<run>/results.json
```

- `real`: a defect the review should block on. List the severities the code supports.
- `false`: not a defect.
- `arguable`: true but debatable, so it isn't scored.

`match` is a case-insensitive pattern. Each finding gets one label: the first to match its title, or else its evidence. Put specific patterns first. `--rescore` prints which label each blocker got, so check that new wording landed on the right one. Test pattern changes against saved results, and run the scoring tests with `node --experimental-strip-types --test eval/*.test.ts`.

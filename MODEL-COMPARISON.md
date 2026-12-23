# Reviewer model comparison

**Snapshot: 2026-12-22 (UTC)** · [Artificial Analysis FrontierCode-AA 2.0](https://artificialanalysis.ai/evaluations/frontiercode-2-0)

FrontierCode measures how well a model **writes** changes that meet maintainers’ requirements. It does **not** measure how many bugs pi-review catches or how often it raises false alarms. Use this table to shortlist models, then compare their findings on familiar changes.

Each cell is **score (%) / average USD per benchmark task**, not the cost of a review. Higher scores are better. A dash (—) means no result was listed.

## OpenAI, Google and xAI

| Thinking | GPT-6.1 Terra | GPT-6.2 Sol | GPT-6 Luna | GPT-6.3 Astra | Gemini 4 Neon | Grok 4.7 |
|---|---:|---:|---:|---:|---:|---:|
| None | 33.4 / $0.425 | — | 1.6 / $0.144 | — | — | — |
| Low | 24.5 / $0.107 | 31.4 / $0.224 | 2.2 / $0.007 | 23.3 / $0.414 | 26.9 / $1.165 | 21.8 / $4.707 |
| Medium | 34.5 / $0.257 | 41.4 / $0.458 | 12.8 / $0.056 | 44.8 / $1.186 | 36.9 / $2.424 | — |
| High | 37.5 / $0.392 | 40.2 / $0.658 | 18.6 / $0.092 | 45.0 / $2.557 | 43.3 / $4.912 | 27.5 / $15.165 |
| Xhigh | 36.9 / $0.570 | 42.8 / $0.801 | 18.4 / $0.129 | 44.6 / $3.751 | 44.4 / $8.648 | 28.9 / $20.333 |
| Max | 42.1 / $1.293 | 44.4 / $1.298 | 25.2 / $0.224 | 48.4 / $7.781 | — | — |
| Persistent | — | — | — | 48.1 / $18.606 | — | — |

## Anthropic

| Thinking | Haiku 5.5 | Sonnet 5.5 | Sonnet 5.6 | Opus 5.5 | Opus 5.6 | Fable 5.2 |
|---|---:|---:|---:|---:|---:|---:|
| Low | 8.0 / $0.092 | 7.1 / $0.250 | 44.6 / $0.468 | 15.8 / $0.627 | 54.3 / $1.272 | 38.4 / $2.117 |
| Medium | 16.1 / $0.234 | 11.0 / $0.324 | 48.2 / $0.610 | 33.1 / $1.709 | 52.9 / $1.386 | 41.3 / $2.686 |
| High | 23.2 / $0.524 | 25.5 / $0.760 | 52.4 / $1.229 | 35.9 / $2.488 | 53.2 / $1.837 | 49.1 / $9.635 |
| Xhigh | 29.9 / $1.089 | 35.6 / $2.714 | 51.1 / $2.196 | 44.2 / $6.494 | 53.2 / $3.273 | 47.6 / $21.414 |
| Max | 34.9 / $2.118 | 41.9 / $11.558 | 48.9 / $5.224 | 46.9 / $13.489 | 50.9 / $13.648 | 48.8 / $43.374 |

## Choosing a reviewer

In `/pi-review`, open **Reviewer model & thinking** or **Fallback model & thinking**. Choose the model, then its thinking level. Effort labels differ across providers. **None** means non-reasoning. **Persistent** is a benchmark setting, not a selectable pi-review level. Artificial Analysis labels Sonnet, Opus and Fable runs “Default Fallback”.

## Updating this snapshot

Use the [FrontierCode-AA 2.0 chart data](https://artificialanalysis.ai/api/evaluations/frontiercode-2-0/models), not the overall Intelligence Index. Match each model version and effort. Multiply `score` by 100 and divide `evalCost.total` by 132 to get USD per task. Round scores to one decimal place and costs to $0.001. Update the date after verifying both tables.

The [methodology](https://artificialanalysis.ai/methodology/intelligence-benchmarking#frontiercode-2-0) covers 132 repository tasks with three attempts each. The score reflects tests and rubric checks, not the percentage of tasks solved.

# Reviewer process and models

How the reviewer runs, optional Pi Context presets, quota-based switching and fallback.

## Reviewer process and optional pi-context preset

Each attempt runs the host’s bundled `pi --print` in a fresh process. Standalone reviews disable extension discovery, project context files, skills, prompt templates, MCP and built-in tools. Pi in the worker calls the provider, handles retries, runs the reviewer tools and saves its own transcript. The parent checkpoints findings and accounts for usage. The reviewer must submit a valid `finish_review`; text or a successful process exit alone never counts. If it stops without calling a tool, the worker asks it to continue in the same session, within the shared five-correction limit.

The worker must be able to load the exact model, thinking level and credentials independently. It does not inherit session-only keys or provider registrations. A missing provider extension fails the review rather than silently routing to a built-in provider with the same name.

**Breaking upgrade:** Update [Pi Context](https://github.com/kvidzibo/pi-context) to 0.36.0 or later and update its consumers at the same time. Old reviewer assignments are ignored. Before reviewing, manually reselect your saved local preset in **/pi-review → Pi Context**.

**Optional presets:** Choose a saved local copy of a preset such as **Bundled · Reviewer**. Pi Review saves its exact name in `review.json` (for example, `"contextPreset": "Focused"`). Omitting `contextPreset` is the same as choosing **Default**: follow each model’s assignment, if any. Opening or cancelling the picker changes nothing.

**Custom review checks:** In Pi Context, customize **Bundled · Reviewer** and toggle checks under **Instructions → Reviewer**. Select the copy in Pi Review. A named, provider-only preset replaces the built-in review checks only when it filters extensions, carries the `replace-review-methodology` tag and reports an active `reviewer/` rule. **Default** and other presets keep the built-in checks. Pi Review always supplies the read-only and safety rules, pinned diff coverage, disposition and severity definitions, reporting and completion protocol.

Each attempt, including fallback, resolves the preset for its model and worktree. Without Pi Context or a model assignment, **Default** runs standalone. A locally saved non-Default name requires Pi Context 0.36.0+ and an exact match. If you rename or delete a preset, select another one before reviewing.

A filtered preset loads only its selected extensions alongside the reviewer. Other presets allow Pi’s normal extension discovery. Use trusted extensions only. If the plan fails or the worker cannot verify the same preset before the first model request, the review stops.

For a provider-only preset like **Bundled · Reviewer**, list any extension-backed providers in `review.json` via **Edit raw JSON**. Use an absolute path to each enabled user extension. Pi-context selects the matching provider for each attempt. Built-in providers need no entry.

```json
{
  "providerExtensions": ["claude-bridge=/absolute/path/to/pi-claude-bridge/index.ts"]
}
```

## Adaptive reviewer

In **/pi-review → Adaptive model**, select **Primary reviewer** and **Conserve quota with**, then turn on **Automatic switching**. Choose two different Claude Bridge models. The primary is the same reviewer as in **Reviewer model** and can follow the session. Changing either model here keeps your thinking and error fallback settings.

Switching is off by default. It affects manual and agent reviews, not your chat model. The quota-saving model defaults to Sonnet 5.6, including for existing settings without `adaptive.savingModel`. Example `review.json`:

```json
{
  "model": "claude-bridge/claude-opus-5-6",
  "adaptive": {
    "enabled": true,
    "savingModel": "claude-bridge/claude-sonnet-5-6",
    "switchAt": 15,
    "returnAt": 5
  }
}
```

Pi Review compares the percentage used with the percentage of time elapsed in Claude’s five-hour and weekly windows. With the defaults:

- If either window is at least **15 percentage points ahead**, the next review uses the quota-saving model. For example, after one hour (20% of five hours), 35% used triggers the switch.
- Return to the primary when **both** windows are at most **5 points ahead**. The gap prevents frequent switches. Use ←/→ to adjust whole points (`0 ≤ returnAt < switchAt ≤ 100`).

The running card and live details show the readings used for that decision. Finished reviews keep it in `history.json`, `/review history`, the expanded card and the review list, including after a fallback. The report leaves it out because it can be posted publicly. With switching enabled, Pi Review shares Claude Bridge readings from chat and review responses across sessions using the same Pi agent directory. Even the first review in a new session can switch. The local `review-usage-5h.json` and `review-usage-7d.json` files contain only utilization, reset time and receipt time. Use separate Pi agent directories for different Claude accounts.

Each window has its own short-lived `.json.lock` directory so a delayed writer cannot replace a newer reading. If a lock is unavailable, the session keeps its reading locally. After a crash, verify no session is writing before removing a leftover empty lock directory.

Readings expire at reset or after 30 minutes, whichever comes first. If neither window is fresh, Pi Review tries once to refresh Claude Code’s plan usage before choosing a reviewer. It uses the SDK bundled with Pi’s user-level npm installation of `pi-claude-bridge`, waits up to five seconds and sends no model prompt. There is no background polling.

If usage is still unavailable (including when the SDK doesn’t support the check), Pi Review uses the quota-saving model, Sonnet 5.6 by default. If that model isn’t registered, it uses the primary. The saved reason says whether the check timed out or Claude Code was not signed in; any other cause is only “Usage unavailable”. Each session applies the thresholds independently. One fresh window can trigger a switch; returning to the primary in that session requires both windows.

Pacing never changes an in-progress review. Both models use the reviewer’s thinking setting and share Claude quota. Keep a separate [fallback reviewer](#fallback-reviewer) for actual quota or availability errors. If the saving model is also the configured fallback, conserving quota reverses the order: the saving model goes first, with the primary as backup. Thinking levels still follow the reviewer and fallback roles.

## Fallback reviewer

The fallback model is off by default. Set it in `/pi-review` or use `fallbackModel` in `review.json`. Choose a different model, ideally one with a separate credit balance. Choose **Off** in the model picker to clear both fallback settings. This does not change Pi’s session model.

By default, the fallback follows the `reviewer` thinking setting (omit `fallbackThinking` in JSON). Choose `session` to follow Pi’s active level instead, or pin a level such as `low`. Pi adjusts the requested level separately for each model.

- On a recognized credit or quota error, or if the primary model is unavailable, pi-review switches immediately. If the provider says a smaller request is affordable, the next review still tries the primary. With fallback enabled, pi-review skips models that reported exhausted quota for the rest of this Pi session. Reload to try them again after topping up.
- For temporary provider errors such as throttling or outages, Pi retries the failed request using the worker’s `retry` settings. This applies with or without a fallback and to the backup itself. Cancellation, Git errors, context overflow and invalid review output do not trigger a switch.
- The backup starts **one fresh review** of the same pinned commits in the same round. It gets its own transcript and must inspect the diff itself. Only its findings count toward the verdict. Any interrupted findings stay in local history. The card and report show the switch; the result’s `model` names the final reviewer. If both fail, the result reports both errors.

Both attempts can incur charges. Only configure a fallback provider you trust with the same review data and tool access.

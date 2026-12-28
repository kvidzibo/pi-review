import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { getAgentDir, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { AdaptiveReviewer } from "../src/adaptive.ts";
import { worktree } from "../src/git.ts";
import { save } from "../src/history.ts";
import { launchOptions } from "../src/launch.ts";
import { parsePin } from "../src/models.ts";
import { review } from "../src/review.ts";
import { createReviewer } from "../src/reviewer.ts";
import type { Input, Run } from "../src/schema.ts";
import { readSettings } from "../src/settings.ts";
import type { Attempt, Case } from "./score.ts";

export interface Job { item: Case; cwd: string; branch: string; reviewer: NonNullable<Input["reviewer"]>; out: string; fullRounds?: number }

// Runs this checkout's reviewer inside a normal Pi process, so providers and the pi-context preset load as usual.
export default function evaluation(pi: ExtensionAPI) {
	pi.registerCommand("review-eval", {
		description: "Run one pi-review accuracy case",
		async handler(path, ctx) {
			const { item, cwd, branch, reviewer: forced, out, fullRounds = Infinity }: Job = JSON.parse(readFileSync(path.trim(), "utf8"));
			const attempt: Attempt = { case: item.id };
			let run: Run | undefined, toolCalls = 0;
			try {
				const { signal } = new AbortController();
				const agentDir = getAgentDir();
				const settings = readSettings(join(agentDir, "review.json"));
				const tree = await worktree(cwd, ".", signal);
				if (item.previous) {
					mkdirSync(tree.dir, { recursive: true, mode: 0o700 });
					save(tree.dir, item.previous.map(({ head, findings, limits = [] }, i): Run => ({
						branch, target: item.base, tip: item.base, mergeBase: item.base, base: item.base, head, cycle: 1, round: i + 1, scope: "full",
						model: forced.model, thinking: forced.thinking, requirements: item.requirements ?? "", status: "completed",
						outcome: findings.length ? "changes_required" : "incomplete", rereview: true, summary: "Reviewed the branch.",
						findings: findings.map((finding, n) => ({ ...finding, id: `R${i + 1}-F${n + 1}` })), limits, partial: limits.length > 0, durationMs: 0,
					})));
				}
				const launch = await launchOptions(pi.events, parsePin(forced.model), cwd, signal, settings.providerExtensions, settings.contextPreset);
				attempt.preset = launch.env.PI_CONTEXT_FINGERPRINT ?? "none";
				const { reviewer, model } = await createReviewer(pi.events, ctx, settings, cwd, () => {}, () => { toolCalls++; },
					new Set(), new AdaptiveReviewer(agentDir, () => false), signal, forced);
				// Labels cover the whole range, so later rounds narrow to the fix only when asked.
				await review(tree,
					{ base: item.base, requirements: item.requirements }, { ...settings, thinking: forced.thinking, fullRounds }, model, signal, reviewer, current => { run = current; });
			} catch (error) { attempt.error = String(error); }
			if (run?.reportFailed) attempt.error ??= run.summary;
			if (run) {
				// Keep what was paid for, even if saving the review's own history failed.
				const { status, outcome, scope, findings, limits, blocked, summary, sessionId, cost, durationMs } = run;
				Object.assign(attempt, { result: { status, outcome, scope, findings, limits, blocked, summary, sessionId }, usd: cost, durationMs, toolCalls });
			}
			writeFileSync(out, JSON.stringify(attempt));
		},
	});
}

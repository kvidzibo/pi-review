import { join } from "node:path";
import { getAgentDir, type ExtensionAPI, type ExtensionCommandContext, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Container, Text } from "@earendil-works/pi-tui";
import { Value } from "typebox/value";
import { AdaptiveReviewer } from "./adaptive.ts";
import { duration, label, reviewCard, toolCallCount } from "./card.ts";
import { disposition, findingCount, findingStats } from "./findings.ts";
import { diffSize, worktree } from "./git.ts";
import { describe, history, plain } from "./history.ts";
import { review } from "./review.ts";
import { bashInspection, createReviewer } from "./reviewer.ts";
import { cardResult, progress, result, reviewArgs, sessionReview, type CardResult, type Input, type Progress, type Result, type Run } from "./schema.ts";
import { openSettings, readSettings } from "./settings.ts";
import { ReviewStatus } from "./status.ts";
import { historyNotice, notice, reviewNotice, showRecap, taskSummary, type ReviewGroup } from "./summary.ts";
export { parseSettings } from "./settings.ts";

export default function piReview(pi: ExtensionAPI) {
	if (process.env.PI_REVIEW_WORKER || process.env.PI_DELEGATE_CHILD === "1" || process.env.PI_REVIEW_WRAPPER_ACTIVE === "1") return;
	const agentDir = getAgentDir();
	const config = join(agentDir, "review.json");
	const discovering = new Set<AbortController>();
	const active = new Map<string, { controller: AbortController; checkpoint: () => void }>();
	const exhausted = new Set<string>();
	const adaptive = new AdaptiveReviewer(agentDir, () => !!readSettings(config).adaptive?.enabled);
	pi.on("after_provider_response", (event, ctx) => {
		if (ctx.model?.provider === "claude-bridge") adaptive.observe(event);
	});
	const status = new ReviewStatus();
	const settingsMenu = (ctx: ExtensionCommandContext) => openSettings(ctx, config, settings => status.configure(ctx, settings), pi.events);
	const lifetime = new AbortController();
	const pending = new Map<string, ReviewGroup>();
	let latest: ReviewGroup[] = [];
	pi.on("session_start", (_event, ctx) => {
		if (ctx.mode !== "tui") return;
		// A fork can inherit entries from a different session. Within this session,
		// count all work, including reviews on other branches of the conversation.
		const parentId = ctx.sessionManager.getSessionId();
		const finished = ctx.sessionManager.getEntries().flatMap(entry =>
			entry.type === "custom" && entry.customType === "pi-review" && Value.Check(sessionReview, entry.data) &&
			entry.data.parentId === parentId ? [entry.data] : []);
		if (!finished.length) return;
		let settings;
		try { settings = readSettings(config); }
		catch (error) { ctx.ui.notify(plain(String(error)), "error"); }
		status.restore(ctx, finished, settings ?? {});
	});
	pi.on("session_shutdown", event => {
		lifetime.abort();
		// Record interrupted attempts while Pi still points at the outgoing session.
		// Their async cleanup can finish after the extension has been replaced.
		for (const attempt of active.values()) attempt.checkpoint();
		// On quit Pi can leave the last footer in the terminal transcript.
		// Deleting its Kitty placements would blank the printed verdict.
		if (event.reason !== "quit") status.clear();
		pending.clear();
		latest = [];
	});
	// agent_end can precede retries and queued follow-ups. Only notify once Pi is idle.
	pi.on("agent_settled", (_event, ctx) => {
		if (!pending.size) return;
		latest = [...pending.values()];
		pending.clear();
		if (ctx.mode !== "tui") return;
		try {
			const message = taskSummary(latest, readSettings(config).taskSummary, ctx.ui.theme, process.stdout.rows);
			if (message) ctx.ui.notify(message);
		} catch (error) { ctx.ui.notify(plain(String(error)), "error"); }
	});

	async function start(ctx: ExtensionContext, args: Input, signal: AbortSignal | undefined,
		update: (line: string, details?: Progress) => void, tool?: { bash: ReturnType<typeof bashInspection> }) {
		const settings = readSettings(config);
		if (ctx.mode === "tui") status.configure(ctx, settings);
		const started = performance.now();
		const controller = new AbortController();
		const cancel = AbortSignal.any([lifetime.signal, controller.signal, ...(signal ? [signal] : [])]);
		discovering.add(controller);
		let tree;
		try {
			tree = await worktree(ctx.cwd, args.cwd, cancel);
			cancel.throwIfAborted();
		} finally { discovering.delete(controller); }
		if (active.has(tree.dir)) throw new Error("Review already in progress in this worktree.");
		let toolCalls = 0;
		let pace: Progress["pace"];
		// Terminal rounds match finding IDs. The model still sees the policy round.
		let attempt: number;
		let current: Run | undefined;
		let size: Progress["diffSize"];
		let shown: Result | undefined;
		let failedDuration: number | undefined;
		let display: ReturnType<ReviewStatus["start"]> | undefined;
		const interrupted = (run: Run, status: "failed" | "cancelled", summary: string): Result => ({
			base: run.base, head: run.head, scope: run.scope, model: run.model, findings: run.findings,
			limits: run.limits, fallback: run.fallback, sessionId: run.sessionId, round: attempt,
			report: "", status, outcome: "failed", blocked: false, rereview: true, summary,
		});
		const saveAttempt = (result: CardResult, durationMs: number) => {
			// Keep the child link and write the working session last for --continue.
			pi.appendEntry("pi-review", { sessionId: result.sessionId, parentId: ctx.sessionManager.getSessionId(),
				cwd: tree.cwd, durationMs, attempt, result, ...(display && { diffSize: size ?? null }) });
		};
		active.set(tree.dir, { controller, checkpoint() {
			if (!current) return;
			const result = interrupted(current, "cancelled", "Review cancelled by session shutdown.");
			saveAttempt(structuredClone({ ...result, thinking: current.thinking }), performance.now() - started);
		} });
		const refresh = () => {
			if (cancel.aborted) return;
			const elapsed = duration(performance.now() - started, true);
			if (!current) return update(`Starting review · ${elapsed} elapsed`);
			const { scope, head, findings, model, thinking, fallback } = current;
			const round = ctx.mode === "tui" ? attempt : current.round;
			const stats = findingStats(findings);
			const line = `Reviewing round ${round} · ${scope} · ${toolCallCount(toolCalls)} · ${findingCount(stats)}`;
			const target = `${head.slice(0, 10)} · ${plain(model)}` + (fallback ? ` (fallback: ${fallback.reason})` : "");
			if (ctx.mode !== "tui") return update(`${line} · ${target}`);
			const progress: Progress = { status: "running", round, scope, head, model, thinking, ...stats, toolCalls, elapsed,
				...(fallback ? { fallback } : pace && { pace }) };
			if (size !== undefined) progress.diffSize = size;
			display?.({ ...progress, findings });
			update(`${line} · ${elapsed} elapsed · ${target}`, progress);
		};
		const timer = ctx.mode === "tui" ? setInterval(refresh, 1000).unref() : undefined;
		try {
			const selected = await createReviewer(pi.events, ctx, settings, tree.sessionCwd, message => {
				pi.appendUsage({ kind: "review", model: message.model, provider: message.provider, usage: message.usage });
			}, () => {
				toolCalls++;
				refresh();
			}, exhausted, adaptive, cancel, tool?.bash, args.reviewer);
			cancel.throwIfAborted();
			pace = selected.pace;
			const { reviewer, thinking, model } = selected;
			const r = await review(tree, args, { ...settings, thinking }, model, cancel, reviewer, (run, number) => {
				current = run;
				attempt = number;
				if (ctx.mode === "tui" && !display) {
					display = status.start(ctx, tree.cwd);
					// Count the pinned range once, without delaying the reviewer or recounting on fallback.
					void diffSize(tree.cwd, run.base, run.head, cancel).then(value => { size = value; });
				}
				refresh();
			});
			shown = ctx.mode === "tui" ? { ...r, round: attempt! } : r;
			return { r, shown, thinking: current!.thinking, durationMs: performance.now() - started };
		} catch (error) {
			// A persistence error after the first progress update still consumed a visible round.
			failedDuration = performance.now() - started;
			if (current) shown = interrupted(current, "failed", plain(String(error)));
			throw error;
		} finally {
			clearInterval(timer);
			controller.abort();
			active.delete(tree.dir);
			if (current && shown && !lifetime.signal.aborted) {
				const durationMs = failedDuration ?? current.durationMs;
				if (tool && ctx.mode === "tui") {
					const key = `${tree.cwd}:${current.cycle}`;
					const group = pending.get(key) ?? { cwd: tree.cwd, target: current.target, rounds: [] };
					group.rounds.push({ r: shown, durationMs });
					pending.set(key, group);
				}
				// The status can outlive comment.md, which is replaced on the next attempt.
				const result = { ...shown, thinking: current.thinking, report: "" };
				display?.(result, durationMs, size ?? null);
				saveAttempt(result, durationMs);
			}
		}
	}

	pi.registerTool<typeof reviewArgs.parameters, CardResult | Progress | undefined, { header?: Text }>({
		name: "review", label: "Review", parameters: reviewArgs.parameters, outputSchema: result,
		exposure: "model-only", executionMode: "sequential",
		reachesTools: () => ["bash"],
		description: "Review commits against base (previous target or default branch).",
		promptSnippet: "Independent static Git review.",
		promptGuidelines: [
			"Set review.reviewer only if the user directly requests both model (provider/id) and thinking.",
			"Give review requirements, not approval requests. Fix even low blocking findings. Advisories are optional, even on clean. If rereview=true, retry after fixes or unblocking. If rereview=false, verify fixes locally; don't re-review. Report blockers, limits, failures. Never loop or retry while blocked.",
		],
		async execute(_id, args, signal, update, ctx) {
			reviewArgs.validate(args);
			const { r, shown, thinking } = await start(ctx, args, signal,
				(line, details) => update?.({ content: [{ type: "text", text: line }], details }),
				{ bash: bashInspection(ctx) });
			return { content: [{ type: "text", text: JSON.stringify(r) }], details: { ...shown, thinking }, structuredContent: r, isError: r.status !== "completed" };
		},
		renderShell: "self",
		renderCall(args, theme, context) {
			if (!context.isPartial) return new Container();
			const cwd = typeof args.cwd === "string" ? `  ${plain(args.cwd)}` : "";
			const header = context.state.header ??= new Text("", 0, 0, line => theme.bg("toolPendingBg", line));
			header.setPaddingX(context.outputPad);
			header.setText(label(theme) + cwd);
			return header;
		},
		renderResult(output, { expanded, isPartial }, theme, context) {
			const cwd = typeof context.args?.cwd === "string" ? context.args.cwd : undefined;
			if (Value.Check(isPartial ? progress : cardResult, output.details)) {
				// Keep the call header during Git setup, until the card can replace it.
				if (isPartial) context.state.header?.setText("");
				return reviewCard(output.details, theme, {
					expanded, cwd, outputPad: context.outputPad, key: context.keyText("app.tools.expand"), durationMs: context.durationMs,
				});
			}
			const first = output.content[0];
			const message = first?.type === "text" ? plain(first.text) : "";
			const elapsed = context.durationMs === undefined ? "" : ` · ${duration(context.durationMs)}`;
			const title = isPartial ? "" : `${label(theme)}${cwd ? `  ${plain(cwd)}` : ""}${elapsed}\n`;
			return new Text(title + theme.fg(context.isError ? "error" : "toolOutput", message), context.outputPad, isPartial ? 0 : 1,
				line => theme.bg(context.isError ? "toolErrorBg" : "toolPendingBg", line));
		},
	});
	pi.registerCommand("pi-review", {
		description: "View the latest review summary or change pi-review settings",
		handler: (_args, ctx) => settingsMenu(ctx),
	});
	pi.registerCommand("review", {
		description: "Review committed changes: /review [base | recap | history | settings | stop]",
		async handler(args, ctx) {
			const action = args.trim();
			try {
				if (action === "stop") {
					const reviews = [...discovering, ...Array.from(active.values(), review => review.controller)];
					if (reviews.length > 1) throw new Error("Multiple active reviews. Cancel the relevant tool call.");
					reviews[0]?.abort();
					ctx.ui.notify(reviews.length ? "Cancelling review…" : "No active review.");
				} else if (action === "settings") {
					await settingsMenu(ctx);
				} else if (action === "recap") {
					if (!latest.length) return ctx.ui.notify("No completed review task in this session.");
					await showRecap(ctx, latest);
				} else if (action === "history") {
					const runs = history((await worktree(ctx.cwd)).dir).reverse();
					if (!runs.length) return ctx.ui.notify("No reviews in this worktree.");
					if (ctx.mode === "tui") return ctx.ui.notify(historyNotice(runs, ctx.ui.theme));
					const rows = runs.flatMap(r => [plain(describe(r)),
						...(r.sessionId ? [`  pi --session ${r.sessionId}`] : []),
						...r.findings.map(f => `  ${plain(f.id)} ${disposition(f)} ${f.severity} ${plain(f.title)}${f.resolution ? ` — ${plain(f.resolution)}` : ""}`)]);
					ctx.ui.notify(rows.join("\n"));
				} else {
					const statusKey = ctx.mode === "tui" ? "pi-review-starting" : "pi-review";
					let textStatus = false;
					try {
						const { shown, durationMs, thinking } = await start(ctx, { base: action || undefined }, undefined, (line, progress) => {
							// Keep the text status for Git setup and non-TUI clients only.
							if (!progress || textStatus) ctx.ui.setStatus(statusKey, progress ? undefined : ctx.mode === "tui" ? status.starting(line) : line);
							textStatus = !progress;
						});
						const message = ctx.mode === "tui"
							? notice(reviewCard({ ...shown, thinking }, ctx.ui.theme, { durationMs, expanded: true, outputPad: 1, key: "" }))
							: reviewNotice(shown, durationMs);
						// Pi prefixes errors with "Error: "; start the full-width card on its own line.
						const failed = shown.status !== "completed";
						ctx.ui.notify(failed && ctx.mode === "tui" ? "\n" + message : message, failed ? "error" : "info");
					} finally { if (textStatus) ctx.ui.setStatus(statusKey, undefined); }
				}
			} catch (error) { ctx.ui.notify(plain(error instanceof Error ? error.message : String(error)), "error"); }
		},
	});
}

import { randomUUID } from "node:crypto";
import { join, resolve } from "node:path";
import { getAgentDir, type EntryRenderer, type ExtensionAPI, type ExtensionCommandContext, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Value } from "typebox/value";
import { AdaptiveReviewer } from "./adaptive.ts";
import { duration, reviewCard, toolCallCount } from "./card.ts";
import { registerCli } from "./cli.ts";
import { disposition, findingCount, findingStats } from "./findings.ts";
import { diffSize, uncommitted, worktree } from "./git.ts";
import { describe, history, plain } from "./history.ts";
import { logRun } from "./log.mjs";
import { review, reviewsFiles } from "./review.ts";
import { createReviewer } from "./reviewer.ts";
import { defaults, sessionReview, type CardResult, type Input, type Progress, type Result, type Run, type SessionReview, type Settings } from "./schema.ts";
import { openSettings, readSettings } from "./settings.ts";
import { ReviewStatus } from "./status.ts";
import { historyNotice, reviewGroups, reviewNotice, showRecap, taskSummary } from "./summary.ts";
import { registerReviewTool } from "./tool.ts";
export { parseSettings } from "./settings.ts";

// Agent tool calls render their own card. No reply follows a manual review, so always show its result in full.
export const renderEntry: EntryRenderer = ({ data }, options, theme) => {
	if (!Value.Check(sessionReview, data) || !data.cli && !data.manual) return;
	return reviewCard({ ...data.result, diffSize: data.diffSize }, theme, { expanded: options.expanded || !!data.manual, outputPad: 1,
		key: data.manual ? "" : options.keyText("app.tools.expand"), durationMs: data.durationMs, cwd: data.cwd });
};

export default function piReview(pi: ExtensionAPI) {
	// Reviews belong to the parent. Pi Child marks its workers with a depth, pi-delegate with its own flag.
	if (process.env.PI_REVIEW_WORKER || Number(process.env.PI_SUBAGENT_DEPTH) >= 1 || process.env.PI_DELEGATE_CHILD === "1" || process.env.PI_REVIEW_WRAPPER_ACTIVE === "1") return;
	// Bind the prompt, preview and tool registry together for this extension lifetime.
	const agentDir = getAgentDir();
	let agentInterface = defaults.agentInterface;
	try { agentInterface = readSettings(join(agentDir, "review.json")).agentInterface; }
	catch { /* Keep /pi-review available to repair invalid settings. Reviews still validate before running. */ }
	const run = registerReviews(pi, agentInterface, agentDir);
	if (agentInterface === "tools") registerReviewTool(pi, run);
	else registerCli(pi, run);
	pi.registerEntryRenderer("pi-review", renderEntry);
}

export function registerReviews(pi: ExtensionAPI, agentInterface = defaults.agentInterface, agentDir = getAgentDir()) {
	const config = join(agentDir, "review.json");
	const discovering = new Set<AbortController>();
	const active = new Map<string, { controller: AbortController; checkpoint: () => void }>();
	const running = new Set<Promise<unknown>>();
	const exhausted = new Set<string>();
	const adaptive = new AdaptiveReviewer(agentDir, () => !!readSettings(config).adaptive?.enabled);
	pi.on("after_provider_response", (event, ctx) => {
		if (ctx.model?.provider === "claude-bridge") adaptive.observe(event);
	});
	const status = new ReviewStatus();
	const settingsMenu = (ctx: ExtensionCommandContext) => openSettings(ctx, config, settings => status.configure(ctx, settings), pi.events, agentInterface);
	const lifetime = new AbortController();
	let task: string = randomUUID();
	let pending: SessionReview[] = [];
	// In session entry order, so /review recap is the same after a reload.
	let finished: SessionReview[] = [];
	let manual: AbortController | undefined;
	pi.on("session_start", (_event, ctx) => {
		if (ctx.mode !== "tui") return;
		// A fork can inherit entries from a different session. Within this session,
		// count all work, including reviews on other branches of the conversation.
		const parentId = ctx.sessionManager.getSessionId();
		const saved = ctx.sessionManager.getEntries().flatMap(entry =>
			entry.type === "custom" && entry.customType === "pi-review" && Value.Check(sessionReview, entry.data) &&
			entry.data.parentId === parentId ? [entry.data] : []);
		finished = saved.filter(review => review.task);
		if (!saved.length) return;
		let settings;
		try { settings = readSettings(config); }
		catch (error) { ctx.ui.notify(plain(String(error)), "error"); }
		status.restore(ctx, saved, settings ?? {});
	});
	pi.on("session_shutdown", async event => {
		lifetime.abort();
		try {
			// Record interrupted attempts while Pi still points at the outgoing session.
			for (const attempt of active.values()) attempt.checkpoint();
			// On quit Pi can leave the last footer in the terminal transcript.
			// Deleting its Kitty placements would blank the printed verdict.
			if (event.reason !== "quit") status.clear();
			pending = [];
			finished = [];
		} finally {
			// Pi exits once this handler settles. Let cancelled reviews save their history and release the lock first.
			await Promise.allSettled(running);
		}
	});
	// agent_end can precede retries and queued follow-ups. Only notify once Pi is idle.
	pi.on("agent_settled", (_event, ctx) => {
		if (!pending.length) return;
		const groups = reviewGroups(pending);
		pending = [];
		task = randomUUID();
		if (ctx.mode !== "tui") return;
		try {
			const message = taskSummary(groups, readSettings(config).taskSummary, ctx.ui.theme, process.stdout.rows);
			if (message) ctx.ui.notify(message);
		} catch (error) { ctx.ui.notify(plain(String(error)), "error"); }
	});

	// Worktree history is deleted with its worktree and omits reviews rejected during setup.
	async function start(ctx: ExtensionContext, args: Input, signal: AbortSignal | undefined,
		update: (line: string, details?: Progress) => void, via?: Settings["agentInterface"]) {
		const id = randomUUID();
		const started = performance.now();
		const failure = logRun({ event: "start", id, pid: process.pid, via: via ?? "command", parentId: ctx.sessionManager.getSessionId(),
			cwd: resolve(ctx.cwd, args.cwd ?? "."), base: args.base, files: args.files, reviewer: args.reviewer });
		if (failure && ctx.hasUI) ctx.ui.notify(plain(`Could not write the review log: ${failure.message}`), "warning");
		let run: Run | undefined, attempt: number | undefined;
		const end = (error?: unknown) => {
			const aborted = error instanceof Error && error.name === "AbortError";
			logRun({ event: "end", id, durationMs: Math.round(performance.now() - started),
				...(run && { attempt, round: run.round, scope: run.scope, target: run.target, base: run.base, head: run.head,
					model: run.model, thinking: run.thinking, fallback: run.fallback, sessionId: run.sessionId, cost: run.cost,
					outcome: run.outcome, blocked: run.blocked, rereview: run.rereview, ...findingStats(run.findings), limits: run.limits.length }),
				// A failed final save happens after the run was marked completed.
				...(run && error !== undefined && { outcome: "failed", blocked: false, rereview: true }),
				status: error === undefined ? run?.status : aborted ? "cancelled" : run ? "failed" : "rejected",
				error: error !== undefined ? plain(String(error)) : run?.status === "completed" ? undefined : run?.summary });
		};
		const work = execute(ctx, args, signal, update, via, (current, number) => { run = current; attempt = number; });
		running.add(work);
		try {
			const output = await work;
			end();
			return output;
		} catch (error) {
			end(error);
			throw error;
		} finally { running.delete(work); }
	}

	// An agent that starts a review beside its own commit would pay for a review of the old code.
	async function requireCommitted(cwd: string, signal: AbortSignal) {
		const changed = await uncommitted(cwd, signal).catch(() => []); // review() warns if the check fails.
		if (changed.length) throw new Error(`Not reviewed: ${changed.length} tracked ${changed.length > 1 ? "files have" : "file has"} uncommitted changes, such as ${changed[0].slice(-200)}. ` +
			"Commit your changes first. Once the commit succeeds, run the review alone. If the changes aren't yours, leave them and ask the user to run /review.");
	}

	async function execute(ctx: ExtensionContext, args: Input, signal: AbortSignal | undefined,
		update: (line: string, details?: Progress) => void, via: Settings["agentInterface"] | undefined, onRun: (run: Run, attempt: number) => void) {
		const settings = readSettings(config);
		if (ctx.mode === "tui") status.configure(ctx, settings);
		const started = performance.now();
		const controller = new AbortController();
		const cancel = AbortSignal.any([lifetime.signal, controller.signal, ...(signal ? [signal] : [])]);
		const agentCommits = via && !args.files;
		discovering.add(controller);
		let tree;
		try {
			tree = await worktree(ctx.cwd, args.cwd, cancel);
			if (agentCommits) await requireCommitted(tree.cwd, cancel);
			cancel.throwIfAborted();
		} finally { discovering.delete(controller); }
		if (active.has(tree.dir)) throw new Error("Review already in progress in this worktree.");
		let toolCalls = 0;
		// Terminal rounds match finding IDs. The model still sees the policy round.
		let attempt: number;
		let current: Run | undefined;
		let size: Progress["diffSize"];
		let shown: Result | undefined;
		let failedDuration: number | undefined;
		let display: ReturnType<ReviewStatus["start"]> | undefined;
		const card = (result: Result, run: Run): CardResult => ({
			...result, thinking: run.thinking, ...(run.cost !== undefined && { cost: run.cost }), ...(run.pace && { pace: run.pace }),
		});
		const interrupted = (run: Run, status: "failed" | "cancelled", summary: string): Result => ({
			base: run.base, head: run.head, scope: run.scope, model: run.model, findings: run.findings,
			limits: run.limits, ...(run.warnings && { warnings: run.warnings }), fallback: run.fallback, sessionId: run.sessionId, round: attempt,
			report: "", status, outcome: "failed", blocked: false, rereview: true, summary,
		});
		const saveAttempt = (result: CardResult, durationMs: number) => {
			// Consecutive manual rounds of one cycle belong together.
			const last = finished.at(-1);
			const continues = last?.manual && last.cwd === tree.cwd && last.task?.cycle === current?.cycle;
			const review: SessionReview = { parentId: ctx.sessionManager.getSessionId(),
				cwd: tree.cwd, durationMs, attempt, result, ...(via === "cli" && { cli: true }), ...(!via && { manual: true }),
				...(display && current && { diffSize: size ?? null, task: {
					id: via ? task : continues && last.task ? last.task.id : randomUUID(), cycle: current.cycle, target: current.target,
					...(reviewsFiles(current) && { files: current.branch }),
				} }) };
			// Keep the child link and write the working session last for --continue.
			pi.appendEntry("pi-review", { sessionId: result.sessionId, ...review });
			return review;
		};
		active.set(tree.dir, { controller, checkpoint() {
			if (!current) return;
			const result = interrupted(current, "cancelled", "Review cancelled by session shutdown.");
			saveAttempt(structuredClone(card(result, current)), performance.now() - started);
		} });
		const refresh = () => {
			if (cancel.aborted) return;
			const elapsed = duration(performance.now() - started, true);
			if (!current) return update(`Starting review · ${elapsed} elapsed`);
			const { scope, head, findings, model, thinking, fallback, pace } = current;
			const round = ctx.mode === "tui" ? attempt : current.round;
			const stats = findingStats(findings);
			const line = `Reviewing round ${round} · ${scope} · ${toolCallCount(toolCalls)} · ${findingCount(stats)}`;
			const target = `${head.slice(0, 10)} · ${plain(model)}` + (fallback ? ` (fallback: ${fallback.reason})` : "");
			if (ctx.mode !== "tui") return update(`${line} · ${target}`);
			const progress: Progress = { status: "running", round, scope, head, model, thinking, ...stats, toolCalls, elapsed,
				...(fallback ? { fallback } : pace && { pace }) };
			if (current.cost !== undefined) progress.cost = current.cost;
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
			}, exhausted, adaptive, cancel, args.reviewer);
			// Choosing the model can take seconds, enough for an edit to land.
			if (agentCommits) await requireCommitted(tree.cwd, cancel);
			cancel.throwIfAborted();
			const { reviewer, thinking, model, pace } = selected;
			const r = await review(tree, args, { ...settings, thinking }, model, cancel, reviewer, (run, number) => {
				current = run;
				attempt = number;
				onRun(run, number);
				if (ctx.mode === "tui" && !display) {
					display = status.start(ctx, tree.cwd);
					// Count the pinned range once, without delaying the reviewer or recounting on fallback.
					void diffSize(tree.cwd, run.base, run.head, cancel).then(value => { size = value; });
				}
				refresh();
			}, pace);
			shown = ctx.mode === "tui" ? { ...r, round: attempt! } : r;
			return { result: r, details: { ...card(shown, current!), ...(display && { diffSize: size ?? null }) }, durationMs: performance.now() - started };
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
				// The status can outlive comment.md, which is replaced on the next attempt.
				const result = card({ ...shown, report: "" }, current);
				display?.(result, durationMs, size ?? null);
				// A manual card is the only place that shows the report path.
				const review = saveAttempt(via ? result : { ...result, report: shown.report }, durationMs);
				if (review.task) {
					finished.push(review);
					if (via) pending.push(review);
				}
			}
		}
	}

	async function manualReview(ctx: ExtensionCommandContext, action: string, signal?: AbortSignal) {
		const file = /^file\s+(.+)$/s.exec(action)?.[1];
		const statusKey = ctx.mode === "tui" ? "pi-review-starting" : "pi-review";
		let textStatus = false;
		try {
			const { details, durationMs } = await start(ctx, file ? { files: [file] } : { base: action || undefined }, signal, (line, progress) => {
				// Keep the text status for Git setup and non-TUI clients only.
				if (!progress || textStatus) ctx.ui.setStatus(statusKey, progress ? undefined : ctx.mode === "tui" ? status.starting(line) : line);
				textStatus = !progress;
			});
			// Pi's terminal shows the saved session entry. A notification would be replaced by the next one.
			if (ctx.mode !== "tui") ctx.ui.notify(reviewNotice(details, durationMs), details.status === "completed" ? "info" : "error");
		} finally { if (textStatus) ctx.ui.setStatus(statusKey, undefined); }
	}

	pi.registerCommand("pi-review", {
		description: "View the latest review summary or change pi-review settings",
		handler: (_args, ctx) => settingsMenu(ctx),
	});
	pi.registerCommand("review", {
		description: "Review committed changes or a report, file or folder: /review [base | file PATH | recap | history | settings | stop]",
		async handler(args, ctx) {
			const action = args.trim();
			const report = (error: unknown) => ctx.ui.notify(plain(error instanceof Error ? error.message : String(error)), "error");
			try {
				if (action === "stop" && manual) {
					// Agent reviews can be cancelled with their tool call. A manual one has only this command.
					manual.abort();
					ctx.ui.notify("Cancelling review…");
				} else if (action === "stop") {
					const reviews = [...discovering, ...Array.from(active.values(), review => review.controller)];
					if (reviews.length > 1) throw new Error("Multiple active reviews. Cancel the relevant tool call.");
					reviews[0]?.abort();
					ctx.ui.notify(reviews.length ? "Cancelling review…" : "No active review.");
				} else if (action === "settings") {
					await settingsMenu(ctx);
				} else if (action === "recap") {
					const last = finished.at(-1)?.task?.id;
					if (!last) return ctx.ui.notify("No completed review task in this session.");
					await showRecap(ctx, reviewGroups(finished.filter(review => review.task?.id === last)));
				} else if (action === "history") {
					const runs = history((await worktree(ctx.cwd)).dir).reverse();
					if (!runs.length) return ctx.ui.notify("No reviews in this worktree.");
					if (ctx.mode === "tui") return ctx.ui.notify(historyNotice(runs, ctx.ui.theme));
					const rows = runs.flatMap(r => [plain(describe(r)),
						...(r.pace ? [`  ${plain([r.pace.usage, r.pace.reason].filter(Boolean).join(" · "))}`] : []),
						...(r.sessionId ? [`  pi --session ${r.sessionId}`] : []),
						...r.findings.map(f => `  ${plain(f.id)} ${disposition(f)} ${f.severity} ${plain(f.title)}${f.resolution ? ` — ${plain(f.resolution)}` : ""}`)]);
					ctx.ui.notify(rows.join("\n"));
				} else if (ctx.mode !== "tui") {
					await manualReview(ctx, action);
				} else {
					if (manual) throw new Error("Review already in progress. Use /review stop to cancel it.");
					const controller = manual = new AbortController();
					// Pi's terminal holds typed input, including /review stop, until this handler returns.
					void manualReview(ctx, action, controller.signal).catch(error => {
						// Pi rejects any use of the context once its session is replaced.
						if (lifetime.signal.aborted) return;
						// Stopped during Git discovery, before there was a result to show.
						if (error instanceof Error && error.name === "AbortError") ctx.ui.notify("Review cancelled.");
						else report(error);
					}).finally(() => { manual = undefined; });
				}
			} catch (error) { report(error); }
		},
	});

	return (ctx: ExtensionContext, args: Input, signal?: AbortSignal, update: (line: string, details?: Progress) => void = () => {}) =>
		start(ctx, args, signal, update, agentInterface);
}

import { randomUUID } from "node:crypto";
import { join, resolve } from "node:path";
import { getAgentDir, type EntryRenderer, type ExtensionAPI, type ExtensionCommandContext, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Value } from "typebox/value";
import { AdaptiveReviewer } from "./adaptive.ts";
import { duration, reviewCard, toolCallCount } from "./card.ts";
import { registerCli } from "./cli.ts";
import { findingCount, findingStats } from "./findings.ts";
import { diffSize, git, uncommitted, worktree } from "./git.ts";
import { plain } from "./history.ts";
import { logRun } from "./log.mjs";
import { showLive } from "./overview.ts";
import { review, reviewedFiles, reviewsFiles } from "./review.ts";
import { createReviewer } from "./reviewer.ts";
import { defaults, sessionRecap, sessionReview, sessionSince, type CardResult, type Input, type Progress, type Result, type Run, type SessionReview, type Settings, type Since } from "./schema.ts";
import { openSettings, readSettings } from "./settings.ts";
import { ReviewStatus } from "./status.ts";
import { recapCard, reviewGroups, reviewNotice, sessionRecap as recapEntry } from "./summary.ts";
import { registerReviewTool } from "./tool.ts";
export { parseSettings } from "./settings.ts";

// Agent tool calls render their own card. No reply follows a manual review, so always show its result in full.
export const renderEntry: EntryRenderer = ({ data }, options, theme) => {
	if (!Value.Check(sessionReview, data) || !data.cli && !data.manual) return;
	return reviewCard({ ...data.result, diffSize: data.diffSize }, theme, { expanded: options.expanded || !!data.manual, outputPad: 1,
		key: data.manual ? "" : options.keyText("app.tools.expand"), durationMs: data.durationMs, cwd: data.cwd });
};

export const renderRecap: EntryRenderer = ({ data }, _options, theme) =>
	Value.Check(sessionRecap, data) ? recapCard(data, theme) : undefined;

const subcommands = [
	{ value: "file ", label: "file", description: "Review a report, plan or folder instead of commits" },
	{ value: "recap", label: "recap", description: "Every review of this session, with reasons" },
	{ value: "settings", label: "settings", description: "Reviewer, limits and display" },
	{ value: "stop", label: "stop", description: "Cancel the running review" },
];

function completions(prefix: string) {
	// With the list closed, Enter runs a finished word instead of completing it.
	if (subcommands.some(({ label }) => label === prefix)) return null;
	const found = subcommands.filter(({ value }) => value.startsWith(prefix));
	return found.length ? found : null;
}

// What is neither a subcommand nor a revision is probably a typo.
async function checkAction(cwd: string, action: string) {
	if (action === "file") throw new Error("Add a path: /review file docs/report.md");
	if (!action || /^file\s/.test(action)) return;
	if (await git(cwd, ["rev-parse", "--verify", "--quiet", "--end-of-options", `${action}^{commit}`], true)) return;
	throw new Error(`“${action}” is not a branch, tag or commit here. Use /review [base], or /review file PATH, recap, settings or stop.`);
}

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
	pi.registerEntryRenderer("pi-review-recap", renderRecap);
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
	let pending: SessionReview[] = [];
	let manual: AbortController | undefined;
	// Save what we find. The worktree may be gone when the session is opened again.
	async function checkCommits(ctx: ExtensionContext) {
		for (const { cwd, attempt, since } of await status.checkCommits(ctx, lifetime.signal)) {
			pi.appendEntry("pi-review-since", { cwd, attempt, ...(since && { since }) });
		}
	}
	pi.on("session_start", (_event, ctx) => {
		if (ctx.mode !== "tui") return;
		// A fork can inherit entries from a different session. Within this session,
		// count all work, including reviews on other branches of the conversation.
		const parentId = ctx.sessionManager.getSessionId();
		const saved: (SessionReview & { since?: Since })[] = [];
		for (const entry of ctx.sessionManager.getEntries()) {
			if (entry.type !== "custom") continue;
			const { customType, data } = entry;
			if (customType === "pi-review" && Value.Check(sessionReview, data) && data.parentId === parentId) saved.push({ ...data });
			else if (customType === "pi-review-since" && Value.Check(sessionSince, data)) {
				const reviewed = saved.findLast(({ cwd, attempt }) => cwd === data.cwd && attempt === data.attempt);
				if (reviewed) reviewed.since = data.since;
			}
		}
		if (!saved.length) return;
		let settings;
		try { settings = readSettings(config); }
		catch (error) { ctx.ui.notify(plain(String(error)), "error"); }
		status.restore(ctx, saved, settings ?? {});
		void checkCommits(ctx);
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
		} finally {
			// Pi exits once this handler settles. Let cancelled reviews save their history and release the lock first.
			await Promise.allSettled(running);
		}
	});
	// agent_end can precede retries and queued follow-ups. Only notify once Pi is idle.
	pi.on("agent_settled", async (_event, ctx) => {
		const groups = reviewGroups(pending);
		pending = [];
		if (ctx.mode !== "tui") return;
		await checkCommits(ctx);
		if (!groups.length || lifetime.signal.aborted) return;
		for (const group of groups) {
			const since = status.since(group.cwd, group.rounds.at(-1)!.r.round);
			if (since) group.since = since;
		}
		try {
			const recap = recapEntry(groups, readSettings(config).taskSummary, ctx.ui.theme, process.stdout.columns, process.stdout.rows);
			if (recap) pi.appendEntry("pi-review-recap", recap);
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
		const card = (result: Result, run: Run, files = reviewedFiles(run)): CardResult => ({
			...result, thinking: run.thinking, ...(files && { files }), ...(run.cost !== undefined && { cost: run.cost }), ...(run.pace && { pace: run.pace }),
		});
		const interrupted = (run: Run, status: "failed" | "cancelled", summary: string): Result => ({
			base: run.base, head: run.head, scope: run.scope, model: run.model, findings: run.findings,
			limits: run.limits, ...(run.warnings && { warnings: run.warnings }), fallback: run.fallback, sessionId: run.sessionId, round: attempt,
			report: "", status, outcome: "failed", blocked: false, rereview: true, summary,
		});
		const saveAttempt = (result: CardResult, durationMs: number) => {
			const review: SessionReview = { parentId: ctx.sessionManager.getSessionId(),
				cwd: tree.cwd, durationMs, attempt, result, ...(via === "cli" && { cli: true }), ...(!via && { manual: true }),
				...(display && current && { diffSize: size ?? null, task: {
					cycle: current.cycle, target: current.target,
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
			const progress: Progress = { status: "running", cwd: tree.cwd, round, scope, head, model, thinking, ...stats, toolCalls, elapsed,
				...(fallback ? { fallback } : pace && { pace }) };
			if (current.cost !== undefined) progress.cost = current.cost;
			if (size !== undefined) progress.diffSize = size;
			const files = reviewedFiles(current);
			if (files) progress.files = files;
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
			return { result: r, details: { ...card(shown, current!), cwd: tree.cwd, ...(display && { diffSize: size ?? null }) }, durationMs: performance.now() - started };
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
				if (review.task && via) pending.push(review);
			}
		}
	}

	async function manualReview(ctx: ExtensionCommandContext, action: string, signal?: AbortSignal) {
		const file = /^file\s+(.+)$/s.exec(action)?.[1];
		const statusKey = ctx.mode === "tui" ? "pi-review-starting" : "pi-review";
		const liveKey = "pi-review-live-manual";
		let textStatus = false;
		try {
			const { details, durationMs } = await start(ctx, file ? { files: [file] } : { base: action || undefined }, signal, (line, progress) => {
				// Keep the text status for Git setup and non-TUI clients only.
				if (!progress || textStatus) ctx.ui.setStatus(statusKey, progress ? undefined : ctx.mode === "tui" ? status.starting(line) : line);
				textStatus = !progress;
				if (progress && ctx.mode === "tui") showLive(ctx, liveKey, progress);
			});
			// Pi's terminal shows the saved session entry. A notification would be replaced by the next one.
			if (ctx.mode !== "tui") ctx.ui.notify(reviewNotice(details, durationMs), details.status === "completed" ? "info" : "error");
		} finally {
			if (textStatus) ctx.ui.setStatus(statusKey, undefined);
			if (ctx.mode === "tui" && !lifetime.signal.aborted) ctx.ui.setWidget(liveKey, undefined);
		}
	}

	pi.registerCommand("pi-review", {
		description: "Change pi-review settings",
		handler: (_args, ctx) => settingsMenu(ctx),
	});
	pi.registerCommand("review", {
		description: "Review committed changes or a report, file or folder: /review [base | file PATH | recap | settings | stop]",
		getArgumentCompletions: completions,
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
					await status.read(ctx);
				} else if (ctx.mode !== "tui") {
					await checkAction(ctx.cwd, action);
					await manualReview(ctx, action);
				} else {
					await checkAction(ctx.cwd, action);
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

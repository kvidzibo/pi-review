import { join } from "node:path";
import { getAgentDir, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Container, Text } from "@earendil-works/pi-tui";
import { Value } from "typebox/value";
import { duration, findingCount, reviewCard } from "./card.ts";
import { worktree } from "./git.ts";
import { describe, history, plain } from "./history.ts";
import { resolveFindings, review } from "./review.ts";
import { createReviewer } from "./reviewer.ts";
import { input, resolveInput, result, type Input, type Result } from "./schema.ts";
import { openSettings, readSettings } from "./settings.ts";
export { parseSettings } from "./settings.ts";

function reviewNotice(r: Result, durationMs: number) {
	const lines = [`Round ${r.round} · ${r.scope} · ${r.head.slice(0, 10)} · ${plain(r.model)} · ${duration(durationMs)}`,
		`${r.status} · ${r.outcome} · ${findingCount(r.findings.length)}${r.rereview ? " · re-review required" : ""}`];
	for (const f of r.findings) {
		const location = f.file ? ` ${plain(f.file)}${f.line ? `:${f.line}` : ""}` : "";
		lines.push(`${f.id} ${f.severity.toUpperCase()}${location}  ${plain(f.title)}`);
		lines.push(plain(f.evidence));
	}
	lines.push(plain(r.summary));
	for (const limit of r.limits) lines.push(`Limit: ${plain(limit)}`);
	lines.push(plain(r.report));
	return lines.join("\n");
}

export default function piReview(pi: ExtensionAPI) {
	if (process.env.PI_DELEGATE_CHILD === "1" || process.env.PI_REVIEW_WRAPPER_ACTIVE === "1") return;
	const config = join(getAgentDir(), "review.json");
	const active = new Map<string, AbortController>();
	const lifetime = new AbortController();
	pi.on("session_shutdown", () => lifetime.abort());

	async function start(ctx: ExtensionContext, args: Input, signal: AbortSignal | undefined, update: (line: string) => void) {
		const started = performance.now();
		const tree = await worktree(ctx.cwd, args.cwd);
		lifetime.signal.throwIfAborted();
		if (active.has(tree.dir)) throw new Error("Review already in progress in this worktree.");
		const settings = readSettings(config);
		const { reviewer, model, thinking } = createReviewer(ctx, settings, message => {
			pi.appendUsage({ kind: "review", model: message.model, provider: message.provider, usage: message.usage });
		});
		const controller = new AbortController();
		const cancel = AbortSignal.any([lifetime.signal, controller.signal, ...(signal ? [signal] : [])]);
		active.set(tree.dir, controller);
		let progress = "Starting review";
		const refresh = () => {
			if (!cancel.aborted) update(`${progress} · ${duration(performance.now() - started, true)} elapsed`);
		};
		const timer = ctx.mode === "tui" ? setInterval(refresh, 1000).unref() : undefined;
		try {
			const r = await review(tree, args, { ...settings, thinking }, model, cancel, reviewer, run => {
				progress = `Reviewing round ${run.round} · ${run.scope} · ${run.head.slice(0, 10)} · ${plain(model)} · ${findingCount(run.findings.length)}`;
				if (timer) refresh(); else update(progress);
			});
			return { r, durationMs: performance.now() - started };
		} finally {
			clearInterval(timer);
			active.delete(tree.dir);
		}
	}

	pi.registerTool({
		name: "review", label: "Review", parameters: input, outputSchema: result, executionMode: "sequential",
		description: "Independently review committed changes against a target branch. Static review only. Returns findings, coverage and re-review policy.",
		promptSnippet: "Review a committed Git diff in a fresh context.",
		promptGuidelines: ["For code review, call review with requirements and completed validation, not an approval request. Address findings with review_resolve. If rereview is true, recheck after fixes or after resolving the blocker. Never loop on unchanged limits or failures; report them. Incomplete, failed or cancelled reviews are not approval."],
		async execute(_id, args, signal, update, ctx) {
			const { r } = await start(ctx, args, signal, line => update?.({ content: [{ type: "text", text: line }], details: undefined }));
			return { content: [{ type: "text", text: JSON.stringify(r) }], details: r, structuredContent: r, isError: r.status !== "completed" };
		},
		renderShell: "self",
		renderCall(args, theme, context) {
			if (!context.isPartial) return new Container();
			const cwd = typeof args.cwd === "string" ? `  ${plain(args.cwd)}` : "";
			return new Text(theme.style("Review", { fg: "toolTitle", bold: true }) + cwd, context.outputPad, 0);
		},
		renderResult(output, { expanded, isPartial }, theme, context) {
			const cwd = typeof context.args?.cwd === "string" ? context.args.cwd : undefined;
			if (!isPartial && Value.Check(result, output.details)) {
				return reviewCard(output.details, theme, {
					expanded, cwd, outputPad: context.outputPad, key: context.keyText("app.tools.expand"), durationMs: context.durationMs,
				});
			}
			const first = output.content[0];
			const message = first?.type === "text" ? plain(first.text) : "";
			const elapsed = context.durationMs === undefined ? "" : ` · ${duration(context.durationMs)}`;
			const title = isPartial ? "" : `Review${cwd ? `  ${plain(cwd)}` : ""}${elapsed}\n`;
			return new Text(theme.fg(context.isError ? "error" : "toolOutput", title + message), context.outputPad, 0);
		},
	});
	pi.registerTool({
		name: "review_resolve", label: "Resolve review findings", parameters: resolveInput, executionMode: "sequential",
		description: "Record dispositions in this worktree. Supply exactly one fix commit SHA or dismissal reason per finding. Does not verify fixes.",
		async execute(_id, args, _signal, _update, ctx) {
			const report = await resolveFindings(await worktree(ctx.cwd, args.cwd), args.resolutions);
			return { content: [{ type: "text", text: `Recorded ${args.resolutions.length} dispositions. Report: ${report}` }], details: { report } };
		},
	});
	pi.registerCommand("pi-review", {
		description: "Open pi-review settings",
		handler: (_args, ctx) => openSettings(ctx, config),
	});
	pi.registerCommand("review", {
		description: "Review committed changes: /review [base | history | settings | stop]",
		async handler(args, ctx) {
			const action = args.trim();
			try {
				if (action === "stop") {
					if (active.size > 1) throw new Error("Multiple active reviews. Cancel the relevant tool call.");
					for (const controller of active.values()) controller.abort();
					ctx.ui.notify(active.size ? "Cancelling review…" : "No active review.");
				} else if (action === "settings") {
					await openSettings(ctx, config);
				} else if (action === "history") {
					const runs = history((await worktree(ctx.cwd)).dir);
					const rows = runs.slice().reverse().flatMap(r => [plain(describe(r)), ...r.findings.map(f => `  ${plain(f.id)} ${plain(f.title)} — ${plain(f.resolution ?? "Unresolved")}`)]);
					ctx.ui.notify(rows.join("\n") || "No reviews in this worktree.");
				} else {
					try {
						const { r, durationMs } = await start(ctx, { base: action || undefined }, undefined, line => ctx.ui.setStatus("pi-review", line));
						ctx.ui.notify(reviewNotice(r, durationMs), r.status !== "completed" ? "error" : "info");
					} finally { ctx.ui.setStatus("pi-review", undefined); }
				}
			} catch (error) { ctx.ui.notify(plain(String(error)), "error"); }
		},
	});
}

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { getAgentDir, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Value } from "typebox/value";
import { worktree } from "./git.ts";
import { atomic, describe, history, plain } from "./history.ts";
import { resolveFindings, review } from "./review.ts";
import { createReviewer } from "./reviewer.ts";
import { defaults, input, resolveInput, result, settingsSchema, type Input, type Result, type Settings } from "./schema.ts";

export function parseSettings(raw: string): Settings {
	const obj = JSON.parse(raw);
	if (!obj || typeof obj !== "object" || Array.isArray(obj) || !Value.Check(settingsSchema, { ...defaults, ...obj })) {
		throw new Error("Invalid review.json. Expected optional model (provider/id), thinking, fullRounds (1–100), mediumLimit (0–100).");
	}
	return { ...defaults, ...obj };
}
function card(r: Result, expanded: boolean) {
	const lines = [`Round ${r.round} · ${r.scope} · ${r.head.slice(0, 10)} · ${plain(r.model)}`,
		`${r.status} · ${r.outcome} · ${r.findings.length} findings${r.rereview ? " · re-review required" : ""}`];
	for (const f of r.findings.slice(0, expanded ? undefined : 4)) {
		const location = f.file ? ` ${plain(f.file)}${f.line ? `:${f.line}` : ""}` : "";
		lines.push(`${f.id} ${f.severity.toUpperCase()}${location}  ${plain(f.title)}`);
		if (expanded) lines.push(plain(f.evidence));
	}
	if (!expanded && r.findings.length > 4) lines.push(`… ${r.findings.length - 4} more`);
	if (expanded || r.status !== "completed") lines.push(plain(r.summary));
	for (const limit of r.limits) lines.push(`Limit: ${plain(limit)}`);
	if (expanded) lines.push(plain(r.report));
	return lines.join("\n");
}

export default function piReview(pi: ExtensionAPI) {
	if (process.env.PI_DELEGATE_CHILD === "1" || process.env.PI_REVIEW_WRAPPER_ACTIVE === "1") return;
	const config = join(getAgentDir(), "review.json");
	const active = new Map<string, AbortController>();
	const lifetime = new AbortController();
	pi.on("session_shutdown", () => lifetime.abort());

	async function start(ctx: ExtensionContext, args: Input, signal: AbortSignal | undefined, update: (line: string) => void) {
		const tree = await worktree(ctx.cwd, args.cwd);
		lifetime.signal.throwIfAborted();
		if (active.has(tree.dir)) throw new Error("Review already in progress in this worktree.");
		const settings = existsSync(config) ? parseSettings(readFileSync(config, "utf8")) : defaults;
		const { reviewer, model, thinking } = createReviewer(ctx, settings, message => {
			pi.appendUsage({ kind: "review", model: message.model, provider: message.provider, usage: message.usage });
		});
		const controller = new AbortController();
		active.set(tree.dir, controller);
		try {
			return await review(tree, args, { ...settings, thinking }, model, AbortSignal.any([lifetime.signal, controller.signal, ...(signal ? [signal] : [])]),
				reviewer, r => update(`Reviewing round ${r.round} · ${r.scope} · ${r.head.slice(0, 10)} · ${plain(model)} · ${r.findings.length} findings`));
		} finally { active.delete(tree.dir); }
	}

	pi.registerTool({
		name: "review", label: "Review", parameters: input, outputSchema: result, executionMode: "sequential",
		description: "Independently review committed changes against a target branch. Static review only. Returns findings, coverage and re-review policy.",
		promptSnippet: "Review a committed Git diff in a fresh context.",
		promptGuidelines: ["For code review, call review with requirements and completed validation, not an approval request. Address findings with review_resolve. If rereview is true, recheck after fixes or after resolving the blocker. Never loop on unchanged limits or failures; report them. Incomplete, failed or cancelled reviews are not approval."],
		async execute(_id, args, signal, update, ctx) {
			const r = await start(ctx, args, signal, line => update?.({ content: [{ type: "text", text: line }], details: undefined }));
			return { content: [{ type: "text", text: JSON.stringify(r) }], details: r, structuredContent: r, isError: r.status !== "completed" };
		},
		renderCall(args, theme) {
			return new Text(theme.fg("toolTitle", theme.bold("Review")) + (typeof args.cwd === "string" ? `  ${plain(args.cwd)}` : ""), 0, 0);
		},
		renderResult(output, { expanded }, theme) {
			const r = output.details as Result | undefined;
			const first = output.content[0];
			if (!r?.head) return new Text(first?.type === "text" ? plain(first.text) : "", 0, 0);
			return new Text(theme.fg(r.outcome === "clean" ? "success" : r.status === "completed" ? "warning" : "error", card(r, expanded)), 0, 0);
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
	async function openSettings(ctx: ExtensionContext) {
		try {
			const current = existsSync(config) ? readFileSync(config, "utf8") : JSON.stringify(defaults, null, 2);
			const edited = await ctx.ui.editor("Review settings · optional model (provider/id) and thinking", current);
			if (edited === undefined) return;
			atomic(config, JSON.stringify(parseSettings(edited), null, 2) + "\n");
			ctx.ui.notify(`Saved ${config}`);
		} catch (error) { ctx.ui.notify(plain(String(error)), "error"); }
	}
	pi.registerCommand("pi-review", {
		description: "Open pi-review settings",
		handler: (_args, ctx) => openSettings(ctx),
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
					await openSettings(ctx);
				} else if (action === "history") {
					const runs = history((await worktree(ctx.cwd)).dir);
					const rows = runs.slice().reverse().flatMap(r => [plain(describe(r)), ...r.findings.map(f => `  ${plain(f.id)} ${plain(f.title)} — ${plain(f.resolution ?? "Unresolved")}`)]);
					ctx.ui.notify(rows.join("\n") || "No reviews in this worktree.");
				} else {
					try {
						const r = await start(ctx, { base: action || undefined }, undefined, line => ctx.ui.setStatus("pi-review", line));
						ctx.ui.notify(card(r, true), r.status !== "completed" ? "error" : "info");
					} finally { ctx.ui.setStatus("pi-review", undefined); }
				}
			} catch (error) { ctx.ui.notify(plain(String(error)), "error"); }
		},
	});
}

import { StringEnum, type validateToolArguments, type AssistantMessage, type Tool, type ToolCall } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { modelName, sameModel } from "./models.ts";
import { shortThrottle } from "./fallback.ts";
import { runCode } from "./codemode.ts";
import { gitInspector, grep, inspectionLimit, InvalidPattern, listTree, pageLimit, readBlob } from "./git.ts";
import { issue, text, type Issue } from "./schema.ts";
import type { Reviewer } from "./review.ts";

const side = Type.Optional(StringEnum(["head", "base"] as const));
const path = Type.Optional(text(1024));
const strict = { additionalProperties: false };
const reportFields = { summary: text(), limits: Type.Array(text(512), { maxItems: 20 }), blocked: Type.Optional(Type.Boolean()) };

function invalidLocation({ file, line }: { file?: string; line?: number }) {
	return (line && !file) || file?.split("/").some(s => !s || s === ".." || s === ".");
}

type RejectedIssue = Record<string, unknown> | undefined;

// A missing file can be fixed by supplying it or by omitting the line too.
function repairsLocation(old: RejectedIssue, finding: Issue) {
	return typeof old?.line === "number" && old.file === undefined &&
		old.disposition === finding.disposition && old.severity === finding.severity && old.title === finding.title && old.evidence === finding.evidence &&
		(old.line === finding.line || (!finding.file && !finding.line));
}

const issueFields = ["disposition", "severity", "title", "evidence", "file", "line"] as const;
type IssueField = typeof issueFields[number];

function validField(args: RejectedIssue, field: IssueField) {
	return Value.Check(issue.properties[field], args?.[field]) && (field !== "file" || !invalidLocation({ file: args?.file as string }));
}

// A correction may change or drop invalid fields and, under the same title, rewrite
// evidence. Any other change to a valid field makes it a different finding.
function corrects(old: RejectedIssue, finding: RejectedIssue) {
	return issueFields.every(field => old?.[field] === finding?.[field] || !validField(old, field) || !validField(finding, field) ||
		(field === "evidence" && old?.title === finding?.title));
}

// Keep valid fields through failed corrections, so they can't loosen what must be resubmitted.
function mergeRejected(old: RejectedIssue, retry: RejectedIssue) {
	const kept = issueFields.filter(field => validField(old, field) && !(field === "evidence" && validField(retry, field)));
	return { ...retry, ...Object.fromEntries(kept.map(field => [field, old?.[field]])) };
}

// An explicit ID can also confirm a schema repair logged while this ID was pending.
// Invalid fields may have changed, but not the valid identifying details.
function confirmsEdit(old: RejectedIssue, finding: Issue) {
	return old && issueFields.every(field => old[field] === finding[field] || !validField(old, field));
}

const reads: Tool[] = [
	{ name: "read_file", description: "Read up to 200 lines of a committed text file, default head.",
		parameters: Type.Object({ path: text(1024), start: Type.Optional(Type.Integer({ minimum: 1 })), side }, strict) },
	{ name: "grep", description: "Search committed text by POSIX extended regex or literal substring (literal: true). Optional repository-relative file or directory path. Default head.",
		parameters: Type.Object({ pattern: text(256), path, literal: Type.Optional(Type.Boolean()), ignoreCase: Type.Optional(Type.Boolean()), side }, strict) },
	{ name: "find", description: "Find committed files recursively by basename glob (*.ts) or path glob (src/**/*.ts) relative to path. Default repository root, head. Match leading dots explicitly. No braces or extglobs; at most four stars.",
		parameters: Type.Object({ pattern: text(256), path, side }, strict) },
	{ name: "ls", description: "List immediate committed entries, directories end in /. Default repository root, head.",
		parameters: Type.Object({ path, side }, strict) },
];

const direct: Tool[] = [
	{ name: "git", description: "Pinned range. changes: list changed paths and status. diff: patch with optional context lines (default 3). Both accept optional path and page (default 1). log: commit subjects, optional path. blame: path required, up to 200 head lines from start (default 1); blank hashes mark boundaries.",
		parameters: Type.Object({ operation: StringEnum(["changes", "diff", "log", "blame"] as const), path,
			page: Type.Optional(Type.Integer({ minimum: 1, maximum: 2147483647 })),
			context: Type.Optional(Type.Integer({ minimum: 0, maximum: 200 })),
			start: Type.Optional(Type.Integer({ minimum: 1, maximum: 2147483647 })) }, strict) },
	{ name: "finish_review", description: "Complete the review. Call alone. Include skippedDiffReason only if diffs remain. Use limits for other gaps, otherwise [].",
		parameters: Type.Object({ ...reportFields, skippedDiffReason: Type.Optional(text(512)) }, strict) },
];

const bashTool: Tool = {
	name: "bash", description: "Inspect the live worktree. 15s timeout; returns the last 16,000 characters.",
	parameters: Type.Object({ command: text() }, strict),
};

function diffProgress(remaining: Set<string>) {
	// Keep names usable as literal Git paths without repeating a large listing on every page.
	const sample: string[] = [];
	let budget = 600;
	for (const path of remaining) {
		const name = JSON.stringify(path);
		if (name.length > budget) break;
		sample.push(name);
		budget -= name.length;
		if (sample.length === 5) break;
	}
	return `Paths needing a complete git diff: ${remaining.size}` +
		(sample.length ? ` [${sample.join(",")}]` : "") + (remaining.size > sample.length ? " …" : "");
}

export type Event = { type: "ready" | "started" | "call" } | { type: "failure"; error: string }
	| { type: "pace"; headers: Record<string, string> }
	| { type: "bash"; command: string; id: number } | { type: "finding"; finding: Issue; id?: number }
	| { type: "answer"; message: AssistantMessage } | { type: "report"; report: Awaited<ReturnType<Reviewer>> };

function send(event: Event) { process.send!(event); }
function result(text: string, terminate = false) {
	return { content: [{ type: "text" as const, text }], details: {}, terminate };
}

// A parent loaded before the update still has a strict history schema and
// the old review protocol. Keep its tool and finding events defect-only.
function issueTool(dispositions: boolean): Tool {
	const { disposition, ...fields } = issue.properties;
	const description = dispositions ? "Record a blocking defect or advisory suggestion. Set disposition independently of severity." : "Record a confirmed defect.";
	return {
		name: "log_an_issue", description: description + " Only include retryId when correcting that specific rejected finding.",
		parameters: Type.Object({ ...fields, ...(dispositions && { disposition }), retryId: Type.Optional(Type.Integer({ minimum: 1 })) }, strict),
	};
}

export function reviewTools(bash: boolean, dispositions = true) {
	const inspections = bash ? [...reads, bashTool] : reads;
	const tools: Tool[] = [...inspections, ...direct, issueTool(dispositions), {
		name: "codemode",
		description: `Run async JavaScript in a fresh sandbox. Batch up to 16 reads with await tools.<name>(args) (${inspections.map(t => t.name).join(", ")}); returns text, throws on failure. JS strings drop single backslashes: for grep, use literal: true or String.raw. Use text(value) or return. Call git and reporting tools directly.`,
		parameters: Type.Object({ code: text(inspectionLimit) }, strict),
	}];
	return { inspections, tools };
}

// A parent loaded before the update sends only a display name. Its CLI flags
// still identify both parts exactly, even when either contains a slash.
function legacyModel(name: string, provider?: string) {
	const i = process.argv.indexOf("--provider");
	if (i < 0 || process.argv[i + 2] !== "--model") return;
	const model = { provider: process.argv[i + 1], id: process.argv[i + 3] };
	if (provider && provider !== model.provider) return;
	if (modelName(model) === name) return model;
}

export default async function worker(pi: ExtensionAPI) {
	if (!process.send || !process.env.PI_REVIEW_WORKER) throw new Error("Expected review worker.");
	let submitted = false;
	const exitSoon = () => { setTimeout(() => process.exit(), 5_000).unref(); };
	// If Pi quits after the report, still let this process shut down cleanly.
	process.once("disconnect", () => submitted ? exitSoon() : process.exit(1));
	const { base, head, files = false, model: requested, thinking, bash, provider, requireProvider = !!provider, dispositions = false, checkpoint = false } = JSON.parse(process.env.PI_REVIEW_WORKER);
	const model = typeof requested === "string" ? legacyModel(requested, provider) : requested;
	if (!model) return send({ type: "failure", error: "Inconsistent review worker model. Check the reviewer and reload Pi." });
	const cwd = process.cwd();
	const inspection = await gitInspector(cwd, base, head, files).catch(error => {
		send({ type: "failure", error: error.message });
	});
	if (!inspection) return;
	const { inspect, remaining } = inspection;
	const { inspections, tools } = reviewTools(bash, dispositions);
	const pending = new Map<number, RejectedIssue>();
	const logged = new Map<string, number>(); // Next retry ID at first log.
	const resolved = new Map<number, string>();
	let nextRetry = 1, corrections = 0, turns = 0, sequence = 0;
	let calls: ToolCall[] = [];
	let report: Awaited<ReturnType<Reviewer>> | undefined;

	// Reuse the legacy hooked Bash request channel for finding checkpoints.
	const jobs = new Map<number, (output: string, isError: boolean) => void>();
	process.on("message", ({ id, output, isError }) => jobs.get(id)?.(output, isError));
	function request(event: { type: "bash"; command: string } | { type: "finding"; finding: Issue }, signal: AbortSignal) {
		signal.throwIfAborted();
		const id = ++sequence;
		return new Promise<string>((resolve, reject) => {
			const cancel = () => {
				jobs.delete(id);
				reject(signal.reason);
			};
			jobs.set(id, (output, isError) => {
				jobs.delete(id);
				signal.removeEventListener("abort", cancel);
				if (isError) reject(new Error(output));
				else resolve(output);
			});
			signal.addEventListener("abort", cancel, { once: true });
			send({ ...event, id });
		});
	}
	async function read(name: string, args: ReturnType<typeof validateToolArguments>, signal: AbortSignal) {
		signal.throwIfAborted();
		const sha = args.side === "base" ? base : head;
		switch (name) {
			case "read_file": return readBlob(cwd, sha, args.path, args.start ?? 1);
			case "grep": return grep(cwd, sha, args);
			case "find": return listTree(cwd, sha, args.path, args.pattern);
			case "ls": return listTree(cwd, sha, args.path);
			case "bash": return request({ type: "bash", command: args.command }, signal);
			default: throw new Error("Unknown tool.");
		}
	}

	for (const tool of tools) {
		const { name } = tool;
		pi.registerTool({ ...tool, label: name, exposure: "model-only", executionMode: "sequential",
			async execute(_id, args: ReturnType<typeof validateToolArguments>, signal = new AbortController().signal) {
				if (name === "log_an_issue") {
					const { retryId, ...finding } = args as Issue & { retryId?: number };
					if (invalidLocation(finding)) throw new Error("Use a repository-relative file with line, or omit both.");
					const { disposition, severity, title, evidence, file, line } = finding;
					const key = JSON.stringify([disposition, severity, title, evidence, file, line]);
					const firstLog = logged.get(key);
					let correction = retryId;
					if (retryId !== undefined && resolved.get(retryId) !== key) {
						if (!pending.has(retryId)) throw new Error("Unknown retryId.");
						const old = pending.get(retryId);
						if (firstLog === undefined) {
							if (!corrects(old, finding)) correction = undefined;
						} else if (!repairsLocation(old, finding) && (firstLog <= retryId || !confirmsEdit(old, finding))) {
							return result(`Already logged. Resubmit the rejected finding; retryId ${retryId} is still pending.`);
						}
					} else if (firstLog === undefined) {
						const matches = [...pending].filter(([, old]) => repairsLocation(old, finding));
						if (matches.length === 1) correction = matches[0][0];
					}
					if (firstLog === undefined) {
						if (checkpoint) await request({ type: "finding", finding }, signal);
						else send({ type: "finding", finding }); // An open pre-checkpoint parent never replies.
						logged.set(key, nextRetry);
					}
					if (correction !== undefined) {
						pending.delete(correction);
						resolved.set(correction, key);
					}
					const status = disposition ? `Logged ${disposition} finding` : "Logged";
					return result(retryId === undefined || correction !== undefined ? status :
						`${status}. retryId ${retryId} is still pending: this is a different finding. Resubmit the rejected one unchanged except for its invalid values.`);
				}
				if (name === "finish_review") {
					if (calls.length !== 1) throw new Error("Call finish_review alone.");
					if (pending.size) throw new Error(`Correct log_an_issue for each pending retryId before finishing: ${[...pending.keys()].join(", ")}`);
					if (remaining.size && !args.skippedDiffReason) {
						throw new Error(`Missing complete git diff. Read the remaining diffs or explain why in skippedDiffReason. ${diffProgress(remaining)}`);
					}
					if (!remaining.size && args.skippedDiffReason) throw new Error("All diffs delivered. Omit skippedDiffReason.");
					if (remaining.size || args.limits.length) {
						if (args.blocked === undefined) throw new Error("Set blocked: true for missing sources or other gaps needing intervention, false for transient gaps only.");
					} else if (args.blocked) throw new Error("Explain the blocker in limits or omit blocked.");
					const limits = args.skippedDiffReason
						? [`${diffProgress(remaining)}. Reason: ${args.skippedDiffReason}`, ...args.limits] : args.limits;
					report = { summary: args.summary, limits, blocked: args.blocked };
					return result("Review submitted.", true);
				}
				if (name === "codemode") {
					const { output, isError } = await runCode(args.code, inspections, read, signal);
					if (isError) throw new Error(output);
					return result(output);
				}
				if (name === "git") {
					if (args.operation === "blame" && !args.path) throw new Error("Supply a repository-relative path for blame.");
					if (args.page !== undefined && !["changes", "diff"].includes(args.operation)) throw new Error("Only changes and diff accept page.");
					if (args.context !== undefined && args.operation !== "diff") throw new Error("Only diff accepts context.");
					if (args.start !== undefined && args.operation !== "blame") throw new Error("Only blame accepts start.");
				}
				try {
					let output = name === "git" ? await inspect(args) : await read(name, args, signal);
					const limit = ["changes", "diff"].includes(args.operation) ? pageLimit : inspectionLimit;
					if (output.length > limit && name !== "bash") output = output.slice(0, limit) + "\n[Truncated. Narrow path or pattern, or request later lines.]";
					if (name === "git" && args.operation === "diff") output += `\n[${diffProgress(remaining)}]`;
					return result(output);
				} catch (error) {
					if (name === "bash" || error instanceof InvalidPattern) throw error;
					throw new Error("Read failed. Check path, pattern, revision side or result size; disclose material gaps.");
				}
			},
		});
	}

	// Stop before auth or a provider request, even when the parent has not
	// received the failure yet.
	function rejectInput(error: string) {
		send({ type: "failure", error });
		return { action: "handled" as const };
	}
	const expected = process.env.PI_CONTEXT_FINGERPRINT;
	pi.on("input", (_, ctx) => {
		if (expected) {
			let active: string | undefined;
			pi.events.emit("pi-context:active-v1", { reply(id: string) { active = id; } });
			if (active !== expected) return rejectInput("pi-context preset changed or did not load. Check /pi-context.");
		}
		if (requireProvider && !ctx.modelRegistry.getRegisteredProviderIds().includes(model.provider)) {
			return rejectInput(`Enable the ${model.provider} provider extension in the reviewer preset.`);
		}
		if (!sameModel(ctx.model, model) || ctx.thinkingLevel !== thinking) {
			return rejectInput("Review model or thinking level unavailable in worker: " + modelName(model));
		}
		const active = pi.getActiveTools();
		if (tools.length !== active.length || tools.some(t => !active.includes(t.name))) {
			return rejectInput("Unexpected review worker tools: " + active.join(", "));
		}
	});
	pi.on("agent_start", () => send({ type: "started" }));
	pi.on("after_provider_response", ({ headers }, ctx) => {
		if (ctx.model?.provider !== "claude-bridge") return;
		// Only pass pacing inputs to the parent, never unrelated provider headers.
		const usage = Object.entries(headers).filter(([key]) => /^anthropic-ratelimit-unified-(5h|7d)-(utilization|reset)$/.test(key));
		if (usage.length) send({ type: "pace", headers: Object.fromEntries(usage) });
	});
	// The next provider request can start before the parent processes the failure.
	function fail(ctx: ExtensionContext, error: string) {
		send({ type: "failure", error });
		ctx.abort();
	}
	pi.on("message_end", ({ message }, ctx) => {
		// Pi validates the schema before execute. Tag every rejected finding,
		// including malformed calls, in the result seen by the next turn.
		if (message.role === "toolResult" && message.isError) {
			if ((message.durationMs === undefined || message.toolName === "finish_review" || message.toolName === "log_an_issue")
				&& ++corrections > 5) return fail(ctx, "Reviewer exceeded the tool correction limit.");
			if (message.toolName !== "log_an_issue") return;
			const rejected = calls.find(call => call.id === message.toolCallId)?.arguments;
			const raw = rejected?.retryId;
			const id = typeof raw === "string" ? Number(raw) : raw;
			const isRetry = typeof id === "number" && pending.has(id) && corrects(pending.get(id), rejected);
			const retryId = isRetry ? id : nextRetry++;
			pending.set(retryId, isRetry ? mergeRejected(pending.get(id), rejected) : rejected);
			const error = message.content[0];
			const detail = error?.type === "text" ? error.text.split("Received arguments:")[0].slice(0, 800) : "Invalid issue.";
			const text = `Resubmit this finding with retryId: ${retryId}. Correct the error: ${detail}`;
			return { message: { ...message, content: [{ type: "text", text }] } };
		}
		if (message.role !== "assistant") return;
		// Pi normally treats "quota exceeded" and "billing" as permanent.
		// A per-minute or per-second throttle still needs native turn retries.
		if (message.stopReason === "error" && message.errorMessage && shortThrottle(message.errorMessage)) {
			return { message: { ...message, errorMessage: "429 rate limit: short-window throttle" } };
		}
		// Account completed responses before any tools can fail or be cancelled.
		if (message.stopReason !== "error") send({ type: "answer", message: { ...message, content: [] } });
		calls = message.content.filter(c => c.type === "toolCall");
		if (message.stopReason === "length") fail(ctx, "Reviewer stopped: length");
	});
	pi.on("turn_end", ({ message, toolResults, entries }, ctx) => {
		if (message.role !== "assistant") return;
		// Provider failures have no tools. Let Pi persist them before a hard limit
		// can stop this worker and start the fallback.
		if (message.stopReason === "error") return send({ type: "answer", message: { ...message, content: [] } });
		if (report && toolResults.length === 1 && toolResults[0].toolName === "finish_review" && !toolResults[0].isError) {
			submitted = true;
			send({ type: "report", report });
		} else if (++turns >= 60) {
			fail(ctx, "Reviewer reached the 60-turn limit.");
		} else if (message.stopReason === "stop" && !calls.length) {
			// Models sometimes print the report as text. Text never counts, but the review need not be lost.
			if (++corrections > 5) return fail(ctx, "Reviewer exceeded the tool correction limit.");
			const content = "The review is not submitted. Text does not count. Finish any remaining work, then call finish_review alone.";
			return { entries: [...entries, { type: "custom_message" as const, customType: "pi-review-finish", content, display: true }], continue: true };
		}
		report = undefined;
	});
	pi.on("tool_execution_start", () => send({ type: "call" }));
	pi.on("session_before_compact", () => ({ cancel: true }));
	pi.on("session_shutdown", ({ reason }) => {
		if (reason !== "quit") return;
		process.channel?.unref();
		// Let Pi finish disposal and credential writes. Print mode otherwise waits
		// forever if a provider or preset leaves a referenced watcher behind.
		exitSoon();
	});
	send({ type: "ready" });
}

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext } from "node:test";
import { createEventBus, type ExtensionContext, ModelRegistry, ModelRuntime, SessionManager, Theme } from "@earendil-works/pi-coding-agent";
import { getKeybindings, stripTerminalSequences, type Component } from "@earendil-works/pi-tui";
import { type Progress, type ReviewGroup, type Settings } from "../src/schema.ts";
import { recapCard, sessionRecap } from "../src/summary.ts";
import { type ProviderResponse } from "@earendil-works/pi-ai";
import { registerReviews, renderEntry, renderRecap } from "../src/index.ts";
import "./isolated-state.ts";

// Node runs each test file in its own process. Exercise the parent entrypoint even in a child CI shell.
delete process.env.PI_SUBAGENT_DEPTH;
delete process.env.PI_DELEGATE_CHILD;
delete process.env.PI_REVIEW_WRAPPER_ACTIVE;

export const testTheme = (appearance: "dark" | "light") => new Theme({
	text: 7, toolTitle: 7, toolOutput: 7, border: 8, error: 1, success: 2, warning: 3, mdLink: 4, accent: 5,
	muted: 8, dim: 8, customMessageLabel: 8, thinkingXhigh: 5, toolDiffAdded: 2, toolDiffRemoved: 1,
} as any, { selectedBg: 4, toolPendingBg: 0, toolSuccessBg: 2, toolErrorBg: 1, customMessageBg: 5 } as any, "truecolor", { appearance });
export const theme = testTheme("dark");
export const cardOptions = { expanded: false, outputPad: 1, key: "alt+o" };

// The after-task recap as Pi draws it in a window of this many rows.
export function taskSummary(groups: ReviewGroup[], mode: Settings["taskSummary"], palette: Theme, rows?: number, width = 78) {
	const recap = sessionRecap(groups, mode, palette, width, rows);
	return recap ? recapCard(recap, palette)!.render(width).join("\n") : "";
}

// The recaps Pi keeps in the transcript, as plain text.
export function savedRecaps(manager: Pick<SessionManager, "getEntries">, width = 100) {
	return manager.getEntries().flatMap(entry => entry.type !== "custom" || entry.customType !== "pi-review-recap" ? []
		: [stripTerminalSequences(renderRecap(entry, {} as any, theme)!.render(width).join("\n"))]);
}

// Open the screen of past reviews with `show`. Press keys with the result's handleInput.
export async function reviewScreen(ctx: any, show: (ctx: any) => Promise<unknown>, rows = 40, palette = theme) {
	let view: Component | undefined, closed = false;
	await show({ ...ctx, ui: { ...ctx.ui, async custom(factory: any) {
		view = factory({ terminal: { rows }, requestRender() {} }, palette, getKeybindings(), () => { closed = true; });
	} } });
	assert.ok(view, "expected the review screen to open");
	return { view, closed: () => closed, text: (width = 100) => view!.render(width).map(stripTerminalSequences).join("\n") };
}

let callId = 0;
export function call(name: string, args: object) {
	return { type: "toolCall", name, id: `call-${++callId}`, arguments: args };
}

type Turn = string | ReturnType<typeof call>[];
type Answer = Turn | (() => Turn) | ((res: ServerResponse) => void);
type RequestBody = {
	model: string;
	reasoning_effort?: string;
	messages: { role: string; content: string | { type: "text"; text: string }[] | null }[];
	tools: { function: { name: string; parameters: { properties: Record<string, unknown>; required?: string[] } } }[];
};

// Stub only the upstream endpoint. The worker uses Pi's real provider adapter,
// while the review exercises the parent/child bridge, tools and saved transcript.
export async function mockProvider(t: TestContext, cwd: string, backupReasoning = false) {
	const answers: Answer[] = [];
	const headers: Record<string, string>[] = [];
	const requests: (RequestBody & { provider: string })[] = [];
	const problems: unknown[] = [];
	const server = createServer(async (req, res) => {
		try {
			const chunks: Buffer[] = [];
			for await (const chunk of req) chunks.push(chunk);
			const body: RequestBody = JSON.parse(Buffer.concat(chunks).toString());
			const provider = decodeURIComponent(req.url!.split("/")[1]);
			requests.push({ ...body, provider });
			for (const [key, value] of Object.entries(headers.shift() ?? {})) res.setHeader(key, value);
			const next = answers.shift();
			const answer = typeof next === "function" ? next(res) : next;
			if (res.headersSent) return;
			if (answer === undefined || typeof answer === "string") {
				const message = answer ?? "Mock provider received an unscripted request";
				if (answer === undefined) problems.push(message);
				const status = Number(message.match(/^[45]\d\d\b/)?.[0] ?? 400);
				const detail = message.replace(/^[45]\d\d\s+/, "");
				res.writeHead(status, { "content-type": "application/json" });
				res.end(detail.startsWith("{") ? detail : JSON.stringify({ error: { message: detail } }));
				return;
			}
			res.writeHead(200, { "content-type": "text/event-stream" });
			const delta = answer.length ? { tool_calls: answer.map(({ id, name, arguments: args }, index) => ({
				index, id, type: "function", function: { name, arguments: JSON.stringify(args) },
			})) } : { content: "No tool calls" };
			res.end(`data: ${JSON.stringify({ id: "mock", model: body.model, choices: [{ index: 0, delta,
				finish_reason: answer.length ? "tool_calls" : "stop" }],
				usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } })}\n\ndata: [DONE]\n\n`);
		} catch (error) {
			problems.push(error);
			res.writeHead(500);
			res.end(String(error));
		}
	});
	await new Promise<void>((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
	t.after(() => new Promise<void>((resolve, reject) => {
		server.close(error => error ? reject(error) : resolve());
		server.closeAllConnections();
	}));
	t.after(() => assert.deepEqual(problems, []));
	const address = server.address();
	assert.ok(address && typeof address === "object");
	const definitions = {
		fake: [{ id: "test", reasoning: true }],
		// Ten input + five output tokens per response: $0.02 on one, $0.01 on two.
		one: [{ id: "main", reasoning: true, cost: { input: 1000, output: 2000, cacheRead: 0, cacheWrite: 0 } }],
		two: [{ id: "team/backup", reasoning: backupReasoning, cost: { input: 500, output: 1000, cacheRead: 0, cacheWrite: 0 }, thinkingLevelMap: { xhigh: "xhigh" } }],
		"local/team": [{ id: "review", reasoning: true }],
		local: [{ id: "team/review", reasoning: true }],
		"claude-bridge/team": [{ id: "saver", reasoning: true }],
		"claude-bridge": [
			{ id: "claude-opus-5-6", reasoning: true }, { id: "custom", reasoning: true },
			{ id: "team/saver", reasoning: true }, { id: "claude-sonnet-5-5", reasoning: true },
			{ id: "claude-sonnet-5-6", reasoning: true },
		],
	};
	const modelsPath = join(cwd, "models.json");
	writeFileSync(modelsPath, JSON.stringify({ providers: Object.fromEntries(Object.entries(definitions).map(([provider, models]) => [provider, {
		baseUrl: `http://127.0.0.1:${address.port}/${encodeURIComponent(provider)}/v1`, api: "openai-completions", apiKey: "test-only",
		compat: { supportsReasoningEffort: true, supportsDeveloperRole: false },
		models: models.map(model => ({ ...model, name: model.id })),
	}])) }));
	const modelRegistry = new ModelRegistry(await ModelRuntime.create({ modelsPath, authPath: join(cwd, "auth.json") }));
	const model = (provider: keyof typeof definitions = "fake") => {
		const found = modelRegistry.find(provider, definitions[provider][0].id);
		assert.ok(found, modelRegistry.getError());
		return found;
	};
	return { answers, headers, requests, modelRegistry, model };
}

export function isolatedAgentDir(t: TestContext) {
	const cwd = mkdtempSync(join(tmpdir(), "pi-review-loop-"));
	const old = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = cwd;
	t.after(() => {
		if (old) process.env.PI_CODING_AGENT_DIR = old; else delete process.env.PI_CODING_AGENT_DIR;
		rmSync(cwd, { recursive: true, force: true });
	});
	return cwd;
}

export function featureRepo(t: TestContext) {
	const cwd = isolatedAgentDir(t);
	const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.org", "-c", "commit.gpgSign=false", ...args], { cwd });
	git("init", "-q", "-b", "main");
	git("commit", "--allow-empty", "-qm", "initial");
	git("checkout", "-qb", "feature");
	writeFileSync(join(cwd, "code"), "feature text\n");
	git("add", "code"); git("commit", "-qm", "add code");
	return { cwd, git };
}

type LaunchPlan = { fingerprint: string; extensions?: string[]; launchExtensions?: "providers"; tags?: string[]; ruleIds?: string[] } | undefined;
type LaunchRequest = { preset: string; model: string; cwd: string; reply(plan: Promise<LaunchPlan>): void };

export function onLaunch(events: ReturnType<typeof createEventBus>, plan: (request: LaunchRequest) => Promise<LaunchPlan>) {
	return events.on("pi-context:launch-v2", data => {
		const request = data as LaunchRequest;
		request.reply(plan(request));
	});
}

export const verifyPreset = `pi.events.on("pi-context:active-v1", ({ reply }) => reply(process.env.PI_CONTEXT_FINGERPRINT));`;

export async function fallbackReview(t: TestContext, backupReasoning = false) {
	const { cwd, git } = featureRepo(t);
	const { answers, headers, requests, modelRegistry, model } = await mockProvider(t, cwd, backupReasoning);
	const config = (settings: object) => writeFileSync(join(cwd, "review.json"), JSON.stringify(settings));
	config({ fallbackModel: "two/team/backup" });
	let afterResponse: (response: ProviderResponse, context: unknown) => void;
	const accounted: string[] = [], notices: string[] = [];
	const updates: { line: string; details?: Progress }[] = [];
	let command: any;
	// The worker reads its own settings from the isolated agent directory.
	const setRetryEnabled = (enabled: boolean) => writeFileSync(join(cwd, "settings.json"),
		JSON.stringify({ retry: { baseDelayMs: 1, maxRetries: 1, enabled } }));
	setRetryEnabled(true);

	const events = createEventBus();
	const runReview = registerReviews({ events, on(event: string, handler: typeof afterResponse) {
		if (event === "after_provider_response") afterResponse = handler;
	},
		registerCommand(name: string, value: any) { if (name === "review") command = value; },
		appendUsage({ provider }: { provider: string }) { accounted.push(provider); },
		appendEntry(type: string, data: unknown) { ctx.sessionManager.appendCustomEntry(type, data); } } as any);
	const ctx = { cwd, sessionManager: SessionManager.create(cwd, join(cwd, "sessions")), mode: "tui", thinkingLevel: "high",
		ui: { theme, notify(text: string) { notices.push(stripTerminalSequences(text)); }, setStatus() {}, setWidget() {} },
		model: model("one"), modelRegistry };
	const run = (signal?: AbortSignal) => runReview(ctx as unknown as ExtensionContext, { requirements: "Check pinned changes" }, signal,
		(line, details) => updates.push({ line, details }));
	const diff = [call("git", { operation: "diff" })];
	const finish = [call("finish_review", { summary: "Checked code", limits: [] })];
	const chatUsage = async (five: number) => {
		headers.push(usage(five));
		answers.push([]);
		const reply = await modelRegistry.streamSimple(ctx.model, {
			messages: [{ role: "user", content: "Hello", timestamp: Date.now() }],
		}, { onResponse: response => afterResponse(response, ctx) }).result();
		assert.equal(reply.stopReason, "stop", reply.errorMessage);
		assert.deepEqual(requested(), [`${ctx.model.provider}/${ctx.model.id}`]);
		requests.length = 0;
	};
	const requested = () => requests.map(r => `${r.provider}/${r.model}`);
	return { cwd, git, events, config, answers, requests, accounted, run, updates, setRetryEnabled, diff, finish, runReview, ctx, command, notices,
		model, headers, requested, chatUsage };
}

// In the terminal, /review returns at once. Its result is a session entry; setup errors are notices.
export async function manualReview(command: any, ctx: any, args = "") {
	const manager: SessionManager = ctx.sessionManager;
	const append = manager.appendCustomEntry;
	try {
		return await new Promise<string>((resolve, reject) => {
			let returned = false;
			const done = (text: string) => {
				if (!returned) reject(new Error("/review must return before its result, or Pi holds typed input such as /review stop"));
				// Let the command clear its running state.
				setImmediate(() => resolve(text));
			};
			manager.appendCustomEntry = (type, data) => {
				const id = append.call(manager, type, data);
				done(entryCard(manager.getEntry(id)));
				return id;
			};
			const ui = { ...ctx.ui, notify(message: string, level?: string) {
				ctx.ui.notify(message, level);
				done(message);
			} };
			command.handler(args, { ...ctx, ui }).then(() => { returned = true; }, reject);
		});
	} finally { manager.appendCustomEntry = append; }
}

export function entryCard(entry: unknown, width = 100) {
	const card = renderEntry(entry as any, { expanded: false, keyText: () => "ctrl+o" } as any, theme);
	assert.ok(card, "expected the entry to stay visible in the transcript");
	return card.render(width).map(stripTerminalSequences).join("\n");
}

export function checkReviewPrompt(request: RequestBody, useDefaults: boolean) {
	const prompt = JSON.stringify(request.messages.filter(m => m.role === "system"));
	for (const rule of ["No tests, edits", "call git diff", "log_an_issue", "finish_review", "skippedDiffReason", "Use critical",
		"Reassess prior findings independently", "Log any still present", "Inspect relevant omitted content", "Not decoded: assets/icon.webp",
		"disposition independently of severity", "user-visible logic or bug fixes with no test", "low-severity defects", "redundant or incomplete tests, untested internals"]) {
		assert.ok(prompt.includes(rule), rule);
	}
	for (const rule of ["Assess the entire review range", "Inspect relevant callers", "decisive evidence",
		"if your tools can read it", "Inspect generated artifacts"]) {
		assert.equal(prompt.includes(rule), useDefaults, rule);
	}
}

// Change only the worker's catalog, leaving the parent's resolved model intact.
export function editWorkerPrimary(cwd: string, edit: (primary: { baseUrl: string; apiKey?: string; models: { id: string }[] }) => void) {
	const path = join(cwd, "models.json");
	const models = JSON.parse(readFileSync(path, "utf8"));
	edit(models.providers.one);
	writeFileSync(path, JSON.stringify(models));
}

export const opus = "claude-bridge/claude-opus-5-6";
export const sonnet = "claude-bridge/claude-sonnet-5-6";
export function usage(five: number) {
	const now = Math.floor(Date.now() / 1000);
	return {
		"anthropic-ratelimit-unified-5h-utilization": String(five),
		"anthropic-ratelimit-unified-5h-reset": String(now + 14400),
		"anthropic-ratelimit-unified-7d-utilization": "0.41",
		"anthropic-ratelimit-unified-7d-reset": String(now + 362880),
	};
}

export const finishReview = () => [call("finish_review", { summary: "Checked code", limits: [] })];
export const reviewDiff = [call("git", { operation: "diff" })];

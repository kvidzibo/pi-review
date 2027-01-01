import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { createAgentSession, createCodemodeExtension, createEventBus, DefaultResourceLoader, type ExtensionContext, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import { reviewCard, type ReviewDisplay } from "../src/card.ts";
import { history } from "../src/history.ts";
import { logPath } from "../src/log.mjs";
import { result as resultSchema, type Progress } from "../src/schema.ts";
import { getCurrentSystemPrompt } from "@earendil-works/pi-ai";
import { Value } from "typebox/value";
import extension, { parseSettings, registerReviews } from "../src/index.ts";
import { theme, cardOptions, call, mockProvider, isolatedAgentDir, fallbackReview, featureRepo, onLaunch, verifyPreset, finishReview, manualReview, reviewDiff } from "./extension-helpers.ts";

test("manifest loads in an isolated Pi instance", async t => {
	const agentDir = isolatedAgentDir(t);
	const root = fileURLToPath(new URL("../", import.meta.url));
	const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
	const loader = new DefaultResourceLoader({
		cwd: agentDir, agentDir, settingsManager: SettingsManager.inMemory({ packages: [] }), noExtensions: true,
		additionalExtensionPaths: manifest.pi.extensions.map((p: string) => join(root, p)),
		noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
	});
	await loader.reload();
	const { errors, extensions } = loader.getExtensions();
	assert.deepEqual(errors, []);
	assert.equal(extensions.length, 1);
	assert.deepEqual([...extensions[0].commands.keys()].sort(), ["pi-review", "review"]);
	assert.deepEqual([...extensions[0].tools.keys()], []);
});

for (const mode of ["on", "only"] as const) for (const agentInterface of ["cli", "tools"]) test(`codemode ${mode}: ${agentInterface} never exposes review to scripts`, async t => {
	const cwd = isolatedAgentDir(t);
	writeFileSync(join(cwd, "review.json"), JSON.stringify({ agentInterface }));
	const settingsManager = SettingsManager.inMemory({ packages: [] });
	const resourceLoader = new DefaultResourceLoader({
		cwd, agentDir: cwd, settingsManager, noExtensions: true,
		extensionFactories: [extension, createCodemodeExtension({ mode })],
		noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
	});
	await resourceLoader.reload();
	const { session } = await createAgentSession({
		cwd, agentDir: cwd, resourceLoader, settingsManager, sessionManager: SessionManager.inMemory(cwd), tools: ["+codemode"],
	});
	t.after(() => session.dispose());
	assert.ok(session.getCallableToolNames().includes("read"));
	assert.ok(!session.getCallableToolNames().includes("review"));
	// Pi filters the active tool declarations just before sending them to the model.
	const toolsAdded = session.agent.state.tools.map(({ name, description, parameters }) => ({ name, description, parameters }));
	const [message] = await session.agent.transformContext!([
		{ role: "system", content: "", toolsAdded, timestamp: Date.now() },
	]);
	assert.ok(message.role === "system");
	const declared = new Set(message.toolsAdded?.map(tool => tool.name));
	assert.ok(declared.has("codemode"));
	assert.equal(declared.has("review"), agentInterface === "tools");
	assert.equal(declared.has("read"), mode === "on");
});

test("native review keeps compact, strict parameters and rejects invalid input before Git", async t => {
	const cwd = isolatedAgentDir(t);
	writeFileSync(join(cwd, "review.json"), '{"agentInterface":"tools"}');
	let tool: any;
	extension({ registerTool(value: any) { tool = value; }, on() {}, registerCommand() {}, registerEntryRenderer() {} } as any);
	const { name, description, parameters, promptSnippet, promptGuidelines } = tool;
	assert.equal(name, "review");
	assert.equal(tool.executionMode, "sequential");
	assert.equal(tool.exposure, "model-only");
	assert.equal(tool.reachesTools, undefined);
	assert.equal(tool.outputSchema, resultSchema);
	const declaration = JSON.stringify({ name, description, parameters });
	assert.ok(declaration.length + promptSnippet.length + promptGuidelines.join(" ").length < 900);
	assert.doesNotMatch(declaration, /pattern|maxLength/);
	assert.match(promptGuidelines.join(" "), /review\.reviewer only if the user directly requests both/);
	const reviewer = { model: "local/team/id", thinking: "high" };
	assert.ok(Value.Check(parameters, { cwd: ".", base: "main", requirements: "check", reviewer }));
	for (const args of [{ reviewer: { model: reviewer.model } }, { reviewer: { thinking: "high" } },
		{ reviewer: { ...reviewer, thinking: "auto" } }, { reviewer: { ...reviewer, fallback: true } },
		{ validation: [] }, { tools: ["bash"] }]) assert.ok(!Value.Check(parameters, args));
	const ctx = { cwd, sessionManager: { getSessionId: () => "invalid-input" } };
	await assert.rejects(tool.execute("id", { requirements: "x".repeat(16001) }, undefined, undefined, ctx), /requirements.*16000/);
	await assert.rejects(tool.execute("id", { reviewer: { ...reviewer, model: "bare" } }, undefined, undefined, ctx), /reviewer\/model/);
	await assert.rejects(tool.execute("id", { cwd: " " }, undefined, undefined, ctx), /cwd/);
	await assert.rejects(tool.execute("id", { base: "" }, undefined, undefined, ctx), /base/);
	assert.equal(readFileSync(logPath(), "utf8").match(/"event":"rejected".*"parentId":"invalid-input"/g)?.length, 4);
});

test("/pi-review and /review settings retain the raw editor in RPC mode", async t => {
	const agentDir = mkdtempSync(join(tmpdir(), "pi-review-settings-"));
	const old = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = agentDir;
	t.after(() => {
		if (old === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = old;
		rmSync(agentDir, { recursive: true, force: true });
	});
	const commands: Record<string, any> = {};
	registerReviews({ registerCommand(name: string, command: any) { commands[name] = command; }, on() {} } as any);
	const edits: string[] = [];
	const notices: string[] = [];
	const ctx = { mode: "rpc", ui: {
		editor: async (_title: string, value: string) => {
			edits.push(value);
			return edits.length === 1 ? '{"thinking":"low"}' : undefined;
		},
		notify: (message: string) => notices.push(message),
	} };
	await commands["pi-review"].handler("", ctx);
	await commands.review.handler("settings", ctx);
	assert.deepEqual(JSON.parse(edits[0]), { agentInterface: "cli", fullRounds: 9, mediumLimit: 2, highOnlyFrom: 3, timeLimitMinutes: 60, taskSummary: "compact" });
	assert.equal(JSON.parse(edits[1]).thinking, "low");
	assert.equal(readFileSync(join(agentDir, "review.json"), "utf8"), edits[1]);
	assert.deepEqual(notices, [`Saved ${join(agentDir, "review.json")}`]);
});

test("settings are strict, optional, and cannot inject custom tools", () => {
	assert.equal(parseSettings('{"model":"test/reviewer","thinking":"high"}').fullRounds, 9);
	for (const bad of [{ model: "oops" }, { bashOnly: "true" }, { tools: ["bash"] }, { mediumLimit: -1 }, { highOnlyFrom: 0 }, { highOnlyFrom: 101 }, { timeLimitMinutes: 0 }, { timeLimitMinutes: 1441 }, { thinking: "oops" }, { taskSummary: "always" },
		{ bottomBar: false }, { bottomBar: { short: 1 } }, { bottomBar: { unknown: true } }]) {
		assert.throws(() => parseSettings(JSON.stringify(bad)));
	}
});

async function parentSession(t: TestContext, only = false) {
	const { cwd } = featureRepo(t);
	const { model, requests, answers } = await mockProvider(t, cwd);
	const settingsManager = SettingsManager.inMemory({ packages: [] });
	const eventBus = createEventBus();
	const resourceLoader = new DefaultResourceLoader({
		cwd, agentDir: cwd, settingsManager, noExtensions: true, eventBus,
		extensionFactories: only ? [extension, createCodemodeExtension({ mode: "only" })] : [extension],
		noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
	});
	await resourceLoader.reload();
	const sessionManager = SessionManager.inMemory(cwd);
	const { session } = await createAgentSession({
		cwd, agentDir: cwd, resourceLoader, settingsManager, sessionManager, model: model(), thinkingLevel: "high",
		tools: only ? ["+codemode"] : undefined,
	});
	t.after(async () => {
		await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
		session.dispose();
	});
	const preview = () => {
		const replies: string[] = [];
		eventBus.emit("system-prompt:preview-v1", { selectedTools: session.getActiveToolNames(),
			reply: ({ promptGuidelines }: { promptGuidelines: string[] }) => replies.push(...promptGuidelines) });
		return replies;
	};
	return { cwd, answers, requests, session, sessionManager, eventBus, preview };
}

for (const only of [false, true]) test(`Pi sends only the session command and runs it via ${only ? "Codemode" : "built-in Bash"}`, async t => {
	const { answers, requests, session, sessionManager, preview } = await parentSession(t, only);
	const [startup] = preview();
	assert.match(startup, /\/src\/cli\.mjs' \[OPTIONS\]/);
	let command = "";
	answers.push(() => {
		const prompt = String(requests[0].messages[0].content);
		command = prompt.match(/Review: (node '.+?\/src\/cli\.mjs') \[OPTIONS\]\. Commit first\. Once the commit succeeds, run this alone with a long timeout; never in parallel with a commit\. For reports or plans, use --file PATH \(no commit needed\)\. Run without options for defaults; --help for options\./)?.[1] ?? "";
		return [only ? call("codemode", { code: `return (await tools.bash({ command: ${JSON.stringify(command)} })).output` })
			: call("bash", { command: command || "false" })];
	}, reviewDiff, finishReview(), []);
	await session.prompt("Check this commit");
	const prompt = String(requests[0].messages[0].content);
	assert.ok(command, prompt);
	assert.equal(prompt.split(command).length, 2);
	assert.doesNotMatch(prompt, /review\.reviewer|rereview|independent static Git review|After committing, get independent review/i);
	assert.ok(!requests[0].tools.some(tool => tool.function.name === "review"));
	const reply = requests.at(-1)!.messages.find(m => m.role === "tool")?.content;
	assert.equal(requests.length, 4, JSON.stringify(reply));
	if (only) assert.match(String(reply), /"outcome":"clean"/);
	else assert.equal(JSON.parse(String(reply)).outcome, "clean");
	assert.deepEqual(requests.slice(1, 3).map(r => r.reasoning_effort), ["high", "high"]);
	const entry = sessionManager.getBranch().find(e => e.type === "custom" && e.customType === "pi-review");
	assert.ok(entry?.type === "custom");
	const renderer = session.extensionRunner.getEntryRenderer("pi-review")!;
	const card = renderer({ ...entry, data: { ...entry.data as object, diffSize: { files: 1, added: 1, removed: 0 } } },
		{ expanded: true, keyText: () => "" } as any, theme);
	assert.match(card!.render(96).map(stripTerminalSequences).join("\n"), /fake\/test · thinking: high · Diff: 1 file \+1 −0/);
	assert.ok(prompt.includes(preview()[0]));
	await session.reload();
	assert.deepEqual(preview(), [startup]);
});

test("Pi Child workers get no review instructions, tool or commands", async t => {
	process.env.PI_SUBAGENT_DEPTH = "1";
	t.after(() => { delete process.env.PI_SUBAGENT_DEPTH; });
	const { answers, requests, session, preview } = await parentSession(t);
	assert.deepEqual(preview(), []);
	assert.ok(!session.extensionRunner.getCommand("review"));
	answers.push([]);
	await session.prompt("Run the tests");
	assert.ok(session.getActiveToolNames().includes("bash"));
	assert.doesNotMatch(String(requests[0].messages[0].content), /cli\.mjs|pi_review|Commit first/);
});

test("reload switches the parent request and Pi Context preview together, without stale instructions or schemas", async t => {
	const { cwd, answers, requests, session, sessionManager, eventBus, preview } = await parentSession(t);
	const sources = () => {
		const replies: unknown[] = [];
		eventBus.emit("context:sources-v1", { reply: (value: unknown) => replies.push(value) });
		return replies;
	};
	const config = (agentInterface: string) => writeFileSync(join(cwd, "review.json"), JSON.stringify({ agentInterface }));
	answers.push([]);
	await session.prompt("First turn");
	const [live] = preview();
	assert.ok(String(requests[0].messages[0].content).includes(live));
	config("tools");
	assert.deepEqual(preview(), [live]);
	assert.ok(!session.getAllTools().some(t => t.name === "review"));
	await session.reload();
	assert.deepEqual(preview(), []);
	assert.deepEqual(sources(), []);
	const tool = session.getAllTools().find(t => t.name === "review")!;
	assert.ok(session.getActiveToolNames().includes(tool.name));
	assert.ok(tool.promptGuidelines?.every(line => session.systemPrompt.includes(line)));
	assert.doesNotMatch(session.systemPrompt, /cli\.mjs|pi_review/);

	answers.push([call("review", { base: "main", requirements: "Check this change", reviewer: { model: "fake/test", thinking: "low" } })],
		reviewDiff, finishReview(), []);
	await session.prompt("Direct review");
	const [, parent, worker, , followup] = requests;
	const prompt = String(parent.messages[0].content);
	assert.match(prompt, /Independent static Git review/);
	assert.doesNotMatch(prompt, /cli\.mjs|pi_review/);
	assert.equal(parent.tools.filter(t => t.function.name === "review").length, 1);
	assert.deepEqual(worker.tools.map(t => t.function.name).sort(), ["codemode", "find", "finish_review", "git", "grep", "log_an_issue", "ls", "read_file"]);
	assert.equal(worker.reasoning_effort, "low");
	assert.match(JSON.stringify(worker.messages), /Check this change/);
	const { guidance, ...result } = JSON.parse(String(followup.messages.find(m => m.role === "tool")?.content));
	assert.match(guidance, /don't re-review/);
	assert.equal(result.outcome, "clean");
	assert.ok(Value.Check(resultSchema, result));
	const entry = sessionManager.getBranch().find(e => e.type === "custom" && e.customType === "pi-review");
	assert.ok(entry?.type === "custom");
	assert.equal(session.extensionRunner.getEntryRenderer("pi-review")!(entry, {} as any, theme), undefined);

	config("cli");
	await session.reload();
	assert.equal(sources().length, 1);
	assert.match(preview()[0], /\/src\/cli\.mjs' \[OPTIONS\]/);
	assert.ok(!session.getAllTools().some(t => t.name === "review"));
	answers.push([]);
	await session.prompt("Back to CLI");
	const last = requests.at(-1)!;
	assert.ok(!last.tools.some(t => t.function.name === "review"));
	const restored = String(last.messages[0].content);
	assert.ok(restored.includes(preview()[0]));
	assert.ok(restored.includes(live), "the same command keeps the prompt cache");
	assert.doesNotMatch(restored, /review\.reviewer|Independent static Git review/);
});

test("the central log records completed and rejected reviews without worktree history", async t => {
	const { cwd, git } = featureRepo(t);
	const { answers, modelRegistry, model } = await mockProvider(t, cwd);
	const run = registerReviews({ events: createEventBus(), on() {}, registerCommand() {}, appendUsage() {}, appendEntry() {} } as any);
	const sessionManager = SessionManager.create(cwd, join(cwd, "sessions"));
	const ctx = { cwd, sessionManager, mode: "print", ui: {}, model: model(), modelRegistry } as unknown as ExtensionContext;
	answers.push(reviewDiff, [call("log_an_issue", { disposition: "blocking", severity: "high", title: "Fault", evidence: "observed" })], finishReview);
	const { result } = await run(ctx, { cwd });
	assert.equal(result.status, "completed", result.summary);
	git("checkout", "-q", "main");
	await assert.rejects(run(ctx, { cwd, base: "main" }), /No committed changes/);
	const entries = readFileSync(logPath(), "utf8").trim().split("\n").map(line => JSON.parse(line))
		.filter((e, _i, all) => all.some(s => s.id === e.id && s.parentId === sessionManager.getSessionId()));
	assert.deepEqual(entries.map(e => [e.event, e.status]), [["start", undefined], ["end", "completed"], ["start", undefined], ["end", "rejected"]]);
	const [start, end, , rejected] = entries;
	assert.equal(start.cwd, cwd);
	assert.deepEqual([end.id, end.outcome, end.head, end.sessionId, end.count], [start.id, "changes_required", result.head, result.sessionId, 1]);
	assert.match(rejected.error, /No committed changes/);

	const state = process.env.XDG_STATE_HOME;
	t.after(() => { process.env.XDG_STATE_HOME = state; });
	process.env.XDG_STATE_HOME = join(cwd, "code");
	git("checkout", "-q", "feature");
	answers.push(reviewDiff, finishReview);
	const warnings: string[] = [];
	const unlogged = await run({ ...ctx, hasUI: true, ui: { notify: (message: string) => warnings.push(message) } } as unknown as ExtensionContext, { cwd });
	assert.equal(unlogged.result.status, "completed", unlogged.result.summary);
	assert.match(warnings.join(), /^Could not write the review log: /);
});

test("agent reviews wait for the commit, unlike manual and file reviews", async t => {
	const { cwd, git, answers, ctx, command, runReview, diff, finish } = await fallbackReview(t);
	const review = (args = {}) => runReview(ctx as unknown as ExtensionContext, args);
	const edit = () => writeFileSync(join(cwd, "code"), "newer text\n");
	// The edit can also land while the reviewer is chosen.
	const editing = { ...ctx, get model() { edit(); return ctx.model; } };
	await assert.rejects(runReview(editing as unknown as ExtensionContext, {}), /^Error: Not reviewed: 1 tracked file/);
	await assert.rejects(review(), /^Error: Not reviewed: 1 tracked file has uncommitted changes, such as code\. Commit your changes first\./);
	answers.push(diff, finish);
	assert.equal((await review({ files: ["code"] })).result.status, "completed");
	answers.push(diff, finish);
	assert.match(await manualReview(command, ctx), /Clean.*Warning: Uncommitted changes/s);
	git("commit", "-qam", "newer");
	answers.push(diff, finish);
	const { result } = await review();
	assert.equal(result.head, git("rev-parse", "HEAD").toString().trim());
	assert.equal(result.warnings, undefined);
});

test("agent review runs a separate Pi CLI with an isolated transcript and rejects false completion", async t => {
	const { cwd } = featureRepo(t);
	let accounted = 0;
	const commands: Record<string, any> = {};
	const events = createEventBus();
	const runReview = registerReviews({ events, on() {},
		registerCommand(name: string, command: any) { commands[name] = command; }, appendUsage() { accounted++; },
		appendEntry(type: string, data: unknown) { ctx.sessionManager.appendCustomEntry(type, data); } } as any);
	const { answers, requests: transcripts, modelRegistry, model } = await mockProvider(t, cwd);
	const updates: { line: string; details?: Progress }[] = [];
	t.mock.timers.enable({ apis: ["setInterval"] });
	const probe = join(cwd, "probe.ts"), witness = join(cwd, "reviewer-pid.json");
	writeFileSync(probe, `import { writeFileSync } from "node:fs";
		export default pi => {
			${verifyPreset}
			pi.on("before_agent_start", () => {
				writeFileSync(${JSON.stringify(witness)}, JSON.stringify({ pid: process.pid, cwd: process.cwd() }));
			});
		};`);
	const removeProbe = onLaunch(events, async request => {
		assert.equal(request.preset, "Default");
		assert.equal(request.cwd, cwd);
		assert.equal(request.model, "fake/test");
		return { fingerprint: "probe", extensions: [probe] };
	});
	answers.push(() => {
		t.mock.timers.tick(1000);
		return [call("git", { operation: "diff" }), call("grep", { pattern: "FEATURE", literal: true, ignoreCase: true, path: "code" })];
	}, [call("log_an_issue", { disposition: "blocking", severity: "high", title: "Fault 界", evidence: "observed" })],
	[call("finish_review", { summary: "Read code", limits: [] })]);
	const parent = SessionManager.create(tmpdir(), join(cwd, "custom-sessions"));
	parent.appendMessage({ role: "user", content: "Private parent context", timestamp: Date.now() });
	const ctx = { cwd: parent.getCwd(), sessionManager: parent, mode: "tui", thinkingLevel: "high", ui: { theme, setStatus() {}, setWidget() {} },
		model: model(), modelRegistry };
	const execute = (signal?: AbortSignal) => runReview(ctx as unknown as ExtensionContext, { cwd }, signal,
		(line, details) => updates.push({ line, details }));
	const res = await execute();
	removeProbe();
	// The timer and finding refresh don't count as calls. A batch counts per call.
	assert.deepEqual(updates.map(u => u.line.match(/\d+ tool calls?/)?.[0]), [
		"0 tool calls", "0 tool calls", "1 tool call", "2 tool calls", "3 tool calls", "3 tool calls", "4 tool calls",
	]);
	assert.match(updates[1].line, /0 findings · .*s elapsed/);
	assert.match(updates[5].line, /1 blocking · .*s elapsed/);
	const view = (details: ReviewDisplay) => reviewCard(details, theme, cardOptions)
		.render(80).map(stripTerminalSequences).join("\n");
	assert.match(view(updates[1].details!), /Running .*s · 0 tool calls · 0 findings/);
	assert.match(view(updates[2].details!), /Running .*s · 1 tool call · 0 findings/);
	assert.match(view(updates[5].details!), /Running .*s · 3 tool calls · 1 blocking /);
	assert.match(view(updates[5].details!), /Diff: 1 file \+1 −0/);
	assert.doesNotMatch(view(res.details), /tool call/);
	assert.match(view(res.details), /Diff: 1 file \+1 −0/);
	assert.deepEqual(res.details.diffSize, { files: 1, added: 1, removed: 0 });
	assert.ok(!("diffSize" in res.result));
	assert.match(view(res.details), /fake\/test · thinking: high/);
	t.mock.timers.tick(2000);
	assert.equal(updates.length, 7);
	assert.equal(res.result.status, "completed", res.details.summary);
	assert.equal(accounted, 3);
	assert.deepEqual(transcripts.map(r => r.reasoning_effort), ["high", "high", "high"]);
	const worker = JSON.parse(readFileSync(witness, "utf8"));
	assert.ok(Number.isInteger(worker.pid) && worker.pid > 0);
	assert.notEqual(worker.pid, process.pid);
	assert.equal(worker.cwd, cwd);
	assert.match(readFileSync(res.details.report, "utf8"), /fake\/test · high/);
	assert.ok(Value.Check(resultSchema, res.result));
	assert.equal(res.details.findings[0].id, "R1-F1");
	function open(id?: string) {
		assert.ok(id);
		const path = SessionManager.findById(cwd, id, parent.getSessionDir());
		assert.ok(path);
		return SessionManager.open(path);
	}
	const id = res.result.sessionId;
	assert.ok(id);
	const child = open(id);
	assert.equal(child.getHeader()?.parentSession, parent.getSessionFile());
	assert.equal(child.getCwd(), cwd);
	assert.match(child.getSessionName()!, /Review .*Round 1/);
	const { messages, model: savedModel, thinkingLevel } = child.buildSessionContext();
	assert.deepEqual(savedModel, { provider: "fake", modelId: "test" });
	assert.equal(thinkingLevel, "high");
	assert.equal(messages[0].role, "system");
	assert.equal(getCurrentSystemPrompt([messages[0]]), transcripts[0].messages.find(m => m.role === "system")?.content);
	assert.deepEqual(messages[0].toolsAdded?.map(t => t.name), transcripts[0].tools.map(t => t.function.name));
	const brief = transcripts[0].messages.find(m => m.role === "user")!;
	assert.equal(brief.role, "user");
	assert.ok(Array.isArray(brief.content));
	assert.equal(brief.content.length, 1);
	assert.equal(brief.content[0].type, "text");
	const input = brief.content[0].text;
	const request = JSON.parse(input);
	assert.equal(request.cwd, cwd);
	assert.equal("focus" in request, false);
	assert.doesNotMatch(input, /feature text|diff --git|Git patch:/);
	assert.match(JSON.stringify(transcripts[1].messages), /diff --git a\/code/);
	assert.deepEqual(messages.slice(0, -2).map(m => m.role === "toolResult" ? "tool" : m.role), transcripts[2].messages.map(m => m.role));
	assert.deepEqual(messages.slice(-2).map(m => m.role), ["assistant", "toolResult"]);
	assert.doesNotMatch(JSON.stringify(messages), /Private parent context/);
	assert.equal(parent.buildSessionContext().messages.length, 1);
	const link = parent.getLeafEntry();
	assert.equal(link?.type, "custom");
	assert.equal(link.customType, "pi-review");
	assert.equal((link.data as { sessionId: string }).sessionId, id);
	assert.ok(!readFileSync(res.details.report, "utf8").includes(id));
	const notices: string[] = [];
	await commands.review.handler("history", { cwd, ui: { notify: (s: string) => notices.push(s) } });
	assert.ok(notices[0].includes(`pi --session ${id}`));
	assert.doesNotMatch(notices[0], /\x1b/);
	await commands.review.handler("history", { cwd, mode: "tui", ui: { theme, notify: (s: string) => notices.push(s) } });
	assert.ok(notices[1].includes(theme.getBgAnsi("customMessageBg")));
	assert.match(stripTerminalSequences(notices[1]), /\[review history\].*R1-F1.*pi --session/s);
	const expanded = reviewCard(res.details, theme, { ...cardOptions, expanded: true, durationMs: res.durationMs });
	assert.ok(expanded.render(100).join("").includes(`pi --session ${id}`));
	assert.deepEqual(transcripts[0].tools.map(t => t.function.name).sort(), ["codemode", "find", "finish_review", "git", "grep", "log_an_issue", "ls", "read_file"]);
	const schema = transcripts[0].tools.find(t => t.function.name === "finish_review")!.function.parameters;
	assert.ok(!("count" in schema.properties));
	assert.ok(!schema.required?.includes("count"));
	assert.deepEqual(res.details.limits, []);
	assert.match(JSON.stringify(transcripts[1].messages.at(-1)), /code:1:feature text/);
	const component = reviewCard(res.details, theme, cardOptions);
	for (const width of [22, 80]) assert.ok(component.render(width).every((s: string) => visibleWidth(s) <= width));
	writeFileSync(join(cwd, "review.json"), '{"thinking":"off"}');
	const finish = call("finish_review", { summary: "Corrected", limits: [] });
	const valid = { disposition: "blocking", title: "Issue", evidence: "Observed", severity: "high" };
	answers.push([call("bash", {})], [call("read_file", { path: "code", start: 0 })],
		[call("log_an_issue", { ...valid, title: "x".repeat(181) })],
		[call("log_an_issue", { ...valid, line: 1, retryId: "1" })], [call("git", { operation: "diff" }), call("log_an_issue", { ...valid, retryId: "1" })], [finish]);
	const recovered = await execute();
	assert.equal(recovered.result.status, "completed", recovered.details.summary);
	assert.match(view(updates.at(-1)!.details!), /fake\/test · thinking: off/);
	assert.match(view(updates.at(-1)!.details!), /7 tool calls/);
	assert.match(view(recovered.details), /fake\/test · thinking: off/);
	assert.equal(recovered.details.findings.length, 1);
	assert.notEqual(recovered.details.sessionId, id);
	assert.match(JSON.stringify(open(recovered.details.sessionId).getEntries()), /Resubmit this finding with retryId: 1/);
	assert.match(JSON.stringify(transcripts[7].messages.at(-1)), /Resubmit this finding with retryId: 1\./);
	assert.equal(transcripts.at(-1)?.reasoning_effort, undefined);
	const reviewReplies = (id?: string) => open(id).buildSessionContext().messages.filter(m => m.role === "toolResult");
	assert.deepEqual(reviewReplies(recovered.details.sessionId).slice(0, 4).map(m => m.isError), [true, true, true, true]);
	// Neither another valid finding nor a correction of only one rejection clears the others.
	const critical = { ...valid, severity: "critical", title: "Critical A", line: 1 };
	answers.push([call("git", { operation: "diff" }), call("log_an_issue", critical)],
		[call("log_an_issue", { ...valid, severity: "low", title: "Unrelated B" })], [finish],
		[call("log_an_issue", { ...valid, title: "Rejected C", line: 3 })],
		[call("log_an_issue", { ...critical, file: "code", retryId: 1 })],
		[call("finish_review", { summary: "still missing C", limits: [] })],
		[call("log_an_issue", { ...valid, title: "Rejected C", file: "code", line: 3, retryId: 2 })],
		[call("finish_review", { summary: "all recorded", limits: [] })]);
	const retried = await execute();
	assert.equal(retried.details.summary, "all recorded");
	assert.deepEqual(retried.details.findings.map(f => f.severity), ["low", "critical", "high"]);
	assert.match(JSON.stringify(transcripts.at(-5)?.messages.at(-1)), /pending retryId before finishing: 1/);
	assert.match(JSON.stringify(transcripts.at(-2)?.messages.at(-1)), /pending retryId before finishing: 2/);
	assert.ok(Value.Check(resultSchema, retried.result));
	answers.push([call("git", { operation: "diff" }), call("ls", { side: "base" }), call("find", { pattern: "co?e" }),
		call("grep", { pattern: "^FEATURE", path: "code", ignoreCase: true }), call("grep", { pattern: "[" })],
		[call("finish_review", { summary: "Inspected files", limits: [] })]);
	const discovered = await execute();
	assert.equal(discovered.result.status, "completed");
	const discovery = reviewReplies(discovered.details.sessionId).slice(-5, -1);
	assert.deepEqual(discovery.map(m => m.role === "toolResult" && m.isError), [false, false, false, true]);
	assert.match(JSON.stringify(discovery[3]), /Invalid regex/);
	assert.deepEqual(discovery.slice(0, 3).map(m => m.role === "toolResult" && m.content[0].type === "text" && m.content[0].text),
		["Empty directory", "code", "code:1:feature text\n"]);
	answers.push([call("git", { operation: "diff", path: "code", context: 0 }), call("git", { operation: "log" }),
		call("git", { operation: "blame", path: "code" })],
		[call("git", { operation: "push" }), call("git", { operation: "log", args: ["--all"] }),
			call("git", { operation: "blame" }), call("git", { operation: "blame", path: "code", start: 0 }),
			call("git", { operation: "diff", path: "code", context: 201 })],
		[call("finish_review", { summary: "Inspected history", limits: [] })]);
	const inspectedRun = await execute();
	assert.equal(inspectedRun.result.status, "completed");
	const replies = reviewReplies(inspectedRun.details.sessionId);
	const inspected = replies.slice(0, 3);
	assert.deepEqual(inspected.map(m => m.role === "toolResult" && m.isError), [false, false, false]);
	assert.match(JSON.stringify(inspected[0]), /\+feature text/);
	assert.match(JSON.stringify(inspected[1]), /add code/);
	assert.match(JSON.stringify(inspected[2]), /1\) feature text/);
	assert.ok(replies.slice(3, -1).every(m => m.isError));
	assert.equal(replies.slice(3, -1).length, 5);
	const empty = call("finish_review", { summary: "Checked code", limits: [] });
	answers.push([call("git", { operation: "changes" })], [empty], [call("git", { operation: "diff" })], [empty]);
	assert.equal((await execute()).details.outcome, "clean");
	assert.match(JSON.stringify(transcripts.at(-2)!.messages.at(-1)), /Missing complete git diff/);
	// A report printed as text is not accepted, but the same session can still submit it.
	answers.push([call("git", { operation: "diff" })], [], [empty]); // [] stops with text only.
	const nudged = await execute();
	assert.equal(nudged.details.outcome, "clean", nudged.details.summary);
	assert.match(JSON.stringify(transcripts.at(-1)!.messages.at(-1)), /call finish_review alone/);
	for (const bad of [[], [call("bash", {})], [finish]]) {
		const before = transcripts.length;
		const billed: number = accounted;
		answers.push(...Array.from({ length: 6 }, () => bad));
		const failure = await execute();
		assert.equal(failure.result.status, "failed");
		assert.equal(failure.details.rereview, true);
		assert.equal(failure.details.outcome, "failed");
		const last = open(failure.details.sessionId).getLeafEntry();
		assert.equal(last?.type, "custom_message");
		assert.equal(last.content, failure.details.summary);
		assert.deepEqual(transcripts[before].messages.map(m => m.role), ["system", "user"]);
		assert.match(failure.details.summary, /correction limit/);
		assert.equal(accounted - billed, 6);
		assert.match(JSON.stringify(transcripts.at(-1)), /R1-F1/);
	}

	const abort = new AbortController();
	let pendingRole: string | undefined;
	answers.push(() => {
		const pending = open(history(join(cwd, ".git/pi-review")).at(-1)!.sessionId!);
		pendingRole = pending.buildSessionContext().messages.at(-1)?.role;
		abort.abort();
		return "interrupted";
	});
	const cancelled = await execute(abort.signal);
	assert.equal(pendingRole, "user");
	assert.equal(cancelled.details.status, "cancelled");
	assert.match(JSON.stringify(open(cancelled.details.sessionId).getLeafEntry()), /Review cancelled/);

	answers.push("offline", "offline", "offline", "offline");
	ctx.sessionManager = SessionManager.create(ctx.cwd);
	const failed = await execute();
	assert.match(failed.details.summary, /offline/);
	assert.ok(failed.details.sessionId);
	assert.ok(SessionManager.findById(cwd, failed.details.sessionId));
	const sessions = await SessionManager.list(cwd);
	assert.equal(sessions.length, 1);
	assert.equal(sessions[0].id, failed.details.sessionId);

	ctx.sessionManager = SessionManager.inMemory(ctx.cwd);
	const ephemeral = await execute();
	assert.match(ephemeral.details.summary, /offline/);
	assert.equal(ephemeral.details.sessionId, undefined);
	assert.equal((await SessionManager.list(cwd)).length, 1);

	// Pi indexes a subdirectory separately even though Git history is shared at the root.
	const subdir = join(cwd, "subdir");
	mkdirSync(subdir);
	for (const dir of [undefined, parent.getSessionDir()]) {
		ctx.cwd = subdir;
		ctx.sessionManager = SessionManager.create(subdir, dir);
		ctx.sessionManager.appendMessage({ role: "user", content: "Work in progress", timestamp: Date.now() });
		const ui = { theme, notify() {}, setStatus() {}, setWidget() {} };
		await manualReview(commands.review, { ...ctx, ui });
		const link = ctx.sessionManager.getLeafEntry();
		assert.equal(link?.type, "custom");
		const { sessionId: id } = link.data as { sessionId: string };
		const file = SessionManager.findById(subdir, id, dir);
		assert.ok(file);
		const working = ctx.sessionManager.getSessionFile()!;
		const delta = statSync(working).mtimeMs - statSync(file).mtimeMs;
		assert.ok(delta >= 0);
		// Pi sorts by mtime alone; tie-breaking is not part of its contract.
		if (delta > 0) assert.equal(SessionManager.continueRecent(subdir, dir).getSessionFile(), working);
		assert.ok((await SessionManager.list(subdir, dir)).some(s => s.id === id && s.cwd === subdir));
	}
});

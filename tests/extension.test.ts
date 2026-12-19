import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { createAgentSession, createCodemodeExtension, DefaultResourceLoader, FooterComponent, initTheme, isToolCallEventType, SessionManager, SettingsManager, Theme } from "@earendil-works/pi-coding-agent";
import { backgroundAnsi, Container, getKeybindings, parseColor, stripTerminalSequences, visibleWidth, type Component, type TuiMouseEvent } from "@earendil-works/pi-tui";
import { duration, reviewCard } from "../src/card.ts";
import { history } from "../src/history.ts";
import type { Result } from "../src/schema.ts";
import { taskSummary } from "../src/summary.ts";
import { validateToolArguments, type Context, type ToolCall } from "@earendil-works/pi-ai";
import { Value } from "typebox/value";
import extension, { parseSettings } from "../src/index.ts";

// Node runs this file in its own process. Exercise the parent entrypoint even in a child CI shell.
delete process.env.PI_DELEGATE_CHILD;
delete process.env.PI_REVIEW_WRAPPER_ACTIVE;

test("manifest loads in an isolated Pi instance", async t => {
	const agentDir = mkdtempSync(join(tmpdir(), "pi-review-load-"));
	t.after(() => rmSync(agentDir, { recursive: true, force: true }));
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
	assert.deepEqual([...extensions[0].tools.keys()], ["review"]);
});

for (const mode of ["on", "only"] as const) test(`codemode ${mode}: review stays declared to the model but unavailable to scripts`, async t => {
	const cwd = mkdtempSync(join(tmpdir(), "pi-review-codemode-"));
	t.after(() => rmSync(cwd, { recursive: true, force: true }));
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
	assert.ok(declared.has("review"));
	assert.equal(declared.has("read"), mode === "on");
});

test("compact review parameters retain argument shapes and enforce limits before accessing Git", async t => {
	isolatedAgentDir(t); // User Bash-only settings would bypass custom inspection validation.
	const tools: Record<string, any> = {};
	extension({ registerTool(tool: any) { tools[tool.name] = tool; }, on() {}, registerCommand() {} } as any);
	const { name, description, parameters, promptSnippet, promptGuidelines } = tools.review;
	const declaration = JSON.stringify({ name, description, parameters });
	assert.ok(declaration.length < 600);
	// Bound the always-present parent context, not just the tool declaration.
	assert.ok(declaration.length + promptSnippet.length + promptGuidelines.join(" ").length < 900);
	assert.doesNotMatch(promptGuidelines.join(" "), /review_resolve|validation/);
	const parse = (args: ToolCall["arguments"]) => validateToolArguments(tools.review, { type: "toolCall", id: "id", name, arguments: args });
	const review = { cwd: ".", base: "main", requirements: "spec", focus: ["API"] };
	assert.deepEqual(parse(review), review);
	assert.throws(() => parse({ validation: [{ check: "test", result: "passed" }] }), /validation/);
	const run = (args: ToolCall["arguments"]) => tools.review.execute("id", parse(args));
	await assert.rejects(run({ focus: Array(17).fill("x") }), /focus.*16/);
	await assert.rejects(run({ requirements: "x".repeat(16001) }), /requirements.*16000/);
	await assert.rejects(run({ focus: [" "] }), /focus/);
	const tool = { name: "inspect_types", description: "Read installed types", command: "head types.d.ts" };
	assert.deepEqual(parse({ tools: [tool] }), { tools: [tool] });
	assert.throws(() => parse({ tools: [{ ...tool, args: [] }] }), /args/);
	await assert.rejects(run({ tools: [tool, tool] }), /Duplicate/);
	for (const name of ["git", "finish_review", "log_an_issue"]) {
		await assert.rejects(run({ tools: [{ ...tool, name }] }), /reserved/);
	}
	await assert.rejects(run({ tools: Array(9).fill(tool) }), /tools.*8/);
	for (const invalid of [{ name: "x y" }, { name: "a".repeat(65) }, { description: " " }, { command: "\n" }, { command: "a\0b" }]) {
		await assert.rejects(run({ tools: [{ ...tool, ...invalid }] }), /tools/);
	}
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
	extension({ registerCommand(name: string, command: any) { commands[name] = command; }, on() {}, registerTool() {} } as any);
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
	assert.deepEqual(JSON.parse(edits[0]), { fullRounds: 9, mediumLimit: 2, taskSummary: "compact", bashOnly: false });
	assert.equal(JSON.parse(edits[1]).thinking, "low");
	assert.equal(readFileSync(join(agentDir, "review.json"), "utf8"), edits[1]);
	assert.deepEqual(notices, [`Saved ${join(agentDir, "review.json")}`]);
});

test("settings are strict, optional, and cannot inject custom tools", () => {
	assert.equal(parseSettings('{"model":"test/reviewer","thinking":"high"}').fullRounds, 9);
	for (const bad of [{ model: "oops" }, { bashOnly: "true" }, { tools: ["bash"] }, { mediumLimit: -1 }, { thinking: "oops" }, { taskSummary: "always" }]) {
		assert.throws(() => parseSettings(JSON.stringify(bad)));
	}
});

const testTheme = (appearance: "dark" | "light") => new Theme({
	text: 7, toolTitle: 7, toolOutput: 7, error: 1, success: 2, warning: 3, mdLink: 4, accent: 5,
	muted: 8, dim: 8, customMessageLabel: 8, thinkingXhigh: 5,
} as any, { selectedBg: 4, toolPendingBg: 0, toolSuccessBg: 2, toolErrorBg: 1, customMessageBg: 5 } as any, "truecolor", { appearance });
const theme = testTheme("dark");
const renderContext = {
	args: {}, state: {}, outputPad: 1, isPartial: false, durationMs: undefined as number | undefined,
	keyText: (id: string) => id === "app.tools.expand" ? "alt+o" : "",
};

test("compact previews wrap to three rows without clearing the background at the ellipsis", () => {
	const width = (process.stdout.columns || 80) - 4; // Pi notice and panel each reserve two columns.
	const long = "界".repeat(width * 2);
	const r: Result = {
		status: "completed", outcome: "incomplete", rereview: true, round: 1, scope: "full",
		base: "a".repeat(40), head: "b".repeat(40), model: "test/model", report: "comment.md",
		summary: long, limits: [long], findings: [],
	};
	const groups = [{ cwd: "/tmp/sample", target: "main", rounds: [{ r, durationMs: 100 }] }];
	const rows = taskSummary(groups, "compact", theme).split("\n").filter(line => line.includes("界"));
	assert.equal(rows.length, 6);
	assert.ok(rows[2].includes("…") && rows[5].includes("…"));
	for (const row of rows) {
		assert.equal(visibleWidth(row), width + 2);
		assert.doesNotMatch(row, /\x1b\[(?:0|49)m./);
	}
});

test("one recap per worktree keeps the latest verdict separate from earlier gaps", () => {
	const attempt = (base: string, head: string, seconds: number, limits: string[] = []) => ({
		durationMs: seconds * 1000,
		r: { base, head, limits, status: "completed", outcome: limits.length ? "incomplete" : "clean", rereview: !!limits.length,
			round: 1, scope: "full", model: "test/model", summary: `Reviewed ${head}`, report: "comment.md", findings: [] } satisfies Result,
	});
	const cwd = "/tmp/example";
	const first = attempt("base1", "head1", 143, ["Missing Codemode"]);
	const retry = attempt("base1", "head1", 99, ["Missing Codemode", "Missing pi-tui"]);
	const groups = [
		{ cwd, target: "base1", rounds: [first, retry] },
		{ cwd: "/tmp/other", target: "main", rounds: [attempt("main", "other", 50)] },
		{ cwd, target: "base2", rounds: [attempt("base2", "head2", 145)] },
		{ cwd, target: "base3", rounds: [attempt("base3", "head3", 100)] },
	];
	for (const mode of ["compact", "issues", "detailed"] as const) {
		const text = stripTerminalSequences(taskSummary(groups, mode, theme));
		assert.equal(text.match(/\[review summary\]/g)?.length, mode === "issues" ? 1 : 2);
		if (mode === "detailed") {
			assert.match(text, /\[review summary\] ✓ Clean\s+4 reviews · 8m 7s.*Latest · Round 1.*0 findings.*base3…head3.*Reviewed head3/s);
		} else assert.match(text, /\[review summary\] ✓ Clean · head3.*4 reviews · 8m 7s · 0 findings on latest.*Reviewed head3/s);
		assert.match(text, /Earlier coverage gaps · resolution unconfirmed.*Missing Codemode.*Missing pi-tui/s);
		assert.doesNotMatch(text, /Re-review required|comment\.md/);
		if (mode === "detailed") assert.match(text, /Round 1 \(retry\).*Reviewed head1/s);
		else {
			assert.match(text, /base1…head1 +Incomplete \(2 attempts\).*base2…head2 +✓ Clean.*base3…head3 +✓ Clean/s);
			assert.equal(text.match(/Missing Codemode/g)?.length, 1);
		}
	}
	const oneCycle = (base: string, head: string) => stripTerminalSequences(taskSummary([
		{ cwd, target: "main", rounds: [first, attempt(base, head, 2)] },
	], "issues", theme));
	assert.equal(oneCycle("base1", "head1"), "");
	assert.match(oneCycle("base2", "head1"), /resolution unconfirmed/);
	assert.match(oneCycle("base1", "head2"), /resolution unconfirmed/);

	const blocked = { ...first, r: { ...first.r, blocked: true, rereview: false } };
	for (const mode of ["compact", "issues", "detailed"] as const) {
		const repeated = stripTerminalSequences(taskSummary([{ cwd, target: "main", rounds: [first, blocked] }], mode, theme));
		if (mode === "detailed") assert.match(repeated, /Next +Blocked.*Latest · Round 1 \(retry\).*Coverage limit\s+Missing Codemode/s);
		else assert.match(repeated, /Limit: Missing Codemode.*Blocked/s);
		assert.doesNotMatch(repeated, /Earlier limit|resolution unconfirmed/);
		assert.equal(repeated.match(/Missing Codemode/g)?.length, mode === "detailed" ? 2 : 1);
	}
	const mixed = stripTerminalSequences(taskSummary([{ cwd, target: "main", rounds: [retry, blocked] }], "compact", theme));
	assert.equal(mixed.match(/Missing Codemode/g)?.length, 1);
	assert.match(mixed, /resolution unconfirmed\s+• Missing pi-tui/);
});

test("detailed recap leads with the latest action and keeps every attempt's evidence", () => {
	const r: Result = {
		status: "completed", outcome: "changes_required", rereview: true, round: 1, scope: "full",
		base: "base", head: "first", model: "test/model", report: "comment.md", summary: "First pass", limits: [],
		findings: Array.from({ length: 5 }, (_, i) => ({
			id: `R1-F${i + 1}`, severity: "high", title: `Issue ${i + 1}`, evidence: `Evidence ${i + 1}`, file: "code.ts", line: i + 1,
		})),
	};
	const latest = { ...r, round: 2, head: "second", summary: "Checked fixes", findings: [{ ...r.findings[0], id: "R2-F1" }] };
	const render = (last: Result) => stripTerminalSequences(taskSummary([{ cwd: "/tmp/tree", target: "main",
		rounds: [{ r, durationMs: 85000 }, { r: last, durationMs: 57000 }],
	}], "detailed", theme));
	const text = render(latest);
	assert.match(text, /Changes required\s+2 reviews · 2m 22s\s+\/tmp\/tree vs main\s+Next +Re-review after fixes/s);
	assert.match(text, /Latest · Round 2 +─+ +1 finding\s+base…second · full · test\/model · 57s\s+Checked fixes.*R2-F1.*Evidence 1/s);
	assert.match(text, /R2-F1.*Earlier · Round 1 +─+ +5 findings\s+Changes required.*First pass.*R1-F5.*code.ts:5\s+Evidence 5/s);
	assert.equal(text.match(/Next/g)?.length, 1);
	assert.doesNotMatch(text, /Not reported again|comment\.md/);
	const clean: Result = { ...latest, outcome: "clean", rereview: false, findings: [] };
	assert.match(render(clean), /Checked fixes\s+Not reported again: R1-F1, R1-F2, R1-F3, R1-F4, R1-F5.*Earlier · Round 1.*Evidence 5/s);
	assert.doesNotMatch(render(clean), /Next|Re-review/);
	assert.doesNotMatch(render({ ...clean, scope: "fix" }), /Not reported again/);
});

test("review renderer adapts to terminal width, expansion and review policy", () => {
	const tools: Record<string, any> = {};
	extension({ registerTool(tool: any) { tools[tool.name] = tool; }, on() {}, registerCommand() {} } as any);
	const tool = tools.review;
	assert.equal(tool.renderShell, "self");
	assert.deepEqual(tool.renderCall({}, theme, renderContext).render(80), []);

	const result: Result = {
		status: "completed", outcome: "changes_required", rereview: true, round: 3, scope: "fix",
		base: "a".repeat(40), head: "b".repeat(40), model: "test/model", summary: "Summary", report: "comment.md", limits: [],
		findings: Array.from({ length: 5 }, (_, i) => ({
			id: `R3-F${i + 1}`, severity: i ? "high" : "medium", title: "Session 界 expired", evidence: "Evidence",
			file: "src/auth.ts", line: 42,
		})),
	};
	const card = (details: Result, expanded = false, context = renderContext): Component =>
		tool.renderResult({ details, content: [] }, { expanded, isPartial: false }, theme, context);
	const view = (component: Component, width = 86) => component.render(width).map(stripTerminalSequences).join("\n");
	const collapsed = card(result);
	const groups = [{ cwd: "/tmp/sample", target: "main", rounds: [{ r: result, durationMs: 100 }] }];
	for (const [appearance, background, label] of [["dark", "#162e56", "#b0ccfa"], ["light", "#e7effb", "#2457ad"]] as const) {
		const palette = testTheme(appearance);
		const saved = reviewCard(result, palette, { expanded: true, saved: true, outputPad: 1, key: "" });
		const summary = taskSummary(groups, "compact", palette);
		for (const lines of [saved.render(80), summary.split("\n")]) {
			const bg = backgroundAnsi(parseColor(background), palette.getColorMode());
			assert.ok(lines.every(line => line.startsWith(bg)));
			assert.ok(lines[1].includes(palette.style("[review summary]", { fg: parseColor(label), bold: true })));
			assert.ok(lines[1].includes(palette.style("Changes required", { fg: "warning", bold: true })));
		}
	}
	const recap = taskSummary(groups, "compact", theme);
	const compact = stripTerminalSequences(recap);
	assert.match(compact, /\[review summary\] Changes required.*R3-F1 +medium +Session 界 expired\s+src\/auth.ts:42.*R3-F3.*… 2 more/s);
	assert.doesNotMatch(compact, /R3-F4|Evidence|comment.md|[╭╰│]/);
	const wide = view(collapsed);
	assert.doesNotMatch(wide, /test\/model ·|thinking:/);
	const details = {
		status: "running", round: 3, scope: "fix", head: result.head, model: "local-review/gpt-6.3-astra",
		thinking: "xhigh", count: 0, toolCalls: 12, elapsed: "1m 21s",
	};
	const startup = { ...renderContext, args: { cwd: "worktree" }, state: {}, isPartial: true, executionStarted: true };
	const header = tool.renderCall(startup.args, theme, startup);
	assert.equal(header.render(80).length, 1);
	assert.match(view(header), /\[review\] +worktree/);
	const pending = { content: [{ type: "text", text: "Starting review · 1s elapsed" }] };
	assert.match(view(tool.renderResult(pending, startup, theme, startup)), /Starting review/);
	assert.match(view(header), /\[review\] +worktree/);
	const started = tool.renderResult({ details, content: [] }, startup, theme, startup);
	assert.deepEqual(header.render(80), []);
	assert.match(view(started), /worktree/);
	const live: Component = tool.renderResult({ details, content: [] }, { isPartial: true }, theme, renderContext);
	const progress = view(live, 80);
	for (const width of [80, 160]) {
		assert.match(view(live, width), /\[review\] ● Running · Round 3 · fix · 1m 21s · 12 tool calls · 0 findings/);
	}
	assert.match(progress, /bbbbbbbbbb · local-review\/gpt-6.3-astra · thinking: xhigh/);
	assert.ok(live.render(80).every(line => line.includes(theme.getBgAnsi("toolPendingBg"))));
	assert.doesNotMatch(progress, /Clean|No findings|Re-review|details/);
	assert.match(view(live, 55), /Round 3 · fix *\n +1m 21s · 12 tool calls · 0 findings\s+bbbbbbbbbb/);
	assert.match(view(live, 55), /gpt-6.3-astra\s+thinking: xhigh/);
	assert.match(view(live, 26), /1m 21s · 12 tool calls *\n +0 findings/);
	for (const width of [1, 8, 22, 38, 55, 80, 120]) {
		for (const line of live.render(width)) assert.ok(visibleWidth(line) <= width);
	}
	assert.equal(view(live, 80), progress);
	for (const [durationMs, expected] of [[372, "372ms"], [9500, "9s"], [81400, "1m 21s"], [3723000, "1h 2m 3s"]] as const) {
		assert.ok(view(card(result, false, { ...renderContext, durationMs })).includes(`Round 3 · fix · ${expected}`));
	}
	assert.match(wide, /\[review\] Changes required · Round 3 · fix/);
	assert.match(wide, /R3-F1 +medium +Session 界 expired +src\/auth.ts:42/);
	assert.match(wide, /… 1 more/);
	const aligned = view(card({ ...result, findings: [result.findings[0], { ...result.findings[1], id: "R3-F10", title: "Short" }] }));
	const columns = aligned.split("\n").filter(line => line.includes("src/auth.ts")).map(line => visibleWidth(line.split("src/auth.ts")[0]));
	assert.equal(columns.length, 2);
	assert.equal(columns[0], columns[1]);
	assert.match(wide, /5 findings · Re-review after fixes +alt\+o details/);
	assert.doesNotMatch(wide, /R3-F5|Evidence|Summary|comment.md/);
	assert.match(view(collapsed, 44), /expired *\n +src\/auth.ts:42/);
	assert.equal(view(collapsed), wide);
	const expanded = view(card(result, true));
	for (const text of ["R3-F5", "Evidence", "Summary", "comment.md", "alt+o collapse"]) assert.ok(expanded.includes(text));
	const clean = view(card({ ...result, outcome: "clean", findings: [], rereview: false }));
	assert.equal(clean.split("\n").filter(line => line.trim()).length, 2);
	assert.ok(card({ ...result, outcome: "clean", findings: [] }).render(80).every(line => line.includes(theme.getBgAnsi("toolSuccessBg"))));
	assert.match(clean, /✓ Clean/);
	assert.match(clean, /No findings/);
	const limited = view(card({ ...result, outcome: "incomplete", findings: [], limits: ["Missing context"], rereview: false }));
	assert.match(limited, /Incomplete/);
	assert.match(limited, /Limit: Missing context/);
	assert.doesNotMatch(limited, /Clean|Re-review/);
	for (const status of ["failed", "cancelled"] as const) {
		const error = card({ ...result, status, outcome: "failed", findings: [] });
		assert.ok(error.render(80).every(line => line.includes(theme.getBgAnsi("toolErrorBg"))));
		const text = view(error);
		assert.match(text, status === "failed" ? /× Failed/ : /× Cancelled/);
		assert.match(text, /Re-review required/);
		assert.match(text, /Summary/);
	}
	const long = card({ ...result, rereview: false, findings: [{ ...result.findings[0], evidence: "界".repeat(150), file: "dir/".repeat(50) }] },
		true, { ...renderContext, args: { cwd: "test\npath\x1b[2J" }, outputPad: 3, keyText: () => "" });
	assert.match(view(long), /test path \[2J/);
	assert.doesNotMatch(view(long), /collapse|Re-review/);
	for (const width of [1, 8, 22, 40, 55, 56, 80, 120]) {
		for (const line of long.render(width)) assert.ok(visibleWidth(line) <= width, `overflow at ${width}: ${line}`);
	}
	const raw = { content: [{ type: "text", text: "Reviewing round 1" }] };
	assert.match(view(tool.renderResult(raw, { isPartial: true }, theme, renderContext)), /Reviewing round 1/);
	const failure = { content: [{ type: "text", text: "Empty patch" }] };
	assert.match(view(tool.renderResult(failure, {}, theme, { ...renderContext, isError: true })), /\[review\]\s+Empty patch/);
});

function call(name: string, args: object) {
	return { type: "toolCall", name, id: `call-${name}`, arguments: args };
}

function isolatedAgentDir(t: TestContext) {
	const cwd = mkdtempSync(join(tmpdir(), "pi-review-loop-"));
	const old = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = cwd;
	t.after(() => {
		if (old) process.env.PI_CODING_AGENT_DIR = old; else delete process.env.PI_CODING_AGENT_DIR;
		rmSync(cwd, { recursive: true, force: true });
	});
	return cwd;
}

function featureRepo(t: TestContext) {
	const cwd = isolatedAgentDir(t);
	const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.org", "-c", "commit.gpgSign=false", ...args], { cwd });
	git("init", "-q", "-b", "main");
	git("commit", "--allow-empty", "-qm", "initial");
	git("checkout", "-qb", "feature");
	writeFileSync(join(cwd, "code"), "feature text\n");
	git("add", "code"); git("commit", "-qm", "add code");
	return { cwd, git };
}

async function bashSession(t: TestContext) {
	const { cwd, git } = featureRepo(t);
	const tree = join(cwd, "reviewer's worktree $HOME");
	git("worktree", "add", "--detach", "-q", tree);
	writeFileSync(join(tree, "types.d.ts"), "live dependency");
	const commands: { command: string; timeout?: number }[] = [];
	const settingsManager = SettingsManager.inMemory({ packages: [] });
	const resourceLoader = new DefaultResourceLoader({
		cwd, agentDir: cwd, settingsManager, noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
		extensionFactories: [extension, pi => {
			pi.on("tool_call", async event => {
				if (!isToolCallEventType("bash", event)) return;
				commands.push(event.input);
				if (event.input.command.includes("forbidden")) return { block: true, reason: "Blocked by hook" };
			});
		}],
	});
	await resourceLoader.reload();
	const { session } = await createAgentSession({ cwd, agentDir: cwd, resourceLoader, settingsManager, sessionManager: SessionManager.inMemory(cwd) });
	t.after(() => session.dispose());
	await session.bindExtensions({});
	const registry = session.extensionRunner.getModelRegistry();
	const model = registry.getAll()[0];
	session.agent.state.model = model;
	const review = session.agent.state.tools.find(tool => tool.name === "review")!;
	const tools = [
		{ name: "inspect_types", description: "Read installed types", command: "head types.d.ts" },
		{ name: "denied", description: "Blocked command", command: "echo forbidden" },
		{ name: "large", description: "Long output", command: "printf '%20000s' x; exit 7" },
		{ name: "unused", description: "Not needed", command: "echo unused" },
	];
	const diff = call("git", { operation: "diff" });
	const finish = call("finish_review", { summary: "Reviewed types", count: 0, limits: [] });
	const answers: (ReturnType<typeof call> | { type: "text"; text: string })[][] = [];
	const transcripts: Context[] = [];
	const message = { role: "assistant", api: model.api, provider: model.provider, model: model.id, stopReason: "toolUse", timestamp: Date.now(),
		usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
	t.mock.method(registry, "streamSimple", (_model: unknown, context: Context) => {
		transcripts.push(structuredClone(context));
		const content = answers.shift()!;
		return { result: async () => ({ ...message, content, stopReason: content[0].type === "text" ? "stop" : "toolUse" }) };
	});
	const run = (args: object) => {
		const input = { cwd: tree, base: "main", ...args };
		session.agent.state.messages.push({ ...message, content: [call("review", input)] } as any);
		return review.execute("call-review", input);
	};
	const reaches = session.getAllTools().find(tool => tool.name === "review")!.reachesTools!;
	return { cwd, tree, git, session, commands, tools, diff, finish, answers, transcripts, run, reaches, usage: message.usage, model };
}

test("custom inspections use Pi's Bash hooks, only on demand and only for one review", async t => {
	const { session, commands, tools, diff, finish, answers, transcripts, run, reaches } = await bashSession(t);
	assert.deepEqual(reaches({}), []);
	assert.deepEqual(reaches({ tools }), ["bash"]);
	answers.push([call("inspect_types", { command: "echo override" }), call("inspect_types", {}), call("denied", {}), call("large", {})],
		[finish], [diff], [finish], [call("inspect_types", {}), diff], [finish]);
	const first = await run({ tools });
	assert.equal(first.details.outcome, "clean", first.details.summary);
	assert.deepEqual(commands.map(c => c.timeout), [15, 15, 15]);
	assert.doesNotMatch(JSON.stringify(transcripts[0]), /head types|echo forbidden/);
	assert.match(transcripts[0].systemPrompt!, /live environment/);
	const results = transcripts[1].messages.filter(m => m.role === "toolResult");
	assert.deepEqual(results.map(m => m.isError), [true, false, true, true]);
	assert.match(JSON.stringify(results[1]), /live dependency/);
	assert.match(JSON.stringify(results[2]), /Blocked by hook/);
	assert.match(JSON.stringify(results[3]), /Truncated.*code 7/);
	assert.ok(JSON.stringify(results[3]).length < 17000);
	assert.match(JSON.stringify(transcripts[2].messages.at(-1)), /Missing complete git diff/);
	assert.equal((await run({})).details.outcome, "clean");
	assert.equal(commands.length, 3);
	assert.ok(!transcripts[4].tools?.some(tool => tool.name === "inspect_types"));
	const runs = history(dirname(first.details.report));
	assert.equal(runs.length, 2);
	assert.doesNotMatch(JSON.stringify(runs), /inspect_types|head types/);

	// Exercise Pi's real nested-tool failure path with Bash disabled, not just a hook denial.
	session.setActiveToolsByName(["review"]);
	assert.ok(!session.getCallableToolNames().includes("bash"));
	answers.push([call("inspect_types", {}), diff], [finish]);
	const disabled = await run({ tools });
	assert.equal(disabled.details.status, "completed", disabled.details.summary);
	const unavailable = transcripts.at(-1)!.messages.at(-2)!;
	assert.ok(unavailable.role === "toolResult" && unavailable.isError);
	assert.match(JSON.stringify(unavailable.content), /bash.*not found/i);
	assert.equal(commands.length, 3);
});

test("Bash only replaces every tool, retains Pi hooks and validates reports after all diff pages", async t => {
	const { cwd, tree, git, session, commands, tools, diff, answers, transcripts, run, reaches, usage, model } = await bashSession(t);
	writeFileSync(join(cwd, "review.json"), '{"bashOnly":true}');
	assert.deepEqual(reaches({}), ["bash"]);
	writeFileSync(join(tree, "code"), "x".repeat(18000) + "last page\n");
	git("-C", tree, "commit", "-qam", "long patch");
	writeFileSync(join(tree, "code"), "uncommitted");
	const finding = { severity: "high", title: "Broken", evidence: "Missing type", file: "code", line: 1 };
	const report = (findings: object[]) => [{ type: "text" as const, text: JSON.stringify({ summary: "Checked types", limits: [], findings }) }];
	answers.push(report([]), [diff, call("inspect_types", {}), call("bash", { command: "echo forbidden" }), call("bash", { command: "head types.d.ts" })],
		report([finding, { ...finding, file: "../code" }]), report([finding]));
	const bash = await run({ tools });
	assert.equal(bash.details.outcome, "changes_required", bash.details.summary);
	assert.deepEqual(bash.details.findings, [{ ...finding, id: "R1-F1" }]);
	assert.deepEqual(commands.map(c => c.timeout), [15, 15]);
	const context = transcripts.at(-2)!;
	assert.deepEqual(context.tools?.map(tool => tool.name), ["bash"]);
	assert.doesNotMatch(context.systemPrompt!, /finish_review|log_an_issue|No shell/);
	assert.match(JSON.stringify(context.messages), /diff --git a\/code.*last page/);
	assert.doesNotMatch(JSON.stringify(context.messages), /uncommitted/);
	const shellResults = context.messages.filter(m => m.role === "toolResult");
	assert.deepEqual(shellResults.map(m => m.isError), [true, true, true, false]);
	assert.match(JSON.stringify(shellResults), /Blocked by hook.*live dependency/);

	usage.totalTokens = model.contextWindow - 1000;
	answers.push([{ type: "text", text: "next" }], report([finding]));
	const partial = await run({});
	assert.equal(partial.details.blocked, true);
	assert.match(partial.details.limits[0], /complete git diff: 1.*context/);
	assert.equal(partial.details.findings.length, 1);

	session.setActiveToolsByName(["review"]);
	await assert.rejects(run({}), /requires an enabled Bash tool/);
});

test("Bash-only partial reports still get correction turns when the diff exceeds the turn limit", async t => {
	const { cwd, tree, git, answers, run, transcripts } = await bashSession(t);
	writeFileSync(join(cwd, "review.json"), '{"bashOnly":true}');
	writeFileSync(join(tree, "code"), "line\n".repeat(200000));
	git("-C", tree, "commit", "-qam", "large diff");
	const next = [{ type: "text" as const, text: "next" }];
	const report = { summary: "Checked code", findings: [], limits: [] };
	// The first partial submission and its first four corrections are invalid.
	answers.push(...Array(59).fill(next), [{ type: "text", text: JSON.stringify(report) }]);
	const result = await run({});
	assert.equal(result.details.outcome, "incomplete", result.details.summary);
	assert.equal(result.details.blocked, true);
	assert.match(result.details.limits[0], /turn limit/);
	assert.match(JSON.stringify(transcripts[54].messages.at(-1)), /turn limit/);
	assert.match(JSON.stringify(transcripts[59].messages.at(-1)), /valid review JSON/);
});

test("clickable status follows live tool and command reviews, including retries and cycle resets", async t => {
	const { cwd, git } = featureRepo(t);
	let tool: any, command: any;
	extension({ registerTool(value: any) { tool = value; }, registerCommand(name: string, value: any) {
		if (name === "review") command = value;
	}, on() {}, appendUsage() {} } as any);
	initTheme("dark");
	let details: Component | undefined, opened = 0;
	const statuses = new Map([["first", "界  cache"], ["tasks", "Tasks 2"]]);
	const dock = new Container();
	const session = { sessionManager: SessionManager.inMemory(cwd), state: {}, getContextUsage() {} };
	const data = { getExtensionStatuses: () => statuses, getGitBranch: () => "feature", getAvailableProviderCount: () => 0, onBranchChange: () => () => {} };
	const original = new FooterComponent(session as any, data);
	dock.addChild(original);
	const tui = { children: [dock], terminal: { rows: 30 }, requestRender() {} };
	const ui = {
		theme, notify() {},
		setStatus(key: string, text: string) { statuses.set(key, text); },
		setWidget(_key: string, factory?: (t: typeof tui, palette: typeof theme) => Component) {
			if (factory) assert.deepEqual(factory(tui, theme).render(80), []);
		},
		setFooter(factory: () => Component) {
			dock.clear();
			dock.addChild(factory());
		},
		custom(factory: any, options: { overlay: boolean }) {
			assert.ok(options.overlay);
			opened++;
			return new Promise<void>(resolve => {
				details = factory(tui, theme, getKeybindings(), () => { details = undefined; resolve(); });
			});
		},
	};
	const line = (width = 80) => {
		const lines = dock.render(width);
		assert.deepEqual(lines, original.render(width));
		assert.equal(lines.length, 3);
		return stripTerminalSequences(lines[2]);
	};
	const screen = () => stripTerminalSequences(details!.render(100).join("\n"));
	const click = (x: number, button = "left", y = 2, width = 80) => dock.handleMouse({ type: "click", button, x, y, width, height: 3 } as TuiMouseEvent);
	const diff = call("git", { operation: "diff" });
	const finish = (count = 0) => call("finish_review", { count, summary: "Checked", limits: [] });
	const answers = [diff, call("log_an_issue", { title: "Missing timeout", severity: "high", file: "code", line: 1, evidence: "Never expires" }), finish(1)];
	const ctx = { cwd, ui, mode: "tui", sessionManager: SessionManager.inMemory(cwd), model: { provider: "fake", id: "test", reasoning: false },
		modelRegistry: { streamSimple: () => ({ result: async () => ({ role: "assistant", content: answers.splice(0, 1), stopReason: "toolUse" }) }) } };
	const live: string[] = [];
	await tool.execute("id", { cwd }, undefined, () => {
		if (!live.length) {
			assert.match(line(), /^界 cache \uf4af ● Round 1 · .* · 0 findings Tasks 2$/);
			assert.equal(click(8), undefined);
			assert.equal(click(visibleWidth(line()) - 4), undefined);
			assert.equal(click(10, "left", 1), undefined);
			assert.equal(click(10, "right"), undefined);
			assert.ok(click(19)?.handled);
			click(9);
		}
		live.push(screen());
	}, { ...ctx, cwd: tmpdir() });
	assert.equal(opened, 1);
	assert.match(live[0], /Running.*0 tool calls · 0 findings/);
	assert.match(live.at(-1)!, /3 tool calls · 1 finding.*Missing timeout.*code:1/s);
	assert.match(screen(), /\[review summary\].*Changes required.*Checked.*code:1.*Never expires/s);
	assert.ok(screen().includes(cwd));
	assert.doesNotMatch(screen(), /comment\.md/);
	assert.match(line(), /\uf4af 1 finding · 1 run · /);
	for (const width of [1, 8, 23]) assert.ok(visibleWidth(line(width)) <= width);
	details!.handleInput!("\x1b");
	assert.equal(details, undefined);
	await command.handler("", ctx);
	assert.match(line(), /× Failed · 2 runs/);
	answers.push(diff, finish());
	await command.handler("", ctx);
	const total = history(join(cwd, ".git", "pi-review")).reduce((sum, r) => sum + r.durationMs, 0);
	statuses.set("first", "New");
	assert.equal(line(), `New \uf4af ✓ Clean · 3 runs · ${duration(total)} Tasks 2`);
	line(7); // The review is entirely clipped.
	assert.equal(click(4, "left", 2, 7), undefined);
	line(18);
	assert.ok(click(4, "left", 2, 18)?.handled);
	assert.match(screen(), /✓ Clean · Round 2/);
	git("checkout", "-qb", "another-cycle");
	writeFileSync(join(cwd, "review.json"), JSON.stringify({ statusIcon: false }));
	answers.push(diff, finish());
	await command.handler("", ctx);
	assert.match(line(), /^New \[review\] ✓ Clean · 1 run · /);
	assert.match(screen(), /✓ Clean · Round 2/); // An open view stays pinned to the clicked attempt.
});

test("only current task review results reach the terminal once at settlement", async t => {
	const { cwd, git } = featureRepo(t);
	const tools: Record<string, any> = {}, commands: Record<string, any> = {}, events: Record<string, any> = {};
	extension({
		registerTool(tool: any) { tools[tool.name] = tool; },
		registerCommand(name: string, command: any) { commands[name] = command; },
		on(event: string, handler: any) { events[event] = handler; },
		appendUsage() {},
	} as any);
	const notices: string[] = [];
	const answers: ReturnType<typeof call>[] = [];
	const levels: string[] = [];
	const ctx = {
		cwd, sessionManager: SessionManager.inMemory(cwd), mode: "tui",
		ui: { theme, notify(message: string, level = "info") {
			notices.push(stripTerminalSequences(message));
			levels.push(level);
		}, setStatus() {}, setWidget(_key: string, factory?: (tui: unknown) => Component) {
			// A third-party footer must keep ownership of its rendering and mouse handling.
			const dock = new Container();
			dock.addChild(new Container());
			factory?.({ children: [dock] });
		}, setFooter() { assert.fail("Replaced a custom footer"); } },
		model: { provider: "fake", id: "test", reasoning: false },
		modelRegistry: { streamSimple: () => ({ result: async () => ({
			role: "assistant", content: answers.splice(0, 1), stopReason: "toolUse",
		}) }) },
	};
	const issue = call("log_an_issue", { title: "Expiry\ncheck", severity: "high", evidence: "No timeout" });
	const finish = (summary: string, count = 0, limits: string[] = []) => call("finish_review", { count, summary, limits, blocked: !!limits.length });
	const run = async (...calls: typeof answers) => {
		if (calls.length) answers.push(call("git", { operation: "diff" }), ...calls);
		return tools.review.execute("id", {}, undefined, undefined, ctx);
	};
	const mode = (taskSummary: string) => writeFileSync(join(cwd, "review.json"), JSON.stringify({ taskSummary }));
	const settle = () => events.agent_settled({}, ctx);
	await run(issue, finish("Original", 1));
	await events.agent_end?.({}, ctx);
	const clean = await run(finish("Checked again"));
	assert.doesNotMatch(JSON.stringify(clean), /Review summary|Original|Expiry/i);
	assert.equal(notices.length, 0);
	await settle();
	await settle();
	assert.equal(notices.length, 1);
	assert.match(notices[0], /\[review summary\] ✓ Clean.*Checked again.*Not reported again\s+R1-F1 +Expiry check.*Round 1: 1 finding → Round 2: ✓ Clean/s);
	assert.doesNotMatch(notices[0], /No timeout/);

	mode("detailed");
	await run(issue, finish("Third", 1));
	await run(finish("Limited", 0, ["Coverage gap"]));
	git("checkout", "-qb", "another-cycle");
	await run(finish("Different branch"));
	await settle();
	assert.equal(notices[1].match(/\[review summary\]/g)?.length, 1);
	assert.match(notices[1], /\[review summary\] ✓ Clean.*Different branch.*resolution unconfirmed.*Earlier · Round 4.*Incomplete.*Coverage limit\s+Coverage gap.*Earlier · Round 3.*No timeout/s);
	assert.doesNotMatch(notices[1], /Original|Not reported again|comment\.md/);

	mode("issues");
	await run(issue, finish("Old cycle", 1));
	git("checkout", "-qb", "other");
	await run(finish("New cycle"));
	await settle();
	assert.match(notices[2], /✓ Clean.*New cycle.*1 finding.*Old cycle.*Expiry check/s);
	assert.doesNotMatch(notices[2], /Not reported again/);
	await run(finish("Clean"));
	await settle();
	mode("off");
	await run(issue, finish("Hidden", 1));
	await settle();
	mode("compact");
	ctx.mode = "rpc";
	await run(finish("Noninteractive"));
	await settle();
	ctx.mode = "tui";
	await settle();
	assert.equal(notices.length, 3);

	answers.push(call("git", { operation: "diff" }), finish("Manual"));
	await commands.review.handler("", ctx);
	await settle();
	assert.equal(notices.length, 4);
	assert.equal(levels[3], "info");
	assert.match(notices[3], /Manual.*comment\.md/s);
	assert.match(notices[3], /\[review\] ✓ Clean/);
	assert.doesNotMatch(notices[3], /review summary/);

	mode("issues");
	await run(finish("Partial", 0, ["Missing file"]));
	await settle();
	assert.match(notices[4], /Incomplete.*Limit: Missing file.*Blocked · resolve before retrying/s);
	await run();
	await settle();
	assert.match(notices[5], /Failed.*Review failed/s);

	await commands.review.handler("", ctx);
	assert.equal(levels[6], "error");
	assert.match(notices[6], /\[review\] × Failed.*Review failed.*comment\.md/s);

	mode("compact");
	await run(finish("No defects", 0, ["Missing dependency sources"]));
	await run(finish("Checked the API contract"));
	await settle();
	assert.match(notices[7], /Round (\d+): Incomplete → Round \1 \(retry\): ✓ Clean\s+Earlier limit \(Round \1\): Missing dependency sources/);

	writeFileSync(join(cwd, "review.json"), JSON.stringify({ fullRounds: 1, taskSummary: "issues" }));
	writeFileSync(join(cwd, "icon"), Buffer.from([0, 1, 2, 255]));
	git("add", "icon"); git("commit", "-qm", "binary");
	await run(call("finish_review", { summary: "Partial", count: 0, limits: ["Read error"], blocked: false }));
	await run(finish("Checked icon"));
	writeFileSync(join(cwd, "code"), "fix\n");
	git("commit", "-qam", "fix");
	const fix = await run(finish("Checked fix"));
	assert.equal(fix.details.scope, "fix");
	await settle();
	assert.equal(fix.details.outcome, "clean");
	assert.deepEqual(fix.details.limits, []);
	assert.equal(notices.length, 8); // Issues-only mode: the earlier gap was covered on the same pinned range.
});

test("diff pages report outstanding paths and other limits cannot hide missing diffs", async t => {
	const { cwd, git } = featureRepo(t);
	writeFileSync(join(cwd, "large"), "x".repeat(18000) + "end\n");
	git("add", "large"); git("commit", "-qm", "add large");
	const tools: Record<string, any> = {};
	extension({ registerTool(tool: any) { tools[tool.name] = tool; }, registerCommand() {}, on() {}, appendUsage() {} } as any);
	const answers: ReturnType<typeof call>[] = [];
	const replies: string[] = [];
	const ctx = { cwd, sessionManager: SessionManager.inMemory(cwd), model: { provider: "fake", id: "test", reasoning: false },
		modelRegistry: { streamSimple(_model: unknown, context: Context) {
			const last = context.messages.at(-1);
			if (last?.role === "toolResult" && last.content[0].type === "text") replies.push(last.content[0].text);
			return { result: async () => ({ role: "assistant", content: answers.splice(0, 1), stopReason: "toolUse" }) };
		} } };
	const execute = () => tools.review.execute("id", {}, undefined, undefined, ctx);
	const page = (page: number) => call("git", { operation: "diff", path: "large", page });
	const other = "Dependency sources unavailable";
	const partial = { summary: "Checked large file", count: 0, limits: [other] };
	const reason = { ...partial, skippedDiffReason: "Could not fetch code" };
	const skipped = call("finish_review", { ...reason, blocked: true });
	answers.push(page(1), page(2), call("finish_review", partial), call("finish_review", reason), skipped);
	const result = await execute();
	assert.match(replies[0], /Continue with page 2.*Paths needing a complete git diff: 2 \["code","large"\]/s);
	assert.match(replies[1], /end\n.*Paths needing a complete git diff: 1 \["code"\]/s);
	assert.match(replies[2], /Missing complete git diff.*skippedDiffReason/);
	assert.match(replies[3], /Set blocked/);
	assert.equal(result.details.outcome, "incomplete");
	assert.equal(result.details.blocked, true);
	assert.equal(result.details.rereview, false);
	assert.deepEqual(result.details.limits, ['Paths needing a complete git diff: 1 ["code"]. Reason: Could not fetch code', other]);

	answers.push(page(1), page(2), call("git", { operation: "diff", path: "code" }), skipped,
		call("finish_review", { summary: "Checked both files", count: 0, limits: [] }));
	assert.equal((await execute()).details.outcome, "clean");
	assert.match(replies.at(-2)!, /Paths needing a complete git diff: 0/);
	assert.match(replies.at(-1)!, /Omit skippedDiffReason/);

	answers.push(call("git", { operation: "diff" }), call("git", { operation: "diff", page: 2 }),
		call("finish_review", { ...partial, limits: ["Transient read error"], blocked: false }));
	const transient = await execute();
	assert.equal(transient.details.outcome, "incomplete");
	assert.equal(transient.details.rereview, true);
});

test("registered review tool executes a fresh read-only model loop and rejects false completion", async t => {
	const { cwd } = featureRepo(t);
	let accounted = 0;
	const tools: Record<string, any> = {};
	const commands: Record<string, any> = {};
	extension({ registerTool(tool: any) { tools[tool.name] = tool; }, on() {},
		registerCommand(name: string, command: any) { commands[name] = command; }, appendUsage() { accounted++; },
		appendEntry(type: string, data: unknown) { ctx.sessionManager.appendCustomEntry(type, data); } } as any);
	const answers = [
		[call("git", { operation: "diff" }), call("grep", { pattern: "FEATURE", literal: true, ignoreCase: true, path: "code" })],
		[call("log_an_issue", { severity: "high", title: "Fault 界", evidence: "observed" })],
		[call("finish_review", { count: 1, summary: "Read code", limits: [] })],
	];
	const transcripts: Context[] = [];
	const levels: (string | undefined)[] = [];
	const updates: { content: { text: string }[]; details: unknown }[] = [];
	t.mock.timers.enable({ apis: ["setInterval"] });
	const parent = SessionManager.create(tmpdir(), join(cwd, "custom-sessions"));
	parent.appendMessage({ role: "user", content: "Private parent context", timestamp: Date.now() });
	const ctx = { cwd: parent.getCwd(), sessionManager: parent, mode: "tui", thinkingLevel: "high", ui: { theme, setStatus() {}, setWidget() {} },
		model: { provider: "fake", id: "test", reasoning: true }, modelRegistry: {
		streamSimple(_model: unknown, context: Context, options: { reasoning?: string }) {
			if (!levels.length) t.mock.timers.tick(1000);
			levels.push(options.reasoning);
			transcripts.push(structuredClone(context));
			return { result: async () => ({ role: "assistant", content: answers.shift(), stopReason: "toolUse",
				api: "fake", provider: "fake", model: "test", timestamp: Date.now(),
				usage: { input: 10, output: 5, totalTokens: 15, cacheRead: 0, cacheWrite: 0,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } }) };
		},
	} };
	const execute = (signal?: AbortSignal) => tools.review.execute("id", { cwd }, signal,
		(update: typeof updates[number]) => updates.push(update), ctx);
	const res = await execute();
	// The timer and finding refresh don't count as calls. A batch counts per call.
	assert.deepEqual(updates.map(u => u.content[0].text.match(/\d+ tool calls?/)?.[0]), [
		"0 tool calls", "0 tool calls", "1 tool call", "2 tool calls", "3 tool calls", "3 tool calls", "4 tool calls",
	]);
	assert.match(updates[1].content[0].text, /0 findings · .*s elapsed/);
	assert.match(updates[5].content[0].text, /1 finding · .*s elapsed/);
	const view = (output: unknown, isPartial = false) => tools.review.renderResult(output, { expanded: false, isPartial }, theme, renderContext)
		.render(80).map(stripTerminalSequences).join("\n");
	assert.match(view(updates[1], true), /Running .*s · 0 tool calls · 0 findings/);
	assert.match(view(updates[2], true), /Running .*s · 1 tool call · 0 findings/);
	assert.match(view(updates[5], true), /Running .*s · 3 tool calls · 1 finding /);
	assert.doesNotMatch(view(res), /tool call/);
	assert.match(view(res), /fake\/test · thinking: high/);
	t.mock.timers.tick(2000);
	assert.equal(updates.length, 7);
	assert.equal(res.isError, false, res.details.summary);
	assert.equal(accounted, 3);
	assert.deepEqual(levels, ["high", "high", "high"]);
	assert.match(readFileSync(res.details.report, "utf8"), /fake\/test · high/);
	assert.ok(Value.Check(tools.review.outputSchema, res.structuredContent));
	assert.equal(res.details.findings[0].id, "R1-F1");
	function open(id: string) {
		const path = SessionManager.findById(cwd, id, parent.getSessionDir());
		assert.ok(path);
		return SessionManager.open(path);
	}
	const id = res.structuredContent.sessionId;
	const child = open(id);
	assert.equal(child.getHeader()?.parentSession, parent.getSessionFile());
	assert.equal(child.getCwd(), cwd);
	assert.match(child.getSessionName()!, /Review .*Round 1/);
	const { messages, model, thinkingLevel } = child.buildSessionContext();
	assert.deepEqual(model, { provider: "fake", modelId: "test" });
	assert.equal(thinkingLevel, "high");
	assert.equal(messages[0].role, "system");
	assert.equal(messages[0].content, transcripts[0].systemPrompt);
	assert.deepEqual(messages[0].toolsAdded, transcripts[0].tools);
	const brief = transcripts[0].messages[0];
	assert.equal(brief.role, "user");
	assert.equal(typeof brief.content, "string");
	assert.equal(JSON.parse(brief.content as string).cwd, cwd);
	assert.doesNotMatch(brief.content as string, /feature text|diff --git|Git patch:/);
	assert.match(JSON.stringify(transcripts[1].messages), /diff --git a\/code/);
	assert.deepEqual(messages.slice(1, -2), transcripts[2].messages);
	assert.deepEqual(messages.slice(-2).map(m => m.role), ["assistant", "toolResult"]);
	assert.doesNotMatch(JSON.stringify(messages), /Private parent context/);
	assert.equal(parent.buildSessionContext().messages.length, 1);
	const link = parent.getLeafEntry();
	assert.equal(link?.type, "custom");
	assert.deepEqual(link.data, { sessionId: id });
	assert.ok(!readFileSync(res.details.report, "utf8").includes(id));
	const notices: string[] = [];
	await commands.review.handler("history", { cwd, ui: { notify: (s: string) => notices.push(s) } });
	assert.ok(notices[0].includes(`pi --session ${id}`));
	assert.doesNotMatch(notices[0], /\x1b/);
	await commands.review.handler("history", { cwd, mode: "tui", ui: { theme, notify: (s: string) => notices.push(s) } });
	assert.ok(notices[1].includes(theme.getBgAnsi("customMessageBg")));
	assert.match(stripTerminalSequences(notices[1]), /\[review history\].*R1-F1.*pi --session/s);
	const expanded = tools.review.renderResult(res, { expanded: true }, theme, renderContext);
	assert.ok(expanded.render(100).join("").includes(`pi --session ${id}`));
	assert.deepEqual(transcripts[0].tools?.map(t => t.name), ["read_file", "grep", "find", "ls", "git", "log_an_issue", "finish_review"]);
	assert.deepEqual(res.details.limits, []);
	assert.match(JSON.stringify(transcripts[1].messages.at(-1)), /code:1:feature text/);
	const component = tools.review.renderResult(res, { expanded: false }, theme, renderContext);
	for (const width of [22, 80]) assert.ok(component.render(width).every((s: string) => visibleWidth(s) <= width));
	writeFileSync(join(cwd, "review.json"), '{"thinking":"off"}');
	const finish = call("finish_review", { count: 1, summary: "Corrected", limits: [] });
	const valid = { title: "Issue", evidence: "Observed", severity: "high" };
	answers.push([call("bash", {})], [call("read_file", { path: "code", start: 0 })],
		[call("log_an_issue", { ...valid, title: "x".repeat(181) })],
		[call("log_an_issue", { ...valid, line: 1, retryId: "1" })], [call("git", { operation: "diff" }), call("log_an_issue", { ...valid, retryId: "1" })], [finish]);
	const recovered = await execute();
	assert.equal(recovered.isError, false, recovered.details.summary);
	assert.match(view(updates.at(-1), true), /fake\/test · thinking: off/);
	assert.match(view(updates.at(-1), true), /7 tool calls/);
	assert.match(view(recovered), /fake\/test · thinking: off/);
	assert.equal(recovered.details.findings.length, 1);
	assert.notEqual(recovered.details.sessionId, id);
	assert.match(JSON.stringify(open(recovered.details.sessionId).getEntries()), /Resubmit this finding with retryId: 1/);
	assert.match(JSON.stringify(transcripts[7].messages.at(-1)), /Resubmit this finding with retryId: 1\./);
	assert.equal(levels.at(-1), undefined);
	for (const response of transcripts.slice(4, 8)) assert.equal((response.messages.at(-1) as any).isError, true);
	// Neither another valid finding nor a correction of only one rejection clears the others.
	const critical = { ...valid, severity: "critical", title: "Critical A", line: 1 };
	answers.push([call("git", { operation: "diff" }), call("log_an_issue", critical)],
		[call("log_an_issue", { ...valid, severity: "low", title: "Unrelated B" })], [finish],
		[call("log_an_issue", { ...valid, title: "Rejected C", line: 3 })],
		[call("log_an_issue", { ...critical, file: "code", retryId: 1 })],
		[call("finish_review", { count: 2, summary: "still missing C", limits: [] })],
		[call("log_an_issue", { ...valid, title: "Rejected C", file: "code", line: 3, retryId: 2 })],
		[call("finish_review", { count: 3, summary: "all recorded", limits: [] })]);
	const retried = await execute();
	assert.equal(retried.details.summary, "all recorded");
	assert.deepEqual(retried.details.findings.map((f: any) => f.severity), ["low", "critical", "high"]);
	assert.match(JSON.stringify(transcripts.at(-5)?.messages.at(-1)), /pending retryId before finishing: 1/);
	assert.match(JSON.stringify(transcripts.at(-2)?.messages.at(-1)), /pending retryId before finishing: 2/);
	assert.ok(Value.Check(tools.review.outputSchema, retried.structuredContent));
	answers.push([call("git", { operation: "diff" }), call("ls", { side: "base" }), call("find", { pattern: "co?e" }),
		call("grep", { pattern: "^FEATURE", path: "code", ignoreCase: true }), call("grep", { pattern: "[" })],
		[call("finish_review", { count: 0, summary: "Inspected files", limits: [] })]);
	assert.equal((await execute()).isError, false);
	const discovery = transcripts.at(-1)!.messages.slice(-4);
	assert.deepEqual(discovery.map(m => m.role === "toolResult" && m.isError), [false, false, false, true]);
	assert.deepEqual(discovery.slice(0, 3).map(m => m.role === "toolResult" && m.content[0].type === "text" && m.content[0].text),
		["Empty directory", "code", "code:1:feature text\n"]);
	answers.push([call("git", { operation: "diff", path: "code", context: 0 }), call("git", { operation: "log" }),
		call("git", { operation: "blame", path: "code" })],
		[call("git", { operation: "push" }), call("git", { operation: "log", args: ["--all"] }),
			call("git", { operation: "blame" }), call("git", { operation: "blame", path: "code", start: 0 }),
			call("git", { operation: "diff", path: "code", context: 201 })],
		[call("finish_review", { count: 0, summary: "Inspected history", limits: [] })]);
	assert.equal((await execute()).isError, false);
	const inspected = transcripts.at(-2)!.messages.slice(-3);
	assert.deepEqual(inspected.map(m => m.role === "toolResult" && m.isError), [false, false, false]);
	assert.match(JSON.stringify(inspected[0]), /\+feature text/);
	assert.match(JSON.stringify(inspected[1]), /add code/);
	assert.match(JSON.stringify(inspected[2]), /1\) feature text/);
	assert.ok(transcripts.at(-1)!.messages.slice(-5).every(m => m.role === "toolResult" && m.isError));
	const empty = call("finish_review", { count: 0, summary: "Checked code", limits: [] });
	answers.push([call("git", { operation: "changes" })], [empty], [call("git", { operation: "diff" })], [empty]);
	assert.equal((await execute()).details.outcome, "clean");
	assert.match(JSON.stringify(transcripts.at(-2)!.messages.at(-1)), /Missing complete git diff/);
	for (const bad of [[], [call("bash", {})], [finish]]) {
		const before = transcripts.length;
		answers.push(...Array.from({ length: bad.length ? 6 : 1 }, () => bad));
		const failure = await execute();
		assert.equal(failure.isError, true);
		assert.equal(failure.details.rereview, true);
		assert.equal(failure.details.outcome, "failed");
		const last = open(failure.details.sessionId).getLeafEntry();
		assert.equal(last?.type, "custom_message");
		assert.equal(last.content, failure.details.summary);
		assert.equal(transcripts[before].messages.length, 1);
		if (bad.length) assert.match(failure.details.summary, /correction limit/);
		assert.match(JSON.stringify(transcripts.at(-1)), /R1-F1/);
	}

	const abort = new AbortController();
	ctx.modelRegistry.streamSimple = () => {
		const runs = JSON.parse(readFileSync(join(cwd, ".git/pi-review/history.json"), "utf8")).runs;
		const pending = open(runs.at(-1).sessionId);
		assert.equal(pending.buildSessionContext().messages.at(-1)?.role, "user");
		abort.abort();
		throw new Error("interrupted");
	};
	const cancelled = await execute(abort.signal);
	assert.equal(cancelled.details.status, "cancelled");
	assert.match(JSON.stringify(open(cancelled.details.sessionId).getLeafEntry()), /Review cancelled/);

	ctx.modelRegistry.streamSimple = () => { throw new Error("offline"); };
	ctx.sessionManager = SessionManager.create(ctx.cwd);
	const failed = await execute();
	assert.match(failed.details.summary, /offline/);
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
		await commands.review.handler("", { ...ctx, ui });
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

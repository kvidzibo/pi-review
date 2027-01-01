import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { createAgentSession, createCodemodeExtension, createEventBus, DefaultResourceLoader, FooterComponent, initTheme, type ExtensionContext, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import { backgroundAnsi, Container, getKeybindings, parseColor, stripTerminalSequences, visibleWidth, type Component, type TuiMouseEvent } from "@earendil-works/pi-tui";
import { duration, reviewCard, type ReviewDisplay } from "../src/card.ts";
import { history } from "../src/history.ts";
import { logPath } from "../src/log.mjs";
import { overview, type Entry } from "../src/overview.ts";
import { result as resultSchema, type Progress, type Result } from "../src/schema.ts";
import { taskSummary } from "../src/summary.ts";
import { getCurrentSystemPrompt } from "@earendil-works/pi-ai";
import { Value } from "typebox/value";
import extension, { parseSettings, registerReviews } from "../src/index.ts";
import { testTheme, theme, cardOptions, call, mockProvider, isolatedAgentDir, fallbackReview, featureRepo, onLaunch, verifyPreset, finishReview, manualReview, entryCard, reviewDiff } from "./extension-helpers.ts";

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
	const attempt = (base: string, head: string, seconds: number, limits: string[] = [], round = 1) => ({
		durationMs: seconds * 1000,
		r: { base, head, limits, status: "completed", outcome: limits.length ? "incomplete" : "clean", rereview: !!limits.length,
			round, scope: "full", model: "test/model", summary: `Reviewed ${head}`, report: "comment.md", findings: [] } satisfies Result,
	});
	const cwd = "/tmp/example";
	const first = attempt("base1", "head1", 143, ["Missing Codemode"]);
	const retry = attempt("base1", "head1", 99, ["Missing Codemode", "Missing pi-tui"], 2);
	const groups = [
		{ cwd, target: "base1", rounds: [first, retry] },
		{ cwd: "/tmp/other", target: "main", rounds: [attempt("main", "other", 50)] },
		{ cwd, target: "base2", rounds: [attempt("base2", "head2", 145, [], 3)] },
		{ cwd, target: "base3", rounds: [attempt("base3", "head3", 100, [], 4)] },
	];
	for (const mode of ["compact", "issues", "detailed"] as const) {
		const text = stripTerminalSequences(taskSummary(groups, mode, theme));
		assert.equal(text.match(/\[review summary\]/g)?.length, mode === "issues" ? 1 : 2);
		if (mode === "detailed") {
			assert.match(text, /\[review summary\]\s+4 reviews · 8m 7s\s+\/tmp\/example\s+Cycle 1 · vs base1\s+Round 1 · Incomplete/s);
			assert.match(text, /Reviewed head1.*Missing Codemode.*Round 2 \(retry\) · Incomplete.*Reviewed head1.*Missing pi-tui.*Cycle 2 · vs base2\s+Round 3 · ✓ Clean.*Reviewed head2/s);
			assert.match(text, /Cycle 3 · vs base3\s+Round 4 · ✓ Clean.*0 findings.*base3…head3.*Reviewed head3.*Earlier coverage gaps · resolution unconfirmed/s);
		} else {
			assert.match(text, /\[review summary\] ✓ Clean +4 reviews · 8m 7s.*Reviewed head3/s);
			assert.match(text, /Rounds 1–2 +base1…head1 +Incomplete +↻ Re-review required\s+Round 3 +base2…head2 +✓ Clean +Re-review not required\s+Round 4 +base3…head3 +✓ Clean +Re-review not required/);
			assert.match(text, /Earlier coverage gaps · resolution unconfirmed.*Missing Codemode.*Missing pi-tui/s);
			assert.equal(text.match(/Missing Codemode/g)?.length, 1);
		}
		assert.doesNotMatch(text, /comment\.md/);
	}
	// Attempt 2 was a manual review and isn't part of this task.
	const skipped = { ...groups[0], rounds: [first, { ...retry, r: { ...retry.r, round: 3 } }] };
	const timeline = stripTerminalSequences(taskSummary([skipped, groups[3]], "compact", theme));
	assert.match(timeline, /Round 1 .*Incomplete.*Round 3 \(retry\) .*Incomplete/s);
	assert.doesNotMatch(timeline, /Rounds 1–3|Round 2/);
	const short = stripTerminalSequences(taskSummary(groups, "detailed", theme, 26));
	assert.match(short, /4 reviews · 8m 7s.*✓ Clean +base3…head3 · Round 4 · full · 0 findings.*Earlier coverage gaps.*Missing Codemode.*\/review recap/s);
	assert.doesNotMatch(short, /Reviewed head1|\/review recap.*\/review recap/s);
	assert.match(short, /Round 1 · ✓ Clean.*Reviewed other/s);
	assert.match(short, /1 of 2: Missing Codemode/);
	const multiple = { ...groups[0], rounds: [first, { ...retry, r: { ...retry.r, limits: ["A", "B", "C"] } }] };
	const height = taskSummary([multiple], "detailed", theme).split("\n").length + 8;
	assert.doesNotMatch(taskSummary([multiple], "detailed", theme, height), /\/review recap/);
	const combined = stripTerminalSequences(taskSummary([multiple, { ...multiple, cwd: "/tmp/second" }], "detailed", theme, height));
	assert.equal(combined.match(/\/review recap/g)?.length, 2);
	assert.equal(combined.match(/Limit: 1 of 3: A/g)?.length, 2);
	const failed = { ...first, r: { ...first.r, status: "failed" as const, outcome: "failed" as const, limits: [] } };
	const issues = stripTerminalSequences(taskSummary([{ cwd, target: "base1", rounds: [failed] }, groups[2]], "issues", theme, 12));
	assert.match(issues, /✓ Clean.*Earlier cycle · Round 1 · × Failed · base1…head1/s);
	const oneCycle = (base: string, head: string) => stripTerminalSequences(taskSummary([
		{ cwd, target: "main", rounds: [first, attempt(base, head, 2)] },
	], "issues", theme));
	assert.equal(oneCycle("base1", "head1"), "");
	assert.match(oneCycle("base2", "head1"), /resolution unconfirmed/);
	assert.match(oneCycle("base1", "head2"), /resolution unconfirmed/);

	const blocked = { ...first, r: { ...first.r, round: 2, blocked: true, rereview: false } };
	for (const mode of ["compact", "issues", "detailed"] as const) {
		const repeated = stripTerminalSequences(taskSummary([{ cwd, target: "main", rounds: [first, blocked] }], mode, theme));
		if (mode === "detailed") assert.match(repeated, /Round 2 \(retry\) · Incomplete.*Coverage limit\s+Missing Codemode.*Next +Blocked/s);
		else assert.match(repeated, /Blocked.*Limit: Missing Codemode/s);
		assert.match(repeated.replace(/\s+/g, " "), /Blocked · resolve before retrying · No re-review requested/);
		assert.doesNotMatch(repeated, /Earlier limit|resolution unconfirmed|Re-review not required/);
		assert.equal(repeated.match(/Missing Codemode/g)?.length, mode === "detailed" ? 2 : 1);
	}
	const mixed = stripTerminalSequences(taskSummary([{ cwd, target: "main", rounds: [retry, blocked] }], "compact", theme));
	assert.equal(mixed.match(/Missing Codemode/g)?.length, 1);
	assert.match(mixed, /resolution unconfirmed\s+• Missing pi-tui/);
});

test("every result view shows warnings without changing a clean verdict", () => {
	const r: Result = { status: "completed", outcome: "clean", rereview: false, round: 1, scope: "full", base: "base", head: "head",
		model: "fake/test", summary: "Checked", findings: [], limits: [], warnings: ["HEAD moved"], report: "" };
	const groups = [{ cwd: "/tmp/tree", target: "main", rounds: [{ r, durationMs: 1000 }] }];
	const views = [reviewCard(r, theme, { expanded: false, outputPad: 0, key: "" }).render(80).join("\n"),
		taskSummary(groups, "compact", theme), taskSummary(groups, "detailed", theme)];
	for (const view of views) assert.match(stripTerminalSequences(view), /Clean.*Warning: HEAD moved/s);
});

test("summaries distinguish required fixes from a required re-review", () => {
	const r: Result = {
		status: "completed", outcome: "changes_required", rereview: false, round: 2, scope: "full",
		base: "a", head: "b", model: "test/model", report: "", summary: "Checked fixes", limits: [],
		findings: [{ id: "R2-F1", severity: "low", disposition: "blocking", title: "Wrong label", evidence: "Incorrect units" }],
	};
	const rounds = [{ r: { ...r, round: 1, rereview: true }, durationMs: 100 }, { r, durationMs: 100 }];
	const groups = [{ cwd: "/tmp/tree", target: "main", rounds }];
	const saved = reviewCard(r, theme, { expanded: true, saved: true, outputPad: 1, key: "" });
	for (const summary of [saved.render(80).join("\n"), taskSummary(groups, "detailed", theme, 12),
		...(["compact", "issues", "detailed"] as const).map(mode => taskSummary(groups, mode, theme))]) {
		const text = stripTerminalSequences(summary);
		assert.match(text, /Changes required/);
		assert.equal(text.match(/Re-review not required/g)?.length, 1);
		assert.doesNotMatch(text, /Re-review after fixes/);
	}
	// Each round keeps its own answer, including a review run when none was required.
	const third = { r: { ...r, round: 3, rereview: true }, durationMs: 100 };
	const every = [{ ...groups[0], rounds: [...rounds, third] }];
	assert.match(stripTerminalSequences(taskSummary(every, "compact", theme)),
		/Round 1  1 blocking  ↻ Re-review required +\n +Round 2  1 blocking    Re-review not required +\n +Round 3  1 blocking  ↻ Re-review required/);
	assert.match(stripTerminalSequences(taskSummary(every, "detailed", theme)),
		/Round 1 ·.*↻ Re-review required.*Round 2 ·.*Re-review not required.*Round 3 ·.*Next +↻ Re-review after fixes/s);
	const columns = Object.getOwnPropertyDescriptor(process.stdout, "columns");
	try {
		Object.defineProperty(process.stdout, "columns", { value: 34, configurable: true });
		const narrow = stripTerminalSequences(taskSummary(every, "compact", theme));
		assert.match(narrow, /Round 1  1 blocking +\n +↻ Re-review required +\n +Round 2  1 blocking +\n +Re-review not required/);
	} finally {
		if (columns) Object.defineProperty(process.stdout, "columns", columns);
		else delete (process.stdout as { columns?: number }).columns;
	}
});

test("detailed recap gives each round its own verdict and evidence in chronological order", () => {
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
	const overview = stripTerminalSequences(taskSummary([{ cwd: "/tmp/tree", target: "main",
		rounds: [{ r, durationMs: 85000 }, { r: latest, durationMs: 57000 }],
	}], "detailed", theme, 26));
	assert.match(overview, /Round 2 · full · 1 blocking.*R2-F1.*Re-review after fixes.*\/review recap/s);
	assert.doesNotMatch(overview, /Evidence 1|R1-F5/);
	const text = render(latest);
	assert.match(text, /\[review summary\]\s+2 reviews · 2m 22s\s+\/tmp\/tree vs main\s+Round 1 · Changes required +─+ +5 blocking/);
	assert.match(text, /base…first · full · test\/model · 1m 25s\s+↻ Re-review required\s+First pass.*R1-F5.*code.ts:5\s+Evidence 5\s+Round 2 · Changes required +─+ +1 blocking/s);
	assert.match(text, /base…second · full · test\/model · 57s\s+Checked fixes.*R2-F1.*Evidence 1\s+Next +↻ Re-review after fixes/s);
	assert.equal(text.match(/Next/g)?.length, 1);
	assert.doesNotMatch(text, /Cycle|Not reported again|comment\.md/);
	const clean: Result = { ...latest, outcome: "clean", rereview: false, findings: [] };
	const resolved = render(clean);
	assert.match(resolved, /Round 1 · Changes required.*R1-F5.*Evidence 5\s+Round 2 · ✓ Clean.*Checked fixes/s);
	assert.match(resolved, /Re-review not required/);
	assert.doesNotMatch(resolved, /Next|Re-review after fixes|Not reported again/);
	assert.doesNotMatch(render({ ...clean, scope: "fix" }), /Not reported again/);
	const failed: Result = { ...r, status: "failed", outcome: "failed" };
	const retry = stripTerminalSequences(taskSummary([{ cwd: "/tmp/tree", target: "main",
		rounds: [{ r: failed, durationMs: 500 }, { r: clean, durationMs: 57000 }],
	}], "detailed", theme));
	assert.match(retry, /Round 1 · × Failed.*5 blocking.*First pass.*Evidence 5\s+Round 2 \(retry\) · ✓ Clean.*Checked fixes/s);
	const single = stripTerminalSequences(taskSummary([{ cwd: "/tmp/tree", target: "main",
		rounds: [{ r, durationMs: 85000 }],
	}], "detailed", theme));
	assert.match(single, /Round 1 · Changes required.*R1-F5.*code.ts:5\s+Evidence 5/s);
	assert.doesNotMatch(single, /Earlier reviews|Cycle/);
});

test("review overview aligns live and finished stats and wraps within Pi Child’s reading width", () => {
	const terminal = { rows: 200 };
	let widget!: Component;
	const ui = {
		theme, onTerminalInput: () => () => {},
		setWidget(_key: string, factory: (tui: { terminal: typeof terminal }) => Component) { widget = factory({ terminal }); },
	};
	const progress = { status: "running", round: 11, scope: "fix", head: "abcdef", model: "test", thinking: "high",
		elapsed: "8s", count: 0, toolCalls: 1, pace: { usage: "62%", saving: true, reason: "Saving quota" } } as const;
	const live = { cwd: "/tmp/live", result: { ...progress, elapsed: "8s" } };
	const path = "/tmp/" + "界".repeat(80);
	const file = "long/".repeat(30) + "end.ts";
	const finished: Entry = { cwd: path, attempt: 9, durationMs: 72000, diffSize: { files: 137, added: 12846, removed: 3992 }, result: {
		status: "completed", round: 9, scope: "full", head: "1234", base: "0123", model: "test", summary: "", report: "",
		outcome: "changes_required", rereview: true, limits: [], fallback: { from: "primary", reason: "unavailable" },
		findings: [{ id: "R9-F1", severity: "high", title: "Retry ".repeat(28) + "timeout", file, line: 42, evidence: "" }],
	} };
	const history = [finished];
	overview(ui as any, new Set([live]), () => history).toggle();
	for (const [width, inner] of [[78, 76], [142, 140], [283, 140]]) {
		const raw = widget.render(width);
		const lines = raw.map(stripTerminalSequences);
		assert.equal(lines[0], "─".repeat(width));
		assert.equal(visibleWidth(lines[1]), inner + 1);
		assert.match(lines[1], /^ Reviews  2 +1 running · 1 finished +Esc  close$/);
		assert.equal(lines[2], "");
		assert.ok(lines.includes(" " + "─".repeat(inner)));
		assert.ok(lines.slice(1).every(line => visibleWidth(line) <= inner + 1));
		assert.ok(raw[4].includes(theme.bold(live.cwd)));
		const past = lines.find(line => line.includes("Changes required"))!;
		assert.match(lines[3], /^ R11 +● Running +· +8s +· +0 findings +· +1 tool call$/);
		assert.match(past, /^ R9 +Changes required +· +1m 12s +· +1 blocking +· +↻ Re-review/);
		const totals = "Diff: 137 files +12,846 −3,992";
		if (width === 78) assert.equal(lines[lines.indexOf(past) + 1].trim(), totals);
		else assert.ok(past.endsWith("·  " + totals));
		assert.equal(lines[3].indexOf("·"), past.indexOf("·"));
		assert.equal(lines[3].lastIndexOf("0 findings"), past.indexOf("1 blocking"));
		assert.match(lines.join("\n"), /62% · Saving quota.*Fallback from primary: unavailable.*R9-F1 +blocking +high +Retry/s);
		const compact = lines.join("").replaceAll(" ", "");
		for (const text of [path, "Retry".repeat(28) + "timeout", file + ":42"]) assert.ok(compact.includes(text));
	}
	history.push({ ...finished, result: { ...finished.result, rereview: false } as Entry["result"] });
	assert.equal(widget.render(142).filter(line => line.includes("↻")).length, 1);
	history.pop();
	live.result.elapsed = "1h 12m 15s";
	const updated = widget.render(283).map(stripTerminalSequences);
	assert.equal(updated[3].indexOf("0 findings"), updated.find(line => line.includes("Changes required"))!.indexOf("1 blocking"));
	for (const width of [1, 2, 3, 4, 12, 24, 38]) {
		const lines = widget.render(width).map(stripTerminalSequences);
		assert.ok(lines.every(line => visibleWidth(line) <= width));
		if (width >= 12) assert.match(lines[1], /Esc  close$/);
		if (width === 38) assert.match(lines.slice(3).join("\n"), /R11 +● Running\n +1h 12m 15s +0 findings +1 tool call/);
	}
	terminal.rows = 26;
	const before = widget.render(78);
	assert.equal(before.length, 13);
	assert.match(stripTerminalSequences(before[1]), /↕/);
	widget.handleMouse!({ type: "wheel", wheelDelta: 1 } as TuiMouseEvent);
	const after = widget.render(78);
	assert.deepEqual(after.slice(0, 7), before.slice(0, 7)); // Pinned live progress and its divider.
	assert.deepEqual(after.slice(7, -1), before.slice(8));
});

test("review renderer adapts to terminal width, expansion and review policy", () => {
	const result: Result = {
		status: "completed", outcome: "changes_required", rereview: true, round: 3, scope: "fix",
		base: "a".repeat(40), head: "b".repeat(40), model: "test/model", summary: "Summary", report: "comment.md", limits: [],
		findings: Array.from({ length: 5 }, (_, i) => ({
			id: `R3-F${i + 1}`, severity: i ? "high" : "medium", title: "Session 界 expired", evidence: "Evidence",
			file: "src/auth.ts", line: 42,
		})),
	};
	const card = (details: Result, expanded = false): Component =>
		reviewCard(details, theme, { ...cardOptions, expanded });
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
	assert.match(compact, /\[review summary\] Changes required.*R3-F1 +blocking +medium +Session 界 expired\s+src\/auth.ts:42.*R3-F3.*… 2 more/s);
	assert.doesNotMatch(compact, /R3-F4|Evidence|comment.md|[╭╰│]/);
	const wide = view(collapsed);
	assert.doesNotMatch(wide, /test\/model ·|thinking:/);
	const details: Progress = {
		status: "running", round: 3, scope: "fix", head: result.head, model: "local-review/gpt-6.3-astra",
		thinking: "xhigh", count: 0, toolCalls: 12, elapsed: "1m 21s",
	};
	const started = reviewCard(details, theme, { ...cardOptions, cwd: "worktree" });
	assert.match(view(started), /worktree/);
	const live = reviewCard(details, theme, cardOptions);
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
	const withDiff = (diffSize: Progress["diffSize"] | null, expanded = false): Component =>
		reviewCard({ ...details, diffSize }, theme, { ...cardOptions, expanded });
	const size = { files: 137, added: 12846, removed: 3992 };
	const totals = "Diff: 137 files +12,846 −3,992";
	const meta = "bbbbbbbbbb · local-review/gpt-6.3-astra · thinking: xhigh · " + totals;
	const exact = visibleWidth(meta) + 2;
	for (const expanded of [true, false]) {
		const sized = withDiff(size, expanded);
		assert.ok(view(sized, exact).includes(meta));
		assert.ok(view(sized, exact - 1).includes("\n " + totals));
		for (const width of [1, 10, 26, 32, 77]) {
			assert.ok(sized.render(width).every(line => visibleWidth(line) <= width));
		}
	}
	assert.match(view(withDiff(null)), /Diff size unavailable/);
	assert.doesNotMatch(progress + wide, /Diff|\$/);
	assert.match(view(reviewCard({ ...details, cost: 0.001 }, theme, cardOptions)), /1m 21s · <\$0\.01/);
	assert.match(view(reviewCard({ ...result, cost: 1.259 }, theme, { ...cardOptions, saved: true, durationMs: 32000 })),
		/Round 3 · fix · 32s · \$1\.26/);
	for (const [durationMs, expected] of [[372, "372ms"], [9500, "9s"], [81400, "1m 21s"], [3723000, "1h 2m 3s"]] as const) {
		assert.ok(view(reviewCard(result, theme, { ...cardOptions, durationMs })).includes(`Round 3 · fix · ${expected}`));
	}
	assert.match(wide, /\[review\] Changes required · Round 3 · fix/);
	assert.match(wide, /R3-F1 +blocking +medium +Session 界 expired +src\/auth.ts:42/);
	assert.match(wide, /… 1 more/);
	const aligned = view(card({ ...result, findings: [result.findings[0], { ...result.findings[1], id: "R3-F10", title: "Short" }] }));
	const columns = aligned.split("\n").filter(line => line.includes("src/auth.ts")).map(line => visibleWidth(line.split("src/auth.ts")[0]));
	assert.equal(columns.length, 2);
	assert.equal(columns[0], columns[1]);
	assert.match(wide, /5 blocking · ↻ Re-review after fixes +alt\+o details/);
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
	const long = reviewCard({ ...result, rereview: false, findings: [{ ...result.findings[0], evidence: "界".repeat(150), file: "dir/".repeat(50) }] },
		theme, { expanded: true, cwd: "test\npath\x1b[2J", outputPad: 3, key: "" });
	assert.match(view(long), /test path \[2J/);
	assert.match(view(long), /1 blocking · Re-review not required/);
	assert.doesNotMatch(view(long), /collapse|↻/);
	for (const width of [1, 8, 22, 40, 55, 56, 80, 120]) {
		for (const line of long.render(width)) assert.ok(visibleWidth(line) <= width, `overflow at ${width}: ${line}`);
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

test("clickable footer keeps session totals across tasks, worktrees, manual reviews, reload and resume", async t => {
	const { cwd, git } = featureRepo(t);
	let command: any;
	const events: Record<string, any> = {};
	const load = () => registerReviews({ registerCommand(name: string, value: any) {
		if (name === "review") command = value;
	}, on(event: string, handler: any) { events[event] = handler; }, appendUsage() {},
	appendEntry(type: string, data: unknown) { ctx.sessionManager.appendCustomEntry(type, data); } } as any);
	initTheme("dark");
	type Widget = Component & { dispose?(): void };
	let overview: Widget | undefined, modalCalls = 0;
	const statuses = new Map([["first", "界  cache"], ["tasks", "Tasks 2"]]);
	const dock = new Container();
	const sessionDir = join(cwd, "sessions");
	const parent = SessionManager.create(cwd, sessionDir);
	const root = parent.appendMessage({ role: "user", content: "Review this change", timestamp: Date.now() });
	const session = { sessionManager: parent, state: {}, getContextUsage() {} };
	const data = { getExtensionStatuses: () => statuses, getGitBranch: () => "feature", getAvailableProviderCount: () => 0, onBranchChange: () => () => {} };
	let original = new FooterComponent(session as any, data);
	dock.addChild(original);
	const tui = { children: [dock], terminal: { rows: 160 }, requestRender() {} };
	const ui = {
		theme, notify() {},
		setStatus(key: string, text?: string) { if (text === undefined) statuses.delete(key); else statuses.set(key, text); },
		onTerminalInput() { return () => {}; },
		setWidget(key: string, factory?: (t: typeof tui, palette: typeof theme) => Widget,
			options?: { placement?: string }) {
			if (key === "pi-review-overview") {
				if (factory) assert.equal(options?.placement ?? "aboveEditor", "aboveEditor");
				overview?.dispose?.();
				overview = factory?.(tui, theme);
			} else if (factory) assert.deepEqual(factory(tui, theme).render(80), []);
		},
		setFooter(factory: (t: typeof tui, palette: typeof theme, footerData: typeof data) => Component) {
			dock.clear();
			dock.addChild(factory(tui, theme, data));
		},
		async custom() { modalCalls++; assert.fail("The review status must not open a modal"); },
	};
	const line = (width = 80) => {
		const lines = dock.render(width);
		assert.deepEqual(lines, original.render(width));
		assert.equal(lines.length, 3);
		return stripTerminalSequences(lines[2]);
	};
	const screen = () => {
		assert.ok(overview, "expected the review overview widget to be open");
		return stripTerminalSequences(overview.render(160).join("\n"));
	};
	const reviewRows = (list: string) => {
		const lines = list.split("\n");
		return lines.flatMap((line, i) => {
			const id = line.match(/^ *(R\d+) +/)?.[1];
			return id ? [[id, lines[i + 1].trim().split(" · ")[0]]] : [];
		});
	};
	const liveHeader = /Reviews +1 +1 running · 0 finished\b/;
	const click = (x: number, button = "left", y = 2, width = 80) => dock.handleMouse({ type: "click", button, x, y, width, height: 3 } as TuiMouseEvent);
	const diff = call("git", { operation: "diff" });
	const finish = () => call("finish_review", { summary: "Checked", limits: [] });
	const { answers, modelRegistry, model } = await mockProvider(t, cwd);
	answers.push([diff], [call("log_an_issue", { disposition: "blocking", title: "Missing timeout", severity: "high", file: "code", line: 1, evidence: "Never expires" })], [finish()]);
	const ctx = { cwd, ui, mode: "tui", sessionManager: parent, model: model("one"), modelRegistry };
	let runReview = load();
	await events.session_start({ type: "session_start", reason: "startup" }, ctx);
	const live: string[] = [];
	await runReview({ ...ctx, cwd: tmpdir() } as unknown as ExtensionContext, { cwd }, undefined, () => {
		if (!live.length) {
			const running = line();
			assert.match(running, /^界 cache \uf4af  Round 1 .+ Tasks 2$/);
			assert.equal(click(8), undefined);
			assert.equal(click(visibleWidth(line()) - 4), undefined);
			assert.equal(click(10, "left", 1), undefined);
			assert.equal(click(10, "right"), undefined);
			const timer = visibleWidth(running.slice(0, running.indexOf("\uf4af") + 3));
			assert.ok(click(timer)?.handled);
			assert.match(screen(), liveHeader);
			assert.ok(click(9)?.handled); // Icon closes the same widget.
			assert.equal(overview, undefined);
			assert.ok(click(visibleWidth(running) - " Tasks 2".length - 1)?.handled); // Last visible field.
		}
		live.push(screen());
	});
	assert.match(live[0], liveHeader);
	assert.match(live[0], /R1 +● Running.*0 findings.*0 tool calls/);
	assert.doesNotMatch(live[0], /Diff/);
	assert.match(live.at(-1)!, /R1 +● Running.*\$0\.06.*1 blocking.*3 tool calls.*Diff: 1 file \+1 −0.*high\s+Missing timeout/s);
	assert.match(screen(), /Reviews +1 +finished\b.*R1 +Changes required.*high\s+Missing timeout/s);
	assert.doesNotMatch(screen(), /● Running/);
	assert.ok(screen().includes(cwd));
	assert.doesNotMatch(screen(), /comment\.md/);
	assert.match(line(), /\uf4af  1 blocking ↻ 1 run .+ \$0\.06 Tasks 2$/);
	const firstFooter = line();
	await events.agent_settled({ type: "agent_settled" }, ctx);
	assert.equal(line(), firstFooter);
	for (const width of [1, 8, 23]) assert.ok(visibleWidth(line(width)) <= width);
	line();
	assert.ok(click(9)?.handled);
	assert.equal(overview, undefined);
	answers.push([diff], "400 invalid request");
	await manualReview(command, ctx);
	assert.match(line(), / Failed ↻ 2 runs .+ \$0\.08 Tasks 2$/);
	answers.push([diff], [finish()]);
	await manualReview(command, ctx);
	const total = history(join(cwd, ".git", "pi-review")).reduce((sum, r) => sum + r.durationMs, 0);
	statuses.set("first", "New");
	assert.equal(line(), `New \uf4af  Clean 3 runs ${duration(total)} $0.12 Tasks 2`);
	line(7); // The review is entirely clipped.
	assert.equal(click(4, "left", 2, 7), undefined);
	line(18);
	assert.ok(click(4, "left", 2, 18)?.handled);
	assert.match(screen(), /Reviews +3 +finished\b.*R3 +✓ Clean.*R2 +× Failed.*R1 +Changes required.*high\s+Missing timeout/s);
	git("checkout", "-qb", "another-cycle");
	writeFileSync(join(cwd, "review.json"), JSON.stringify({ statusIcon: false }));
	answers.push([diff], [finish()]);
	await manualReview(command, ctx);
	assert.match(line(), /^New \[review\] Clean 4 runs .+ \$0\.16 Tasks 2$/);
	assert.equal(line(9), "New [r...");
	assert.equal(click(6, "left", 2, 9), undefined); // The truncation marker is not part of the status.
	assert.ok(click(5, "left", 2, 9)?.handled); // Only the beginning of [review] is visible.
	assert.equal(overview, undefined);
	assert.ok(click(4, "left", 2, 9)?.handled);
	writeFileSync(join(cwd, "review.json"), JSON.stringify({ bottomBar: { short: true, total: false } }));
	answers.push([diff], [finish()]);
	await manualReview(command, ctx);
	assert.equal(line(), "New \uf4af  ✓ ×5 $0.20 Tasks 2");
	assert.match(screen(), /Reviews +5 +finished\b.*high\s+Missing timeout/s); // No timer is needed to stay open.

	const other = join(cwd, "second-worktree");
	git("worktree", "add", "--detach", "-q", other);
	writeFileSync(join(other, "code"), "one\ntwo\nthree\n");
	git("-C", other, "commit", "-qam", "change second worktree");
	writeFileSync(join(cwd, "review.json"), "{}");
	answers.push([diff], [call("finish_review", { summary: "Checked second worktree", limits: [] })]);
	let sawRunning = false;
	const result = await runReview(ctx as unknown as ExtensionContext, { cwd: other }, undefined, () => {
		const list = screen();
		assert.match(list, /Reviews +6 +1 running · 5 finished\b.*R1 +● Running.*R5 +✓ Clean.*high\s+Missing timeout/s);
		assert.deepEqual(reviewRows(list)[0], ["R1", other]);
		sawRunning = true;
	});
	assert.ok(sawRunning);
	assert.equal(result.details.round, 1);
	assert.equal(result.details.outcome, "clean");
	const otherGitDir = git("-C", other, "rev-parse", "--absolute-git-dir").toString().trim();
	const elapsed = [...history(join(cwd, ".git", "pi-review")), ...history(join(otherGitDir, "pi-review"))]
		.reduce((sum, run) => sum + run.durationMs, 0);
	const fullFooter = `New \uf4af  Clean 6 runs ${duration(elapsed)} $0.24 Tasks 2`;
	assert.equal(line(), fullFooter);
	await events.agent_settled({ type: "agent_settled" }, ctx);
	assert.equal(line(), fullFooter);

	const checkFinishedReviews = () => {
		const list = screen();
		assert.match(list, /Reviews +6 +finished\b/);
		assert.deepEqual(list.match(/\$[\d.]+/g), ["$0.04", "$0.04", "$0.04", "$0.04", "$0.02", "$0.06"]);
		const rows = reviewRows(list);
		assert.deepEqual(rows, [["R1", other], ...[5, 4, 3, 2, 1].map(n => [`R${n}`, cwd])]);
		assert.deepEqual(list.match(/Diff: [^\n]+/g), ["Diff: 1 file +3 −0", ...Array(5).fill("Diff: 1 file +1 −0")]);
		assert.match(list, /high\s+Missing timeout/);
		assert.ok(list.indexOf(other) < list.indexOf("Missing timeout"), "newest review should be above the oldest");
	};
	checkFinishedReviews(); // The same widget stays open through completion in another worktree.
	assert.ok(click(4)?.handled);
	assert.equal(overview, undefined);
	const checkRestoredFooter = () => {
		assert.equal(line(), fullFooter);
		const runs = visibleWidth(fullFooter.slice(0, fullFooter.indexOf("6 runs")));
		assert.ok(click(runs)?.handled);
		checkFinishedReviews();
		assert.ok(click(4)?.handled);
		assert.equal(overview, undefined);
		assert.equal(modalCalls, 0);
	};
	const restart = async (reason: "reload" | "fork" | "resume", manager: SessionManager) => {
		const previousSessionFile = ctx.sessionManager.getSessionFile()!;
		await events.session_shutdown({ type: "session_shutdown", reason, targetSessionFile: manager.getSessionFile() }, ctx);
		assert.equal(existsSync(join(cwd, ".git", "pi-review", ".lock")), false, "Pi may exit once shutdown settles");
		statuses.delete("pi-review");
		ctx.sessionManager = session.sessionManager = manager;
		original = new FooterComponent(session as any, data);
		dock.clear();
		dock.addChild(original);
		runReview = load();
		await events.session_start({ type: "session_start", reason, ...(reason !== "reload" && { previousSessionFile }) }, ctx);
	};
	// Reviews on another conversation branch still belong to this session.
	parent.branch(root);
	parent.appendMessage({ role: "user", content: "Continue on a different branch", timestamp: Date.now() });
	await restart("reload", parent);
	checkRestoredFooter();

	const file = parent.getSessionFile()!;
	const fork = SessionManager.forkFrom(file, cwd, sessionDir);
	assert.notEqual(fork.getSessionId(), parent.getSessionId());
	assert.deepEqual(fork.getEntries(), parent.getEntries());
	await restart("fork", fork);
	assert.equal(line(), "New Tasks 2");
	writeFileSync(join(cwd, "review.json"), "{");
	await restart("resume", SessionManager.open(file, sessionDir));
	checkRestoredFooter();
	writeFileSync(join(cwd, "review.json"), "{}");
	answers.push([diff], [finish()]);
	await runReview(ctx as unknown as ExtensionContext, {});
	assert.match(line(), / Clean 7 runs .+ \$0\.28 Tasks 2$/);

	let reload: Promise<void> | undefined;
	await runReview(ctx as unknown as ExtensionContext, {}, undefined, (_line, details) => {
		if (details?.status === "running") reload ??= restart("reload", ctx.sessionManager);
	});
	assert.ok(reload);
	await reload;
	assert.equal(history(join(cwd, ".git", "pi-review")).at(-1)?.status, "cancelled");
	assert.match(line(), / Cancelled ↻ 8 runs .+ \$0\.28 Tasks 2$/);
	assert.ok(click(4)?.handled);
	assert.match(screen(), /R7 +× Cancelled.*—.*Diff size unavailable/);
});

test("worktree rounds count attempts across tasks and bases independently of review policy", async t => {
	const { cwd, git } = featureRepo(t);
	const first = git("rev-parse", "HEAD").toString().trim();
	writeFileSync(join(cwd, "code"), "new text\n");
	git("commit", "-qam", "change");
	const events: Record<string, any> = {};
	const entries: Result[] = [];
	let command: any;
	const runReview = registerReviews({
		registerCommand(name: string, value: any) { if (name === "review") command = value; },
		on(event: string, handler: any) { events[event] = handler; }, appendUsage() {},
		appendEntry(_kind: string, entry: { result: Result }) { entries.push(entry.result); },
	} as any);
	initTheme("dark");
	let status = "";
	const { answers, modelRegistry, model } = await mockProvider(t, cwd);
	const ctx = {
		cwd, mode: "tui", sessionManager: SessionManager.inMemory(cwd),
		ui: { theme, setWidget() {}, notify() {}, setStatus(key: string, value: string) {
			if (key === "pi-review") status = stripTerminalSequences(value);
		} },
		model: model(), modelRegistry,
	};
	const run = async (round: number, base: string, partial: boolean, tree = cwd) => {
		answers.push([call("git", { operation: "diff" })], [call("finish_review", {
			summary: `Pass ${round}`, limits: partial ? ["Missing file"] : [], blocked: partial })]);
		const updates: number[] = [];
		const result = await runReview(ctx as unknown as ExtensionContext, { base, cwd: tree }, undefined, (_line, details) => {
			if (!details) return;
			updates.push(details.round);
			assert.ok(status.includes(` Round ${round} `), status);
		});
		assert.deepEqual([...new Set(updates)], [round]);
		assert.equal(result.details.round, round);
		assert.equal(result.details.outcome, partial ? "incomplete" : "clean");
		return result.result.round;
	};
	const policy = [];
	const other = join(cwd, "other");
	git("worktree", "add", "--detach", "-q", other);
	for (let i = 1; i <= 6; i++) {
		if (i === 4) await run(1, "main", false, other);
		policy.push(await run(i, i === 6 ? first : "main", i !== 3 && i !== 6));
	}
	assert.deepEqual(policy, [1, 1, 1, 2, 2, 1]);
	const runs = history(join(cwd, ".git", "pi-review"));
	assert.deepEqual(runs.map(r => r.round), policy);
	const otherGitDir = git("-C", other, "rev-parse", "--absolute-git-dir").toString().trim();
	const elapsed = [...runs, ...history(join(otherGitDir, "pi-review"))].reduce((sum, r) => sum + r.durationMs, 0);
	assert.ok(status.endsWith(`Clean 7 runs ${duration(elapsed)}`), status);
	await events.agent_settled({}, ctx);
	let opened = false;
	await command.handler("recap", { ...ctx, ui: { ...ctx.ui, custom(factory: any) {
		const tui = { terminal: { rows: 32 }, requestRender() {} };
		const view = factory(tui, theme, getKeybindings(), () => {});
		const render = () => stripTerminalSequences(view.render(100).join("\n"));
		assert.match(render(), /Round 1 · full.*Blocked.*No re-review requested.*Pass 1.*Missing file/s);
		view.handleInput("\x1b[C");
		assert.match(render(), /Round 2 · full.*Pass 2/s);
		view.handleInput("\x1b[D");
		view.handleInput("\x1b[D");
		assert.match(render(), /Round 6 · full.*Re-review not required.*Pass 6/s);
		assert.doesNotMatch(render(), /comment\.md/);
		for (const width of [10, 40, 70]) assert.ok(view.render(width).every((line: string) => visibleWidth(line) <= width));
		opened = true;
	} } });
	assert.ok(opened);
	assert.equal(await run(7, first, false), 2);
	assert.match(status, / Clean 8 runs /);

	// Fail only the final report write, with a high finding already checkpointed.
	const dir = join(cwd, ".git", "pi-review");
	const report = join(dir, "comment.md");
	answers.push(reviewDiff, [call("log_an_issue", { disposition: "blocking", severity: "high", title: "Lost change", evidence: "Stale write" })], () => {
		rmSync(report);
		mkdirSync(report);
		return finishReview();
	});
	const failure = await runReview(ctx as unknown as ExtensionContext, { base: first });
	const result: Result = failure.result;
	assert.equal(Value.Check(resultSchema, result), true);
	assert.equal(result.round, 3);
	assert.equal(result.status, "failed");
	assert.equal(result.outcome, "failed");
	assert.equal(result.rereview, true);
	assert.equal(result.report, "");
	assert.match(result.summary, /Could not write review report:.*(EISDIR|ENOTDIR|EPERM).*Checked code/s);
	assert.deepEqual(result.findings, [{ disposition: "blocking", id: "R8-F1", severity: "high", title: "Lost change", evidence: "Stale write" }]);
	const { diffSize, ...details } = failure.details;
	assert.deepEqual(diffSize, { files: 1, added: 1, removed: 1 });
	assert.deepEqual(details, { ...result, round: 8, thinking: details.thinking });
	assert.deepEqual(entries.at(-1), details);
	const saved = history(dir).at(-1)!;
	assert.equal(saved.reportFailed, true);
	const { report: _, ...fields } = result;
	assert.partialDeepStrictEqual(saved, fields);
	assert.match(status, / Failed ↻ 9 runs /);
	rmSync(report, { recursive: true });
	assert.equal(await run(9, first, false), result.round);
	assert.match(status, / Clean 10 runs /);
	const notices: string[] = [];
	await events.agent_settled({}, { ...ctx, ui: { ...ctx.ui, notify: (s: string) => notices.push(stripTerminalSequences(s)) } });
	assert.match(notices[0], /Round 8 +× Failed +↻ Re-review required\s+Round 9 \(retry\) +✓ Clean +Re-review not required/);
});

test("only current task review results reach the terminal once at settlement", async t => {
	const { cwd, git } = featureRepo(t);
	const commands: Record<string, any> = {}, events: Record<string, any> = {};
	const runReview = registerReviews({
		registerCommand(name: string, command: any) { commands[name] = command; },
		on(event: string, handler: any) { events[event] = handler; },
		appendUsage() {}, appendEntry(type: string, data: unknown) { ctx.sessionManager.appendCustomEntry(type, data); },
	} as any);
	const notices: string[] = [];
	const { answers, modelRegistry, model } = await mockProvider(t, cwd);
	const ctx = {
		cwd, sessionManager: SessionManager.inMemory(cwd), mode: "tui",
		ui: { theme, notify(message: string) { notices.push(stripTerminalSequences(message)); }, setStatus() {}, setWidget(_key: string, factory?: (tui: unknown) => Component) {
			// A third-party footer must keep ownership of its rendering and mouse handling.
			const dock = new Container();
			dock.addChild(new Container());
			factory?.({ children: [dock] });
		}, setFooter() { assert.fail("Replaced a custom footer"); } },
		model: model(), modelRegistry,
	};
	const issue = call("log_an_issue", { disposition: "blocking", title: "Expiry\ncheck", severity: "high", evidence: "No timeout" });
	const finish = (summary: string, limits: string[] = []) => call("finish_review", { summary, limits, blocked: !!limits.length });
	const run = async (...calls: ReturnType<typeof call>[]) => {
		if (calls.length) answers.push(reviewDiff, ...calls.map(action => [action]));
		else answers.push("400 invalid request");
		return runReview(ctx as unknown as ExtensionContext, {});
	};
	const mode = (taskSummary: string) => writeFileSync(join(cwd, "review.json"), JSON.stringify({ taskSummary }));
	const settle = () => events.agent_settled({}, ctx);
	await run(issue, finish("Original"));
	await events.agent_end?.({}, ctx);
	const clean = await run(finish("Checked again"));
	assert.doesNotMatch(JSON.stringify(clean), /Review summary|Original|Expiry/i);
	assert.equal(notices.length, 0);
	await settle();
	await settle();
	assert.equal(notices.length, 1);
	assert.match(notices[0], /\[review summary\] ✓ Clean.*Round 1 +1 blocking .*Round 2 +✓ Clean .*Checked again/s);
	assert.doesNotMatch(notices[0], /Not reported again|R1-F1|Expiry check|No timeout/);

	mode("detailed");
	await run(issue, finish("Third"));
	await run(finish("Limited", ["Coverage gap"]));
	git("checkout", "-qb", "another-cycle");
	await run(finish("Different branch"));
	await settle();
	assert.equal(notices[1].match(/\[review summary\]/g)?.length, 1);
	assert.match(notices[1], /Cycle 1 · vs .*Round 3 · Changes required.*Third.*R3-F1.*No timeout.*Round 4 · Incomplete.*Coverage limit\s+Coverage gap/s);
	assert.match(notices[1], /Coverage gap.*Cycle 2 · vs .*Round 5 · ✓ Clean.*Different branch.*resolution unconfirmed/s);
	assert.doesNotMatch(notices[1], /Original|Not reported again|comment\.md/);

	mode("issues");
	const previous = await run(issue, finish("Old cycle"));
	assert.equal(previous.result.round, 2);
	assert.equal(previous.details.round, 6);
	assert.equal(previous.details.findings[0].id, "R6-F1");
	let historyText = "";
	await commands.review.handler("history", { ...ctx, ui: { theme, notify(s: string) { historyText = stripTerminalSequences(s); } } });
	assert.match(historyText, /Round 6 · full.*R6-F1.*Round 5 · full.*Round 4 · full.*Round 3 · full.*R3-F1/s);
	git("checkout", "-qb", "other");
	await run(finish("New cycle"));
	await settle();
	assert.match(notices[2], /✓ Clean.*1 blocking.*New cycle.*Old cycle.*R6-F1.*Expiry check/s);
	assert.doesNotMatch(notices[2], /Not reported again/);
	await run(finish("Clean"));
	await settle();
	mode("off");
	await run(issue, finish("Hidden"));
	await settle();
	mode("compact");
	ctx.mode = "rpc";
	await run(finish("Noninteractive"));
	await settle();
	ctx.mode = "tui";
	await settle();
	assert.equal(notices.length, 3);

	answers.push(reviewDiff, [finish("Manual")]);
	assert.match(await manualReview(commands.review, ctx), /\[review\] ✓ Clean.*Round 11 · full.*Manual.*comment\.md/s);
	await settle();
	assert.equal(notices.length, 3);

	mode("issues");
	await run(finish("Partial", ["Missing file"]));
	await settle();
	assert.match(notices[3], /Incomplete.*Blocked · resolve before retrying.*Limit: Missing file/s);
	await run();
	await settle();
	assert.match(notices[4], /Failed.*Review failed/s);

	answers.push("400 invalid request");
	assert.match(await manualReview(commands.review, ctx), /\[review\] × Failed.*Round 14.*Review failed.*comment\.md/s);

	mode("compact");
	await run(finish("No defects", ["Missing dependency sources"]));
	await run(finish("Checked the API contract"));
	await settle();
	assert.match(notices[5], /Round 15 +Incomplete\s+Blocked · resolve before retrying · No re-review requested\s+Round 16 \(retry\) +✓ Clean\s+Re-review not required.*Earlier limit \(Round 15\): Missing dependency sources/s);

	writeFileSync(join(cwd, "review.json"), JSON.stringify({ fullRounds: 1, taskSummary: "issues" }));
	writeFileSync(join(cwd, "icon"), Buffer.from([0, 1, 2, 255]));
	git("add", "icon"); git("commit", "-qm", "binary");
	await run(call("finish_review", { summary: "Partial", limits: ["Read error"], blocked: false }));
	await run(finish("Checked icon"));
	writeFileSync(join(cwd, "code"), "fix\n");
	git("commit", "-qam", "fix");
	const fix = await run(finish("Checked fix"));
	assert.equal(fix.details.scope, "fix");
	await settle();
	assert.equal(fix.details.outcome, "clean");
	assert.deepEqual(fix.details.limits, []);
	assert.equal(notices.length, 6); // Issues-only mode: the earlier gap was covered on the same pinned range.

	// A code cycle can resume after a report. Neither verdict hides the other.
	mode("detailed");
	writeFileSync(join(cwd, "report.md"), "claim\n");
	await run(finish("Code first"));
	answers.push(reviewDiff, [finish("Report between")]);
	await runReview(ctx as unknown as ExtensionContext, { files: ["report.md"] });
	await run(issue, finish("Code last"));
	await settle();
	assert.equal(notices.at(-1)!.match(/\[review summary\]/g)?.length, 2);
	assert.match(notices.at(-1)!, /Code first.*Code last.*HEAD · report\.md.*Report between/s);
});

test("manual results stay in the session, fit any width and reach the recap after a reload", async t => {
	const { cwd } = featureRepo(t);
	let command: any;
	const events: Record<string, any> = {};
	const load = () => registerReviews({ registerCommand(name: string, value: any) { if (name === "review") command = value; },
		on(event: string, handler: any) { events[event] = handler; }, appendUsage() {},
		appendEntry(type: string, data: unknown) { ctx.sessionManager.appendCustomEntry(type, data); } } as any);
	const { answers, modelRegistry, model } = await mockProvider(t, cwd);
	const notices: string[] = [];
	const ctx = { cwd, mode: "tui", sessionManager: SessionManager.create(cwd, join(cwd, "sessions")), model: model(), modelRegistry,
		ui: { theme, notify(message: string) { notices.push(message); }, setStatus() {}, setWidget() {} } };
	const recap = async () => {
		let text = "";
		await command.handler("recap", { ...ctx, ui: { ...ctx.ui, async custom(factory: any) {
			text = stripTerminalSequences(factory({ terminal: { rows: 40 } }, theme, getKeybindings(), () => {}).render(100).join("\n"));
		} } });
		return text;
	};
	const runReview = load();
	const agent = (summary: string) => {
		answers.push(reviewDiff, [call("finish_review", { summary, limits: [] })]);
		return runReview(ctx as unknown as ExtensionContext, {});
	};
	answers.push(reviewDiff, finishReview());
	await manualReview(command, ctx);
	await agent("By the agent"); // Not settled until after the manual reviews.
	assert.match(await recap(), /By the agent/);

	answers.push(reviewDiff, [call("log_an_issue", { disposition: "blocking", severity: "high", title: "Missing timeout", evidence: "Never expires" })], finishReview());
	assert.match(await manualReview(command, ctx), /Changes required.*Checked code.*R3-F1.*Never expires/s);
	answers.push(reviewDiff, finishReview());
	await manualReview(command, ctx);
	assert.deepEqual(notices, []); // Pi replaces a notification when the next one appears.
	const before = await recap();
	assert.match(before, /Round 3 .*Changes required.*Round 4 .*✓ Clean.*Never expires/s);
	assert.doesNotMatch(before, /By the agent|Round [12] /);

	await events.agent_settled({}, ctx);
	assert.equal(await recap(), before);
	const file = ctx.sessionManager.getSessionFile()!;
	ctx.sessionManager.appendMessage({ role: "user", content: "Thanks", timestamp: Date.now() });
	ctx.sessionManager.appendMessage({ role: "assistant", content: [], timestamp: Date.now() } as any);
	await events.session_shutdown({ reason: "reload" }, ctx);
	ctx.sessionManager = SessionManager.open(file, join(cwd, "sessions"));
	load();
	await events.session_start({ reason: "reload" }, ctx);
	assert.equal(await recap(), before);
	const entries = ctx.sessionManager.getEntries().filter(entry => entry.type === "custom");
	for (const width of [30, 100]) {
		const card = entryCard(entries[2], width);
		assert.match(card, /Never\s+expires/);
		assert.ok(card.split("\n").every(line => visibleWidth(line) <= width));
	}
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

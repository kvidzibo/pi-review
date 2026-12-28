import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { createEventBus, initTheme, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { getKeybindings, stripTerminalSequences, visibleWidth, type Component } from "@earendil-works/pi-tui";
import { worktree } from "../src/git.ts";
import { save } from "../src/history.ts";
import { adaptiveDefaults, defaults, type Run, type Settings } from "../src/schema.ts";
import { openSettings, parseSettings, readSettings } from "../src/settings.ts";

const enter = "\r", esc = "\x1b", down = "\x1b[B", backspace = "\x7f", clear = "\x15";

function setup(t: TestContext, models = [{ provider: "one", id: "reviewer" }, { provider: "two", id: "reviewer" }], scoped: typeof models = []) {
	const dir = mkdtempSync(join(tmpdir(), "pi-review-menu-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const path = join(dir, "review.json");
	initTheme("system");
	const events = createEventBus();
	const screens: string[] = [], errors: string[] = [], saved: Settings[] = [];
	const theme = { appearance: "dark", bg: (_: string, text: string) => text, fg: (_: string, text: string) => text, bold: (text: string) => text, style: (text: string) => text };
	const terminal = { rows: 45, columns: 80 };
	type Factory = (tui: { terminal: typeof terminal; requestRender(): void }, palette: typeof theme, keys: ReturnType<typeof getKeybindings>, done: (value: unknown) => void) => Component;
	const ui = {
		async custom(_factory: Factory): Promise<unknown> { throw new Error("Unexpected dialog"); },
		async editor(_title: string, _text: string): Promise<string | undefined> { return undefined; },
		async select(_title: string, options: string[]): Promise<string | undefined> { return options[0]; },
		notify(message: string, type: string) { if (type === "error") errors.push(message); },
	};
	const ctx = { mode: "tui", cwd: dir, ui, model: { provider: "one", id: "active" }, thinkingLevel: "high",
		scopedModels: scoped.map(model => ({ model })),
		modelRegistry: { getAvailable: () => models, getError: () => undefined,
			find: (provider: string, id: string) => models.find(model => model.provider === provider && model.id === id),
			refresh: async () => ({ aborted: false, errors: new Map() }) },
	} as unknown as ExtensionContext;
	// Drive the actual Pi lists and input fields, one sequence per dialog.
	async function run(...dialogs: (string | { click: string })[][]) {
		function drive(factory: Factory) {
			const keys = dialogs.shift();
			assert.ok(keys, "Unexpected dialog");
			let completed = false, result: unknown;
			const view = factory({ terminal, requestRender() {} }, theme, getKeybindings(), (value: unknown) => {
				completed = true;
				result = value;
			});
			function render(width: number) {
				const lines = view.render(width);
				for (const line of lines) assert.ok(visibleWidth(line) <= width, `Overflow at ${width}: ${stripTerminalSequences(line)}`);
				return lines;
			}
			for (const key of keys) {
				assert.ok(!completed, "Dialog closed before the last input");
				render(18);
				render(28);
				const width = terminal.columns;
				const lines = render(width).map(stripTerminalSequences);
				screens.push(lines.join("\n"));
				if (typeof key === "string") view.handleInput!(key);
				else {
					const y = lines.findIndex(line => line.includes(key.click));
					assert.notEqual(y, -1, key.click);
					const x = visibleWidth(lines[y].slice(0, lines[y].indexOf(key.click)));
					assert.ok(view.handleMouse!({ type: "click", button: "left", x, y, screenX: x, screenY: y,
						width, height: lines.length, shift: false, alt: false, ctrl: false })?.handled);
				}
			}
			assert.ok(completed, "Dialog did not close");
			return result;
		}
		// openSettings converts dialog failures to notifications. Preserve test failures.
		let failure: unknown;
		ui.custom = async factory => {
			try { return drive(factory); }
			catch (error) { failure = error; throw error; }
		};
		await openSettings(ctx, path, settings => saved.push(settings), events);
		if (failure) throw failure;
		assert.deepEqual(dialogs, [], errors.join("\n"));
	}
	return { dir, path, ctx, events, ui, terminal, run, screens, errors, saved, read: () => readSettings(path) };
}

test("/pi-review groups settings in navigation order at regular and wide widths", async t => {
	const { run, terminal, screens } = setup(t);
	for (const width of [75, 253]) {
		terminal.columns = width;
		await run([esc]);
		const menu = screens.at(-1)!;
		assert.match(menu, /Review settings.*Models & thinking.*→ Reviewer model.*Adaptive model.*Fallback model/s);
		assert.match(menu, /Fallback model.*Review policy.*Full review rounds.*Medium finding limit.*High-only from round\s+3.*Time limit \(minutes\)\s+60/s);
		assert.match(menu, /Medium finding limit.*Results & display.*Review summary.*After-task recap.*Bottom bar/s);
		assert.match(menu, /Bottom bar.*Configuration.*Agent interface\s+CLI.*Edit raw JSON.*Restore defaults/s);
		assert.doesNotMatch(menu, /Pi Context|model & thinking/);
	}
});

test("Agent interface saves immediately, indicates a pending switch and respects cancel and reset", async t => {
	const { path, run, read, ui, saved, screens } = setup(t);
	assert.equal(read().agentInterface, "cli");
	assert.equal(parseSettings('{"fullRounds":5}').agentInterface, "cli");
	assert.throws(() => parseSettings('{"agentInterface":"tool"}'), /agentInterface/);
	const notices: string[] = [];
	ui.notify = message => notices.push(message);
	const open = [..."interface", enter];
	ui.select = async () => undefined;
	await run(open, [esc]);
	assert.ok(!existsSync(path));

	const choices: string[][] = [];
	ui.select = async (_title, options) => { choices.push(options); return options[1]; };
	await run(open, [enter], [esc]);
	assert.deepEqual(choices, [["✓ CLI", "  Direct tools"], ["  CLI", "✓ Direct tools"]]);
	assert.deepEqual(saved, [{ ...defaults, agentInterface: "tools" }]);
	assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), saved[0]);
	assert.match(screens.at(-1)!, /Agent interface\s+Direct tools.*Active: CLI.*\/reload.*new session/s);
	assert.match(notices[0], /\/reload.*new session/);
	await run([..."reset", enter], [esc]);
	assert.deepEqual(read(), defaults);
	assert.equal(notices.length, 1);
});

test("long model values keep thinking on a continuation line at 75 columns", async t => {
	const { path, run, terminal, screens } = setup(t);
	const model = "provider/long-reviewer-model-with-version-2026";
	writeFileSync(path, JSON.stringify({ model, fallbackModel: model }));
	terminal.columns = 75;
	await run([esc]);
	assert.match(screens[0], /Reviewer model[^\n]*\n\s*Thinking: session \(high\)/);
	assert.match(screens[0], /Fallback model[^\n]*\n\s*Thinking: reviewer \(high\)/);
	terminal.columns = 253;
	await run([esc]);
	assert.ok(screens[1].includes(`${model} · session (high)`));
	assert.ok(screens[1].includes(`${model} · reviewer (high)`));
});

test("short menus keep the selected configuration row visible", async t => {
	const { run, terminal, screens } = setup(t);
	terminal.rows = 18;
	await run([...Array(12).fill(down), esc]);
	assert.match(screens.at(-1)!, /→ Restore defaults/);
	for (const screen of screens) assert.ok(screen.split("\n").length <= terminal.rows);
});

test("fuzzy label filtering survives a cancelled picker and Ctrl+U restores the menu", async t => {
	const { run, screens, saved } = setup(t);
	await run([..."flbck", enter], [esc], [clear, esc]);
	assert.match(screens.at(-2)!, /→ Fallback model/);
	assert.doesNotMatch(screens.at(-2)!, /Adaptive model|Review policy/);
	assert.match(screens.at(-1)!, /Adaptive model.*→ Fallback model.*Review policy/s);
	assert.deepEqual(saved, []);
});

test("Enter prioritizes the best label over earlier thinking levels and aliases", async t => {
	const { path, run, read, ui, screens } = setup(t);
	writeFileSync(path, '{"thinking":"medium"}');
	await run([..."medium", enter, "5", enter], [esc]);
	assert.equal(read().mediumLimit, 5);
	assert.match(screens.at(-1)!, /Reviewer model.*→ Medium finding limit/s);

	ui.select = async (_title, choices) => choices[1];
	await run([..."recap", enter], [esc]);
	assert.equal(read().taskSummary, "detailed");
	assert.match(screens.at(-1)!, /Review summary.*→ After-task recap/s);
});

test("clicking a numeric row starts inline editing on that row", async t => {
	const { run, read, screens } = setup(t);
	await run([{ click: "Medium finding limit" }, "7", enter], [esc]);
	assert.deepEqual(read(), { ...defaults, mediumLimit: 7 });
	assert.match(screens.at(-1)!, /→ Medium finding limit\s+7/);
});

test("the high-only round is editable and the medium limit explains where it applies", async t => {
	const { run, read, screens } = setup(t);
	await run([..."medium", clear, esc]);
	assert.match(screens.at(-2)!, /3\+ medium findings in rounds 1–2 or/);
	await run([..."high-only", enter, "1", enter], [esc]);
	assert.deepEqual(read(), { ...defaults, highOnlyFrom: 1 });
	await run([..."medium", clear, esc]);
	assert.match(screens.at(-2)!, /review again for any high or critical/);
});

test("no results cannot activate a row and a changed value clears a stale filter", async t => {
	const { run, screens, saved } = setup(t);
	await run([..."modelz", enter, { click: "Clear" }, "2", enter, "4", { click: "save for all projects" }], [esc]);
	assert.match(screens[7], /No matching settings/);
	assert.deepEqual(saved, [{ ...defaults, mediumLimit: 4 }]);
	assert.match(screens.at(-1)!, /Full review rounds.*→ Medium finding limit\s+4\b/s);
});

test("Escape discards invalid inline input without closing the menu", async t => {
	const { path, run, screens, saved, errors } = setup(t);
	writeFileSync(path, '{"fullRounds":42}');
	await run([..."rounds", enter, backspace, enter, esc, esc]);
	assert.match(screens.at(-2)!, /Full review rounds.*Enter a whole number from 1 to 100/s);
	assert.match(screens.at(-1)!, /→ Full review rounds\s+42/);
	assert.doesNotMatch(screens.at(-1)!, /Enter a whole number/);
	assert.deepEqual(saved, []);
	assert.deepEqual(errors, []);
	assert.equal(readFileSync(path, "utf8"), '{"fullRounds":42}');
});

test("unavailable review history leaves the settings menu open", async t => {
	const { dir, run, ui, screens } = setup(t);
	const notices: string[] = [];
	ui.notify = message => notices.push(message);
	const summary = [..."summary", enter];
	await run(summary, [esc]);
	assert.match(notices[0], /Git worktree/);
	assert.match(screens.at(-1)!, /→ Review summary/);

	execFileSync("git", ["init", "-q"], { cwd: dir });
	const tree = await worktree(dir);
	mkdirSync(tree.dir);
	const path = join(tree.dir, "history.json");
	writeFileSync(path, "broken");
	await run(summary, [esc]);
	assert.match(notices[1], /Could not read review history/);
	assert.match(screens.at(-1)!, /→ Review summary/);
	assert.equal(readFileSync(path, "utf8"), "broken");
});

test("review summary reads the latest worktree attempt, scrolls and returns without saving", async t => {
	const { dir, path, run, ui, screens, terminal } = setup(t);
	terminal.rows = 18;
	execFileSync("git", ["init", "-q"], { cwd: dir });
	const tree = await worktree(dir);
	const notices: string[] = [];
	ui.notify = message => notices.push(message);
	const summary = [..."summary", enter];
	await run(summary, [esc]);
	assert.match(notices[0], /No reviews in this worktree/);
	assert.ok(!existsSync(tree.dir));

	mkdirSync(tree.dir);
	const first: Run = {
		round: 1, scope: "full", cycle: 1, branch: "demo", target: "main", base: "a", tip: "a", mergeBase: "a", head: "b",
		model: "test/review", thinking: "high", durationMs: 2000, requirements: "", partial: false,
		status: "completed", outcome: "clean", rereview: false, summary: "Old summary", limits: [], findings: [],
	};
	save(tree.dir, [first, { ...first, cycle: 2, branch: "next", outcome: "changes_required", rereview: true, summary: "Checked sessions",
		findings: [{ id: "R2-F1", severity: "high", title: "Missing expiry check", evidence: "Evidence ".repeat(140) }],
		limits: ["Missing context"] }]);
	const before = readFileSync(join(tree.dir, "history.json"));
	await run(summary, ["\x1b[6~", "\x1b[6~", esc], [esc]);
	assert.ok(screens.some(s => /\[review summary\].*Round 2.*Checked sessions.*R2-F1.*Missing expiry check/s.test(s)));
	assert.ok(screens.some(s => /Limit: Missing context.*comment.md/s.test(s)));
	assert.match(screens.at(-1)!, /→ Review summary/);
	assert.doesNotMatch(screens.join("\n"), /Old summary/);
	assert.deepEqual(readFileSync(join(tree.dir, "history.json")), before);
	assert.ok(!existsSync(path));
	assert.ok(!existsSync(join(tree.dir, "comment.md")));

	save(tree.dir, [{ ...first, status: "failed", outcome: "failed", summary: "Report unavailable", reportFailed: true }]);
	screens.length = 0;
	await run(summary, [esc], [esc]);
	assert.match(screens.join("\n"), /Report unavailable/);
	assert.doesNotMatch(screens.join("\n"), /comment\.md/);

	mkdirSync(join(tree.dir, ".lock"));
	await run(summary, [esc]);
	assert.match(notices.at(-1)!, /Review in progress/);
});

test("choose reviewer model then thinking, saving both only on confirmation", async t => {
	const { path, run, read, screens, errors } = setup(t);
	await run([enter], [..."nomatches", esc], [esc]);
	assert.ok(!existsSync(path));
	assert.match(screens[0], /session \(one\/active\)/);
	assert.match(screens[0], /session \(high\)/);
	await run([..."think", enter], [..."two", enter], [esc], [esc]);
	assert.match(screens.at(-2)!, /Reviewer thinking · two\/reviewer/);
	assert.ok(!existsSync(path));
	await run([enter], [..."two", enter], [down, down, enter], [esc]);
	assert.deepEqual(read(), { ...defaults, model: "two/reviewer", thinking: "minimal" });
	assert.match(screens.at(-1)!, /→ Reviewer model\s+two\/reviewer · minimal/);
	await run([enter], [..."session", enter], [enter], [esc]);
	assert.deepEqual(read(), { ...defaults, thinking: "minimal" });
	await run([enter], [enter], ["\x1b[A", "\x1b[A", enter], [esc]);
	assert.deepEqual(read(), defaults);
	assert.deepEqual(errors, []);
});

test("model picker opens on scoped models, Tab shows all, and an out-of-scope pin stays visible", async t => {
	const { run, screens, read, errors } = setup(t, undefined, [{ provider: "one", id: "reviewer" }]);
	await run([enter], [..."reviewer", "\t", down, enter], [enter], [esc]);
	assert.match(screens[1], /→ ✓ session/);
	assert.match(screens[1], /reviewer \[one\]/);
	assert.doesNotMatch(screens[1], /\[two\]/);
	assert.match(screens[10], /> reviewer.*\[one\].*\[two\]/s);
	assert.equal(read().model, "two/reviewer");
	screens.length = 0;
	await run([enter], ["\t", "\t", ..."session", enter], [enter], [esc]);
	assert.match(screens[1], /→ ✓ reviewer \[two\]/);
	assert.doesNotMatch(screens[2], /\[two\]/);
	assert.deepEqual(read(), defaults);
	assert.deepEqual(errors, []);
});

test("fallbackModel is optional and requires a provider/model identity", () => {
	assert.deepEqual(parseSettings("{}"), defaults);
	assert.equal(parseSettings('{"fallbackModel":"local/team/reviewer"}').fallbackModel, "local/team/reviewer");
	for (const fallbackModel of ["", "Off", "reviewer", "/reviewer", "local/", "local/team reviewer", "local team/reviewer", null, 12]) {
		assert.throws(() => parseSettings(JSON.stringify({ fallbackModel })), /fallbackModel \(provider\/id\)/);
	}
});

test("Pi Context defaults to Default, saves choices locally and never writes on cancel", async t => {
	const { path, events, run, screens, errors, saved, read } = setup(t);
	await run([esc]);
	assert.doesNotMatch(screens[0], /Pi Context/);
	const open = [down, down, down, enter];
	const reads: unknown[] = [];
	events.on("pi-context:presets-v1", (data: any) => {
		reads.push(Object.keys(data));
		data.reply(Promise.resolve(["Default", "Focused", "Other"]));
	});
	await run(open, [esc], [esc]);
	assert.ok(!existsSync(path));
	assert.match(screens.at(-1)!, /Fallback model.*Pi Context\s+Default.*Review policy/s);
	await run(open, [down, enter], [esc]);
	assert.equal(read().contextPreset, "Focused");
	await run(open, ["\x1b[A", enter], [esc]);
	assert.equal(read().contextPreset, "Default");
	await run(open, [esc], [esc]);
	assert.match(screens.at(-1)!, /Pi Context\s+Default/);
	assert.deepEqual(saved.map(s => s.contextPreset), ["Focused", "Default"]);
	assert.deepEqual(reads, [["reply"], ["reply"], ["reply"], ["reply"]]);
	assert.deepEqual(errors, []);
	for (const contextPreset of ["", " ", "bad\nname", null, 3]) {
		assert.throws(() => parseSettings(JSON.stringify({ contextPreset })), /contextPreset/);
	}
});

test("failed preset listing hides the picker without writing settings", async t => {
	const { events, path, run, screens, errors } = setup(t);
	events.on("pi-context:presets-v1", (data: any) => data.reply(Promise.reject(new Error("Cannot list presets"))));
	await run([esc]);
	assert.deepEqual(errors, ["Cannot list presets"]);
	assert.doesNotMatch(screens[0], /Pi Context/);
	assert.ok(!existsSync(path));
});

test("fallback thinking accepts session or a valid thinking level", () => {
	for (const fallbackThinking of ["session", "off", "low", "max"]) {
		assert.equal(parseSettings(JSON.stringify({ fallbackThinking })).fallbackThinking, fallbackThinking);
	}
	for (const fallbackThinking of ["", "extra", null, 1]) {
		assert.throws(() => parseSettings(JSON.stringify({ fallbackThinking })), /fallbackThinking/);
	}
});

test("fallback picker defaults to Off, respects model scope, and saves independently", async t => {
	const { path, run, screens, read, errors } = setup(t, undefined, [{ provider: "one", id: "reviewer" }]);
	const fallback = [..."fallback", enter];
	writeFileSync(path, '{"model":"one/reviewer"}');
	await run(fallback, [esc], [esc]);
	assert.match(screens.at(-1)!, /→ Fallback model\s+Off/);
	assert.doesNotMatch(screens.at(-1)!, /Adaptive model|Full review rounds/);
	assert.match(screens.at(-2)!, /→ ✓ Off/);
	assert.match(screens.at(-2)!, /reviewer \[one\]/);
	assert.doesNotMatch(screens.at(-2)!, /\[two\]|Follow the session model/);
	assert.equal(readFileSync(path, "utf8"), '{"model":"one/reviewer"}');

	await run(fallback, ["\t", ..."two", enter], [enter], [esc]);
	assert.deepEqual(read(), { ...defaults, model: "one/reviewer", fallbackModel: "two/reviewer" });
	assert.match(screens.at(-2)!, /Fallback thinking · two\/reviewer.*→ ✓ reviewer/s);
	assert.match(screens.at(-1)!, /→ Fallback model\s+two\/reviewer · reviewer \(high\)/);
	await run(fallback, [enter], [down, down, enter], [esc]);
	assert.equal(read().fallbackThinking, "off");
	assert.match(screens.at(-1)!, /two\/reviewer · off/);

	await run(fallback, ["\t", enter], [esc]);
	assert.match(screens.at(-3)!, /→ ✓ reviewer \[two\]/);
	assert.match(screens.at(-2)!, /→\s+Off/);
	assert.doesNotMatch(screens.at(-2)!, /\[two\]/);
	assert.deepEqual(read(), { ...defaults, model: "one/reviewer" });
	assert.doesNotMatch(readFileSync(path, "utf8"), /fallbackModel/);
	assert.deepEqual(errors, []);
});

test("fallback thinking can follow the reviewer, follow the session, or stay pinned", async t => {
	const { path, run, screens, read } = setup(t);
	const fallback = [down, down, enter];
	const primary = { ...defaults, thinking: "low" };
	writeFileSync(path, JSON.stringify(primary));
	await run(fallback, [..."two", enter], [down, enter], [esc]);
	const both = { ...primary, fallbackModel: "two/reviewer" };
	assert.deepEqual(read(), { ...both, fallbackThinking: "session" });
	assert.match(screens.at(-1)!, /two\/reviewer · session \(high\)/);
	await run(fallback, [..."one", enter], [esc], [esc]);
	assert.deepEqual(read(), { ...both, fallbackThinking: "session" });
	await run(fallback, [enter], [down, down, enter], [esc]);
	assert.deepEqual(read(), { ...both, fallbackThinking: "minimal" });
	await run([enter], [enter], [down, enter], [esc]);
	assert.deepEqual(read(), { ...both, thinking: "medium", fallbackThinking: "minimal" });
	await run(fallback, [enter], ["\x1b[A", "\x1b[A", "\x1b[A", enter], [esc]);
	assert.deepEqual(read(), { ...both, thinking: "medium" });
	assert.match(screens.at(-1)!, /two\/reviewer · reviewer \(medium\)/);
});

test("reset explains the preset change before dropping the local choice", async t => {
	const { path, run, ui, read, errors } = setup(t);
	writeFileSync(path, JSON.stringify({ contextPreset: "Focused" }));
	let choice = 0;
	ui.select = async (title, options) => {
		assert.match(title, /Pi Context preset to Default/);
		return options[choice];
	};
	await run([..."reset", enter], [esc]);
	assert.equal(read().contextPreset, "Focused");
	choice = 1;
	await run([..."reset", enter], [esc]);
	assert.deepEqual(read(), defaults);
	assert.deepEqual(errors, []);
});

test("a missing fallback pin remains visible and reset turns it off", async t => {
	const { path, run, ui, screens, read, errors } = setup(t, []);
	writeFileSync(path, '{"fallbackModel":"missing/model"}');
	await run([..."fallback", enter], [esc], [esc]);
	assert.match(screens.at(-2)!, /→ ✓ model \(unavailable\) \[missing\]/);
	assert.match(screens.at(-2)!, /\/login/);
	assert.equal(read().fallbackModel, "missing/model");
	ui.select = async (_title, options) => options[1];
	await run([..."reset", enter], [esc]);
	assert.deepEqual(read(), defaults);
	assert.deepEqual(errors, []);
});

test("only model IDs, not provider names, can contain slashes in a saved pin", async t => {
	const { run, screens, read, errors } = setup(t, [
		{ provider: "local/team", id: "review" },
		{ provider: "local", id: "team/review" },
	]);
	await run([enter], [down, enter], [enter], [esc]);
	assert.doesNotMatch(screens[1], /local\/team/);
	assert.match(screens[1], /team\/review \[local\]/);
	assert.equal(read().model, "local/team/review");
	assert.deepEqual(errors, []);
});

test("scoped fallback pins round-trip with a colliding provider outside the settings format", async t => {
	const models = [{ provider: "local/team", id: "review" }, { provider: "local", id: "team/review" }];
	const { run, screens, read, errors } = setup(t, models, models);
	const open = [..."fallback", enter];
	await run(open, [down, enter], [enter], [esc]);
	assert.equal(read().fallbackModel, "local/team/review");
	await run(open, [esc], [esc]);
	assert.match(screens.at(-2)!, /→ ✓ team\/review \[local\]/);
	assert.doesNotMatch(screens.at(-2)!, /\[local\/team\]/);
	assert.deepEqual(errors, []);
});

test("unrepresentable providers still permit session follow", async t => {
	const { run, screens, errors } = setup(t, [{ provider: "local/team", id: "review" }]);
	await run([enter], [esc], [esc]);
	assert.match(screens[1], /→ ✓ session/);
	assert.doesNotMatch(screens[1], /local\/team/);
	assert.deepEqual(errors, []);
});

test("an unsavable or removed scope keeps the session row distinct from a colliding model", async t => {
	const collision = { provider: "one/active", id: "session" };
	const { path, run, screens, read, errors } = setup(t, [collision, { provider: "two", id: "reviewer" }],
		[collision, { provider: "gone", id: "removed" }]);
	writeFileSync(path, '{"model":"two/reviewer"}');
	await run([enter], ["\t", enter], [enter], [esc]);
	assert.match(screens[1], /→ ✓ reviewer \[two\]/);
	assert.match(screens[2], /→\s+session \(Follow/);
	assert.doesNotMatch(screens[2], /\[two\]|removed/);
	assert.deepEqual(read(), defaults);
	assert.deepEqual(errors, []);
});

test("a stale pin does not hide login guidance when there are no available models", async t => {
	const { path, run, screens, read } = setup(t, []);
	writeFileSync(path, '{"model":"missing/model"}');
	await run([enter], [down, esc], [esc]);
	assert.match(screens[1], /unavailable/);
	assert.match(screens[1], /\/login/);
	assert.equal(read().model, "missing/model");
});

test("a concurrent writer owns the settings lock until its save completes", async t => {
	const { path, run, errors } = setup(t);
	mkdirSync(`${path}.lock`);
	await run([enter], [down, enter], [enter]);
	assert.match(errors[0], /save in progress/);
	assert.ok(!existsSync(path));
	assert.ok(existsSync(`${path}.lock`));
});

test("bottom bar previews, saves each toggle and restores defaults", async t => {
	const { path, run, read, errors, screens, ui } = setup(t);
	writeFileSync(path, '{"statusIcon":false,"fullRounds":4}');
	const bar = [..."bottom", enter];
	await run(bar, [" ", down, down, enter, down, down, down, " ", down, down, " ", esc], [esc]);
	assert.deepEqual(read().bottomBar, { short: true, elapsed: false, runs: false, cost: false });
	assert.match(screens.at(-1)!, /→ Bottom bar/);
	const first = screens.find(s => s.includes("Short format"))!;
	assert.match(first, /During review\s+\[review\] Round 2 3 blocking 45s/);
	assert.match(first, /After review\s+\[review\] Clean 3 runs 2m 15s \$1\.26/);
	assert.match(first, /Combined cost\s+On/);
	assert.match(screens.at(-2)!, /Combined cost\s+Off/);
	assert.match(screens.at(-2)!, /During review\s+\[review\] R2 ⚠ 3/);
	assert.match(screens.at(-2)!, /After review[^\S\n]+\[review\] ✓ 2:15 *$/m);
	assert.equal(read().fullRounds, 4);
	await run(bar, [esc], [esc]);
	assert.match(screens.at(-2)!, /Elapsed time\s+Off/);
	ui.select = async (_title, choices) => choices[1];
	await run([..."reset", enter], [esc]);
	assert.deepEqual(read(), defaults);
	assert.deepEqual(errors, []);
});

test("adaptive thresholds require a complete, strictly ordered pair of integer points", () => {
	assert.equal(parseSettings("{}").adaptive, undefined);
	for (const [switchAt, returnAt] of [[1, 0], [100, 99], [17, 12]]) {
		const adaptive = { enabled: true, switchAt, returnAt };
		assert.deepEqual(parseSettings(JSON.stringify({ adaptive })).adaptive, adaptive);
	}
	for (const adaptive of [null, false, {}, ...[
		{ enabled: undefined }, { switchAt: undefined }, { returnAt: undefined }, { enabled: 1 },
		{ switchAt: 5 }, { returnAt: 17 }, { returnAt: -1 }, { switchAt: 101 },
		{ switchAt: 12.5 }, { returnAt: 1.5 }, { model: "other/model" },
		{ savingModel: "other/model" }, { savingModel: "claude-bridge/" }, { savingModel: "claude-bridge/bad id" },
	].map(change => ({ ...adaptiveDefaults, ...change }))]) {
		assert.throws(() => parseSettings(JSON.stringify({ adaptive })), /adaptive/);
	}
});

test("adaptive model saves each change independently of reviewer thinking and fallback", async t => {
	const { path, run, read, screens, errors, saved } = setup(t);
	const primary = { ...defaults, model: "claude-bridge/claude-opus-5-6", thinking: "low",
		fallbackModel: "openai-codex/gpt-6.2-sol", fallbackThinking: "medium" };
	writeFileSync(path, JSON.stringify(primary));
	const open = [down, enter];
	await run(open, [esc], [esc]);
	assert.match(screens.at(-1)!, /→ Adaptive model\s+Off/);
	assert.equal(readFileSync(path, "utf8"), JSON.stringify(primary));
	await run(open, [" ", down, down, down, "\x1b[C", down, "\x1b[D", esc], [esc]);
	assert.deepEqual(saved.map(s => s.adaptive), [
		{ enabled: true, switchAt: 15, returnAt: 5 },
		{ enabled: true, switchAt: 16, returnAt: 5 },
		{ enabled: true, switchAt: 16, returnAt: 4 },
	]);
	assert.match(screens.at(-1)!, /→ Adaptive model\s+On · Opus 5\.6 → Sonnet 5\.6/);
	assert.match(screens.at(-2)!, /Primary reviewer\s+Opus 5\.6/);
	assert.match(screens.at(-2)!, /Conserve quota with\s+Sonnet 5\.6/);
	assert.match(screens.at(-2)!, /Switch at 36% used\. Return at 24% or less/);
	assert.deepEqual(read(), { ...primary, adaptive: { enabled: true, switchAt: 16, returnAt: 4 } });
	await run(open, [enter, esc], [esc]);
	assert.deepEqual(read(), { ...primary, adaptive: { enabled: false, switchAt: 16, returnAt: 4 } });
	assert.deepEqual(errors, []);
});

test("adaptive pickers change both models without losing thresholds, thinking or fallback", async t => {
	const models = ["claude-opus-5-6", "claude-sonnet-5-6", "claude-haiku-5-5"].map(id => ({ provider: "claude-bridge", id }));
	const other = { provider: "other", id: "unrelated" };
	const { path, run, read, screens, errors, saved } = setup(t, [...models, other], [other]);
	const initial = { ...defaults, model: "claude-bridge/claude-opus-5-6", thinking: "low", fallbackModel: "other/unrelated",
		adaptive: { enabled: true, switchAt: 12, returnAt: 4 } };
	writeFileSync(path, JSON.stringify(initial));
	const open = [down, enter];
	await run(open, [down, enter], [esc], [down, enter], [esc], [esc], [esc]);
	assert.deepEqual(saved, []);
	assert.match(screens.at(-2)!, /→ Conserve quota with\s+Sonnet 5\.6/);
	assert.doesNotMatch(screens.filter(s => s.includes("[claude-bridge]")).join("\n"), /unrelated/);

	await run(open, [down, enter], [..."sonnet", enter], [down, enter], [..."haiku", enter], [down, "\x1b[C", esc], [esc]);
	assert.ok(screens.some(s => s.includes("Inactive: choose two different Claude Bridge models")));
	assert.match(screens.at(-1)!, /On · Sonnet 5\.6 → Haiku 5\.5/);
	assert.deepEqual(read(), { ...initial, model: "claude-bridge/claude-sonnet-5-6",
		adaptive: { ...initial.adaptive, savingModel: "claude-bridge/claude-haiku-5-5", switchAt: 13 } });
	await run(open, [down, enter], [..."session", enter], [esc], [esc]);
	assert.equal(read().model, undefined);
	assert.equal(read().adaptive?.savingModel, "claude-bridge/claude-haiku-5-5");
	// With no Bridge models in scope and no pin, the primary picker must still offer Bridge models.
	await run(open, [down, enter], [..."opus", enter], [esc], [esc]);
	assert.equal(read().model, initial.model);
	assert.deepEqual(errors, []);
});

test("adaptive settings identify unsupported session reviewers and respect threshold bounds", async t => {
	const { path, run, read, screens, errors } = setup(t);
	const open = [..."adaptive", enter];
	for (const [switchAt, returnAt] of [[1, 0], [100, 99]]) {
		const adaptive = { enabled: true, switchAt, returnAt };
		writeFileSync(path, JSON.stringify({ adaptive }));
		await run(open, [down, down, down, switchAt === 1 ? "\x1b[D" : "\x1b[C", down, "\x1b[C", esc], [esc]);
		assert.deepEqual(read().adaptive, adaptive);
		assert.match(screens.at(-1)!, /Adaptive model\s+On · inactive/);
		assert.match(screens.at(-2)!, /Primary reviewer\s+session \(one\/active\)/);
		assert.match(screens.at(-2)!, /Inactive: choose two different Claude Bridge models/);
	}
	assert.match(screens.at(-2)!, /Switch at 100% used\. Return at 99% or less/);
	assert.deepEqual(errors, []);
});

test("adaptive settings distinguish Bridge model IDs from slash-containing session providers", async t => {
	const { ctx, path, run, screens } = setup(t);
	writeFileSync(path, JSON.stringify({ adaptive: { ...adaptiveDefaults, enabled: true } }));
	Object.assign(ctx.model!, { provider: "claude-bridge/team", id: "review" });
	await run([..."adaptive", enter], [esc], [esc]);
	assert.match(screens.at(-1)!, /Adaptive model\s+On · inactive/);
	assert.match(screens.at(-2)!, /Inactive: choose two different Claude Bridge models/);
	Object.assign(ctx.model!, { provider: "claude-bridge", id: "team/review" });
	await run([..."adaptive", enter], [esc], [esc]);
	assert.doesNotMatch(screens.at(-2)!, /Inactive/);
});

test("adaptive model respects a settings lock", async t => {
	const { path, run, errors } = setup(t);
	mkdirSync(path + ".lock");
	await run([down, enter], [enter]);
	assert.match(errors[0], /save in progress/);
	assert.ok(!existsSync(path));
});

test("bottom bar respects a settings lock", async t => {
	const { path, run, errors } = setup(t);
	mkdirSync(path + ".lock");
	await run([..."bottom", enter], [enter]);
	assert.match(errors[0], /save in progress/);
	assert.ok(!existsSync(path));
});

test("settings errors name the unknown and invalid keys", () => {
	const settings = { newOption: 1, fullRounds: 0, bottomBar: { extra: true }, adaptive: { enabled: 1, switchAt: 15, returnAt: 5 } };
	assert.throws(() => parseSettings(JSON.stringify(settings)), (error: Error) => {
		const [, unknown, invalid] = /^Invalid review\.json\. Unknown: (.+?)\. Invalid: (.+?)\. Expected/.exec(error.message)!;
		assert.deepEqual(unknown.split(", ").sort(), ["bottomBar.extra", "newOption"]);
		assert.deepEqual(invalid.split(", ").sort(), ["adaptive.enabled", "fullRounds"]);
		return true;
	});
	assert.throws(() => parseSettings('{"newOption":1}'), /^Error: Invalid review\.json\. Unknown: newOption\. Expected/);
});

test("legacy bashOnly accepts and discards booleans without relaxing validation", () => {
	assert.ok(!Object.hasOwn(defaults, "bashOnly"));
	for (const bashOnly of [true, false]) {
		assert.deepEqual(parseSettings(JSON.stringify({ bashOnly, fullRounds: 5 })), { ...defaults, fullRounds: 5 });
	}
	for (const bashOnly of ["true", 0, null, {}, []]) {
		assert.throws(() => parseSettings(JSON.stringify({ bashOnly })), /Legacy bashOnly must be a boolean/);
	}
	assert.throws(() => parseSettings('{"bashOnly":true,"tools":["bash"]}'), /Invalid review.json/);
});

test("the settings menu omits Bash only and leaves legacy files alone until saved", async t => {
	const { path, run, read, screens, errors } = setup(t);
	const original = '{"bashOnly":true,"fullRounds":5}\n';
	writeFileSync(path, original);
	assert.deepEqual(read(), { ...defaults, fullRounds: 5 });
	await run([esc]);
	assert.doesNotMatch(screens.at(-1)!, /Bash only/i);
	assert.equal(readFileSync(path, "utf8"), original);
	await run([..."rounds", enter, backspace, "6", enter], [esc]);
	assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), { ...defaults, fullRounds: 6 });
	assert.deepEqual(errors, []);
});

test("after-task display modes persist, cancel and reset independently of the saved review viewer", async t => {
	const { run, ui, read, screens, errors } = setup(t);
	const after = [..."after", enter];
	assert.equal(read().taskSummary, "compact");
	for (const [i, mode] of ["compact", "detailed", "issues", "off"].entries()) {
		ui.select = async (_title, choices) => choices[i];
		await run(after, [esc]);
		assert.equal(read().taskSummary, mode);
		assert.match(screens.at(-1)!, /→ After-task recap/);
	}
	ui.select = async () => undefined;
	await run(after, [esc]);
	assert.equal(read().taskSummary, "off");
	ui.select = async (_title, choices) => choices[1];
	await run([..."reset", enter], [esc]);
	assert.equal(read().taskSummary, "compact");
	assert.deepEqual(errors, []);
});

test("numeric fields enforce limits, explain the actual trigger and confirm reset", async t => {
	const { run, ui, read, errors, screens, saved } = setup(t);
	const rounds = [..."rounds", enter, "0", enter, backspace, ..."100", enter];
	const limit = [clear, down, enter, ..."101", enter, backspace, backspace, backspace, "0", enter];
	await run(rounds, limit, [..."reset", enter], [esc]);
	assert.deepEqual(saved, [{ ...defaults, fullRounds: 100 }, { ...defaults, fullRounds: 100, mediumLimit: 0 }]);
	assert.deepEqual(read(), { ...defaults, fullRounds: 100, mediumLimit: 0 });
	assert.deepEqual(errors, []);
	assert.ok(screens.some(s => s.includes("Enter a whole number from 1 to 100")));
	assert.ok(screens.some(s => s.includes("Enter a whole number from 0 to 100")));
	assert.match(screens[rounds.length], /→ Full review rounds\s+100\b/);
	assert.doesNotMatch(screens[rounds.length], /Medium finding limit/);
	assert.match(screens[rounds.length + limit.length], /→ Medium finding limit\s+0\b.*1\+ medium findings/s);
	ui.select = async (_title, options) => options[1];
	await run([..."reset", enter], [esc]);
	assert.deepEqual(read(), defaults);
});

test("the time limit saves values above 100 and explains its range", async t => {
	const { run, read, errors, screens } = setup(t);
	await run([..."timeout", enter, ..."1441", enter, ..."120", enter], [esc]);
	assert.deepEqual(read(), { ...defaults, timeLimitMinutes: 120 });
	assert.ok(screens.some(s => s.includes("1–1440")));
	assert.ok(screens.some(s => s.includes("Enter a whole number from 1 to 1440")));
	assert.match(screens.at(-1)!, /→ Time limit \(minutes\)\s+120\b.*after 120 minutes/s);
	assert.deepEqual(errors, []);
});

test("raw editing can repair invalid settings and does not overwrite a concurrent change", async t => {
	const { path, ui, run, read, errors } = setup(t);
	writeFileSync(path, "broken");
	await run();
	assert.equal(readFileSync(path, "utf8"), "broken");
	ui.editor = async () => '{"fullRounds":1}';
	await run();
	assert.equal(read().fullRounds, 1);
	ui.editor = async () => {
		writeFileSync(path, '{"fullRounds":3}');
		return '{"fullRounds":2}';
	};
	await run([..."json", enter]);
	assert.match(errors.at(-1)!, /changed while editing/);
	assert.equal(read().fullRounds, 3);
	assert.ok(!existsSync(`${path}.lock`));
});

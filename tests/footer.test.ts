import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { createAgentSessionFromServices, createAgentSessionRuntime, createAgentSessionServices, FooterComponent, InteractiveMode,
	SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import { Container, stripTerminalSequences, type Terminal, type TuiAltScreen } from "@earendil-works/pi-tui";
import { openSettings, readSettings } from "../src/settings.ts";
import type { Result } from "../src/schema.ts";
import { ReviewStatus } from "../src/status.ts";

// Exercise the pinned Pi layout, footer lifecycle and mouse routing. Only the terminal is virtual.
test("Pi fullscreen routes clicks on the shared bottom row to the review only", async t => {
	const cwd = mkdtempSync(join(tmpdir(), "pi-review-footer-"));
	process.env.PI_OFFLINE = "1";
	process.env.PI_CODING_AGENT_DIR = cwd;
	let input: (data: string) => void;
	let columns = 90;
	const terminal: Terminal = {
		get columns() { return columns; }, rows: 24, kittyProtocolActive: false,
		start(onInput) { input = onInput; }, stop() {}, write() {}, async drainInput() {},
		moveBy() {}, hideCursor() {}, showCursor() {}, clearLine() {}, clearFromCursor() {}, clearScreen() {},
		setTitle() {}, setProgress() {}, setProgramStatus() {},
	};
	const runtime = await createAgentSessionRuntime(async options => {
		const services = await createAgentSessionServices({ ...options, settingsManager: SettingsManager.inMemory({ packages: [] }),
			resourceLoaderOptions: { noExtensions: true, noSkills: true, noThemes: true, noPromptTemplates: true, noContextFiles: true },
		});
		return { services, diagnostics: services.diagnostics, ...await createAgentSessionFromServices({ ...options, services }) };
	}, { cwd, agentDir: cwd, sessionManager: SessionManager.inMemory(cwd) });
	const mode = new InteractiveMode(runtime, { terminal, tuiMode: "fullscreen" });
	t.after(async () => { mode.stop(); await runtime.dispose(); rmSync(cwd, { recursive: true, force: true }); });
	await mode.init();
	const ctx = runtime.session.extensionRunner.createContext();
	let screen: TuiAltScreen;
	ctx.ui.setWidget("probe", tui => { screen = tui as TuiAltScreen; return new Container(); }, { placement: "belowEditor" });
	ctx.ui.setStatus("tasks", "Tasks 2");
	ctx.ui.setStatus("cache", "Cache  92%"); // Pi collapses adjacent spaces before measuring.
	const statusBar = new ReviewStatus();
	const update = statusBar.start(ctx, cwd);
	const progress = { status: "running", round: 1, scope: "full", model: "test",
		head: "1234", thinking: "off", toolCalls: 7, count: 0, elapsed: "5s" } as const;
	update(progress);
	const frame = () => {
		screen.renderNow();
		return screen.getScreenLines().map(stripTerminalSequences);
	};
	const click = async (column: number, row = terminal.rows) => {
		for (const suffix of ["M", "m"]) input(`\x1b[<0;${column};${row}${suffix}`);
		await setImmediate();
		return frame().join("\n");
	};
	const bottom = frame().at(-1)!.trim();
	assert.equal(bottom, "Cache 92% \uf4af  5s · Round 1 · 0 findings Tasks 2");
	// pi-child dispatches its own timer clicks only with the built-in footer.
	const dock = screen!.children.at(-1);
	assert.ok(dock instanceof Container && dock.children[0] instanceof FooterComponent);
	const timer = bottom.indexOf("5s") + 1;
	assert.match(await click(timer), /Running reviews\s+1\s+Esc  close[\s\S]*#1 .*7 tool calls.*5s/);
	input!("x");
	assert.equal(ctx.ui.getEditorText(), "x");
	update({ ...progress, elapsed: "6s", toolCalls: 8 });
	assert.match(frame().join("\n"), /8 tool calls.*6s/);
	assert.doesNotMatch(await click(timer + 1), /Running reviews/);
	update(progress);
	frame();
	assert.match(await click(timer), /Running reviews/);
	input!("\x1b");
	await setImmediate();
	assert.doesNotMatch(frame().join("\n"), /Running reviews/);
	assert.equal(ctx.ui.getEditorText(), "x");
	ctx.ui.setEditorText("");
	assert.doesNotMatch(await click(2), /7 tool calls/);
	assert.doesNotMatch(await click(bottom.length), /7 tool calls/);
	assert.match(await click(11), /7 tool calls/);
	input!("\x1b");
	await setImmediate();
	assert.doesNotMatch(frame().join("\n"), /7 tool calls/);
	assert.equal(frame().at(-1)!.trim(), bottom);

	// Compact only when the shared line would overflow, and keep click bounds
	// aligned when a neighbor changes or the pane is resized.
	columns = bottom.length;
	assert.equal(frame().at(-1)!.trim(), bottom);
	columns--;
	const compact = bottom.replace("Round 1", "R1");
	assert.equal(frame().at(-1)!.trim(), compact);
	assert.doesNotMatch(await click(compact.indexOf("Tasks") + 1), /7 tool calls/);
	assert.match(await click(compact.indexOf(" Tasks")), /7 tool calls/);
	input!("\x1b");
	await setImmediate();
	ctx.ui.setStatus("tasks", undefined);
	assert.equal(frame().at(-1)!.trim(), bottom.replace(" Tasks 2", ""));
	ctx.ui.setStatus("tasks", "Tasks 2");
	assert.equal(frame().at(-1)!.trim(), compact);
	columns = 90;
	assert.equal(frame().at(-1)!.trim(), bottom);
	// Change the live review from the menu without disturbing neighboring statuses.
	const path = join(cwd, "review.json");
	const menu = openSettings(ctx, path, next => statusBar.configure(ctx, next));
	const press = async (data: string) => { input!(data); await setImmediate(); };
	for (const key of "bottom\r") await press(key);
	const row = frame().findIndex(line => line.includes("Short format"));
	assert.ok(row >= 0, frame().join("\n"));
	assert.match(await click(6, row + 1), /Short format\s+On/);
	assert.equal(frame().at(-1)!.trim(), "Cache 92% \uf4af  5s · R1 · ⚠ 0 Tasks 2");
	assert.equal(readSettings(path).bottomBar?.short, true);
	for (let i = 0; i < 3; i++) {
		await press("\x1b[B");
		await press(" ");
	}
	assert.match(frame().join("\n"), /During review\s+Hidden/);
	assert.equal(statusBar.starting("Starting review · 1s elapsed"), undefined);
	assert.equal(frame().at(-1)!.trim(), "Cache 92% Tasks 2");
	await press("\x1b");
	await press("\x1b");
	await menu;
	assert.doesNotMatch(await click(11), /7 tool calls/);
	statusBar.configure(ctx, { bottomBar: { short: true, elapsed: false } });
	assert.equal(statusBar.starting("Starting review · 1s elapsed"), "Starting review");
	assert.equal(frame().at(-1)!.trim(), "Cache 92% \uf4af  R1 · ⚠ 0 Tasks 2");
	assert.match(await click(11), /7 tool calls/);
	await press("\x1b");
	statusBar.configure(ctx, {});
	const assertColor = (fg: "accent" | "success" | "warning" | "error" | "muted", text: string, times = 1) => {
		const styled = ctx.ui.theme.fg(fg, text);
		assert.equal(screen!.getScreenLines().at(-1)!.split(styled).length - 1, times, `${JSON.stringify(text)} should be ${fg}`);
	};
	assert.equal(frame().at(-1)!.trim(), bottom);
	assertColor("accent", "\uf4af ");
	assertColor("accent", "5s");
	assertColor("muted", " · ", 2);
	assert.match(await click(timer), /Running reviews/);
	let count = 0;
	for (const [status, outcome, fg, label] of [
		["completed", "clean", "success", "Clean"],
		["completed", "changes_required", "warning", "1 finding"],
		["completed", "incomplete", "warning", "Incomplete"],
		["failed", "failed", "error", "Failed"],
		["cancelled", "failed", "muted", "Cancelled"],
	] as const) {
		const finish = ++count === 1 ? update : statusBar.start(ctx, cwd);
		finish({ status, outcome, round: count, scope: "full", model: "test", head: "1234", base: "0123",
			rereview: false, summary: "", report: "", limits: [], findings: outcome === "changes_required"
				? [{ id: "F1", title: "Timeout", evidence: "No limit", severity: "high" }] : [] }, 5000);
		const time = `${count * 5}s`;
		const runs = `${count} run${count === 1 ? "" : "s"}`;
		const finished = frame();
		assert.equal(finished.at(-1)!.trim(), `Cache 92% \uf4af  ${time} · ${runs} · ${label} Tasks 2`);
		assertColor(fg, "\uf4af ");
		assertColor(fg, time);
		assertColor(fg, runs);
		assertColor("muted", " · ", 2);
		assert.doesNotMatch(finished.join("\n"), /Running reviews|Finished reviews/);
		const total = finished.at(-1)!.indexOf(time) + 1;
		assert.match(await click(total), new RegExp(`Finished reviews\\s+${count}[\\s\\S]*#${count} .*5s`));
		statusBar.configure(ctx, { bottomBar: { short: true, total: false } });
		const short = { clean: "", changes_required: " · ⚠ 1", incomplete: " · Incomplete", failed: status === "failed" ? "" : " · Cancelled" };
		assert.equal(frame().at(-1)!.trim(), `Cache 92% \uf4af  ×${count}${short[outcome]} Tasks 2`);
		assertColor(fg, `×${count}`);
		if (outcome === "clean" || status === "failed") {
			const bottomBar = { short: true, total: false, runs: false };
			statusBar.configure(ctx, { bottomBar });
			assert.equal(frame().at(-1)!.trim(), "Cache 92% \uf4af  Tasks 2");
			assertColor(fg, "\uf4af ");
			statusBar.configure(ctx, { statusIcon: false, bottomBar });
			assert.equal(frame().at(-1)!.trim(), "Cache 92% [review] Tasks 2");
			assertColor(fg, "[review]");
		}
		statusBar.configure(ctx, {});
	}
	const r: Result = { status: "completed", outcome: "clean", round: 1, scope: "full", model: "test", head: "1234", base: "0123",
		rereview: false, summary: "", report: "", limits: [], findings: [] };
	const prior = Array.from({ length: 12 }, (_, i) => ({ cwd, result: { ...r, round: i + 1 }, durationMs: 5000 }));
	statusBar.restore(ctx, prior, {});
	statusBar.start(ctx, cwd)({ ...r, round: 13 }, 7000);
	statusBar.configure(ctx, { bottomBar: { short: true } });
	const shortFooter = frame().at(-1)!;
	assert.equal(shortFooter.trim(), "Cache 92% \uf4af  1:07 · ×13 Tasks 2");
	assertColor("success", "1:07");
	const shortTime = shortFooter.indexOf("1:07") + 1;
	assert.match(await click(shortTime), /Finished reviews\s+13\s+↕/);
	const first = frame().findIndex(line => line.includes("#1 "));
	assert.ok(first > 0);
	input!(`\x1b[<65;8;${first + 1}M`);
	await setImmediate();
	assert.match(frame()[first], /#2 /);
	statusBar.configure(ctx, { bottomBar: { result: false, runs: false, total: false } });
	assert.doesNotMatch(frame().join("\n"), /Finished reviews/);
	assert.equal(frame().at(-1)!.trim(), "Cache 92% Tasks 2");
});

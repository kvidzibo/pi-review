import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { createAgentSessionFromServices, createAgentSessionRuntime, createAgentSessionServices, InteractiveMode,
	SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import { Container, stripTerminalSequences, type Terminal, type TuiAltScreen } from "@earendil-works/pi-tui";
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
	const update = new ReviewStatus().start(ctx, cwd, [], true);
	update({ status: "running", round: 1, scope: "full", model: "test",
		head: "1234", thinking: "off", toolCalls: 7, count: 0, elapsed: "5s" });
	const frame = () => {
		screen.renderNow();
		return screen.getScreenLines().map(stripTerminalSequences);
	};
	const click = async (column: number) => {
		for (const suffix of ["M", "m"]) input(`\x1b[<0;${column};${terminal.rows}${suffix}`);
		await setImmediate();
		return frame().join("\n");
	};
	const bottom = frame().at(-1)!.trim();
	assert.equal(bottom, "Cache 92% \uf4af  Round 1 · 5s · 0 findings Tasks 2");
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
	const mark = (fg: "accent" | "success" | "warning" | "error" | "muted") => ctx.ui.theme.fg(fg, "\uf4af ");
	assert.ok(screen!.getScreenLines().at(-1)!.includes(mark("accent")));
	for (const [status, outcome, fg, label] of [
		["completed", "clean", "success", "✔ Clean"],
		["completed", "changes_required", "warning", "1 finding"],
		["completed", "incomplete", "warning", "Incomplete"],
		["failed", "failed", "error", "✖ Failed"],
		["cancelled", "failed", "muted", "✖ Cancelled"],
	] as const) {
		update({ status, outcome, round: 1, scope: "full", model: "test", head: "1234", base: "0123",
			rereview: false, summary: "", report: "", limits: [], findings: outcome === "changes_required"
				? [{ id: "F1", title: "Timeout", evidence: "No limit", severity: "high" }] : [] }, 5000);
		assert.equal(frame().at(-1)!.trim(), `Cache 92% \uf4af  ${label} · 1 run · 5s Tasks 2`);
		assert.ok(screen!.getScreenLines().at(-1)!.includes(mark(fg)), label);
	}
});

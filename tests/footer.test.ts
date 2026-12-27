import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { createAgentSessionFromServices, createAgentSessionRuntime, createAgentSessionServices, FooterComponent, InteractiveMode,
	SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import { type Component, Container, stripTerminalSequences, truncateToWidth, visibleWidth, type Terminal, type TuiAltScreen } from "@earendil-works/pi-tui";
import { statusLine } from "../src/bottom-bar.ts";
import { openSettings, readSettings } from "../src/settings.ts";
import type { Result } from "../src/schema.ts";
import { ReviewStatus } from "../src/status.ts";

// Exercise the pinned Pi layout, footer lifecycle and mouse routing. Only the terminal is virtual.
test("Pi fullscreen routes the visible review status to one above-editor overview", async t => {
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
	const dock = screen!.children.at(-1);
	assert.ok(dock instanceof Container && dock.children[0] instanceof FooterComponent);
	const native: Component = dock.children[0];
	let contextClicks = 0;
	native.handleMouse = event => {
		if (event.type !== "click" || event.button !== "left" || event.x !== 1 || event.y !== native.render(event.width).length - 1) return;
		contextClicks++;
		return { handled: true };
	};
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
	assert.equal(statusBar.starting("Starting review · 1s elapsed"), "Starting review 1s elapsed");
	const bottom = frame().at(-1)!.trim();
	assert.equal(bottom, "Cache 92% \uf4af  Round 1 5s Tasks 2");
	// pi-child dispatches its own timer clicks only with the built-in footer.
	assert.ok(dock.children[0] instanceof FooterComponent);
	const timer = bottom.indexOf("5s") + 1;
	const reviewText = () => frame().slice(0, -1).join("\n");
	const liveHeader = /Reviews +1 +1 running · 0 finished\b/;
	assert.match(await click(timer), liveHeader);
	assert.equal(screen!.hasOverlay(), false);
	input!("x");
	assert.equal(ctx.ui.getEditorText(), "x");
	const running = frame();
	const heading = running.findIndex(line => liveHeader.test(line));
	const editor = running.findIndex(line => line.trim() === "x");
	assert.ok(heading >= 0 && editor > heading, running.join("\n"));
	assert.equal(running.filter(line => /Reviews\b/.test(line)).length, 1);
	const details = running.slice(heading + 1, editor).join("\n");
	for (const field of [/R1 +● Running\b/, /\bfull\b/, /7 tool calls/, /0 findings/,
		/\b5s\b/, /\b1234\b/, /\btest\b/, /\bthinking:\s*off\b/]) assert.match(details, field);
	assert.ok(details.includes(cwd));
	update({ ...progress, elapsed: "6s", toolCalls: 8, diffSize: { files: 2, added: 1200, removed: 42 } });
	assert.match(reviewText(), /Diff: 2 files \+1,200 −42/);
	assert.match(reviewText(), /8 tool calls/);
	assert.match(reviewText(), /\b6s\b/);
	assert.doesNotMatch(await click(bottom.indexOf("Round") + 1), liveHeader);
	update(progress);
	frame();
	assert.match(await click(timer), liveHeader);
	input!("\x1b");
	await setImmediate();
	assert.doesNotMatch(frame().join("\n"), liveHeader);
	assert.equal(ctx.ui.getEditorText(), "x");
	ctx.ui.setEditorText("");
	assert.doesNotMatch(await click(2), /7 tool calls/);
	assert.equal(contextClicks, 1);
	assert.doesNotMatch(await click(bottom.length), /7 tool calls/);
	assert.match(await click(11), /7 tool calls/);
	assert.equal(screen!.hasOverlay(), false);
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
	assert.equal(stripTerminalSequences(dock.children[0].render(columns * 2).at(-1)!).trim(), compact,
		"wide measurement probes must not republish the expanded label");
	assert.doesNotMatch(await click(compact.indexOf("Tasks") + 1), /● Running/);
	assert.match(await click(compact.indexOf(" Tasks")), /● Running/);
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
	assert.equal(frame().at(-1)!.trim(), "Cache 92% \uf4af  R1 0:05 Tasks 2");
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
	statusBar.configure(ctx, { bottomBar: { short: true, elapsed: false, round: false } });
	assert.equal(frame().at(-1)!.trim(), "Cache 92% Tasks 2");
	update({ ...progress, count: 1 });
	assert.equal(frame().at(-1)!.trim(), "Cache 92% \uf4af  ⚠ 1 Tasks 2");
	update(progress);
	statusBar.configure(ctx, { bottomBar: { short: true, elapsed: false } });
	assert.equal(statusBar.starting("Starting review · 1s elapsed"), "Starting review");
	assert.equal(frame().at(-1)!.trim(), "Cache 92% \uf4af  R1 Tasks 2");
	assert.match(await click(11), /7 tool calls/);
	await press("\x1b");
	statusBar.configure(ctx, {});
	const assertColor = (fg: "accent" | "success" | "warning" | "error" | "muted", text: string) => {
		const styled = ctx.ui.theme.fg(fg, text);
		assert.equal(screen!.getScreenLines().at(-1)!.split(styled).length - 1, 1, `${JSON.stringify(text)} should be ${fg}`);
	};
	assert.equal(frame().at(-1)!.trim(), bottom);
	assertColor("accent", "\uf4af ");
	assertColor("accent", "Round 1");
	assertColor("muted", "5s");
	assert.match(await click(timer), liveHeader);
	let count = 0;
	for (const [status, outcome, fg, label] of [
		["completed", "clean", "success", "Clean"],
		["completed", "changes_required", "warning", "1 blocking"],
		["completed", "incomplete", "warning", "Incomplete"],
		["failed", "failed", "error", "Failed"],
		["cancelled", "failed", "muted", "Cancelled"],
	] as const) {
		const finish = ++count === 1 ? update : statusBar.start(ctx, cwd);
		if (count > 1) {
			finish({ ...progress, round: count });
			assert.match(reviewText(), new RegExp(`Reviews +${count} +1 running · ${count - 1} finished\\b`));
		}
		finish({ status, outcome, round: count, scope: "full", model: "finished-model", head: "1234", base: "0123",
			rereview: false, summary: "", report: "", limits: [], findings: outcome === "changes_required"
				? [{ id: "F1", title: "Timeout", evidence: "No limit", severity: "high" }] : [] }, 5000, { files: 1, added: count, removed: 0 });
		const time = `${count * 5}s`;
		const runs = `${count} run${count === 1 ? "" : "s"}`;
		const finished = frame();
		assert.equal(finished.at(-1)!.trim(), `Cache 92% \uf4af  ${label} ${runs} ${time} Tasks 2`);
		assertColor(fg, "\uf4af ");
		assertColor("muted", time);
		assertColor("muted", runs);
		const list = reviewText();
		const finishedHeader = new RegExp(`Reviews +${count} +finished\\b`);
		assert.match(list, finishedHeader);
		assert.doesNotMatch(list, /● Running/);
		assert.match(list, new RegExp(`R${count}\\b`));
		assert.match(list, /\b5s\b/);
		assert.match(list, /\bfinished-model\b/);
		assert.ok(list.includes(`Diff: 1 file +${count} −0`));
		statusBar.configure(ctx, { bottomBar: { short: true, total: false } });
		const short = { clean: "✓", changes_required: "⚠ 1", incomplete: "Incomplete", failed: status === "failed" ? "✗" : "Cancelled" };
		assert.equal(frame().at(-1)!.trim(), `Cache 92% \uf4af  ${short[outcome]} ×${count} Tasks 2`);
		assertColor("muted", `×${count}`);
		assert.match(reviewText(), finishedHeader);
		if (outcome === "clean" || status === "failed") {
			const bottomBar = { short: true, total: false, runs: false };
			statusBar.configure(ctx, { bottomBar });
			assert.equal(frame().at(-1)!.trim(), `Cache 92% \uf4af  ${short[outcome]} Tasks 2`);
			assertColor(fg, "\uf4af ");
			statusBar.configure(ctx, { statusIcon: false, bottomBar });
			assert.equal(frame().at(-1)!.trim(), `Cache 92% [review] ${short[outcome]} Tasks 2`);
			assertColor(fg, "[review]");
			assert.doesNotMatch(await click(11), /Reviews\b/);
			assert.match(await click(18), finishedHeader); // Text fallback is clickable too.
		}
		statusBar.configure(ctx, {});
	}
	await press("\x1b");
	assert.doesNotMatch(reviewText(), /Reviews\b/);
	const r: Result = { status: "completed", outcome: "clean", round: 1, scope: "full", model: "test", head: "1234", base: "0123",
		rereview: false, summary: "", report: "", limits: [], findings: [] };
	// A phase with no visible fields still updates the open panel, in either direction.
	statusBar.configure(ctx, { bottomBar: { round: false, elapsed: false, findings: false } });
	frame();
	assert.match(await click(11), /Reviews +5 +finished\b/);
	const next = statusBar.start(ctx, cwd);
	next(progress);
	assert.equal(frame().at(-1)!.trim(), "Cache 92% Tasks 2");
	assert.match(reviewText(), /Reviews +6 +1 running · 5 finished.*7 tool calls.*R5 +× Cancelled/s);
	statusBar.configure(ctx, { bottomBar: { result: false, runs: false, total: false } });
	next(r, 5000);
	assert.equal(frame().at(-1)!.trim(), "Cache 92% Tasks 2");
	assert.match(reviewText(), /Reviews +6 +finished\b/);
	await press("\x1b");
	assert.doesNotMatch(reviewText(), /Reviews\b/);
	// Older session entries only have a task-local round; don't present it as a worktree ID.
	const prior = [
		...Array.from({ length: 10 }, (_, i) => ({ cwd, attempt: i + 1, result: { ...r, round: i + 1 }, durationMs: 5000 })),
		{ cwd, durationMs: 5000, result: r },
		{ cwd, durationMs: 5000, result: { ...r, outcome: "changes_required" as const,
			findings: [{ id: "R12-F1", title: "Timeout", severity: "high" as const, evidence: "No limit" }] } },
	];
	statusBar.restore(ctx, prior, {});
	statusBar.start(ctx, cwd)({ ...r, round: 13 }, 7000);
	statusBar.configure(ctx, { bottomBar: { short: true } });
	const shortFooter = frame().at(-1)!;
	assert.equal(shortFooter.trim(), "Cache 92% \uf4af  ✓ ×13 1:07 Tasks 2");
	assertColor("muted", "1:07");
	const shortTime = shortFooter.indexOf("1:07") + 1;
	assert.match(await click(shortTime), /Reviews +13 +finished +↕/);
	const newest = /\bR13\b/, oldest = /\bR1\b/;
	const initial = reviewText();
	assert.match(initial, newest);
	assert.doesNotMatch(initial, /Diff/);
	const rows = initial.split("\n");
	for (const status of [/^ *R12 +Changes required\b/, /^ *— +✓ Clean\b/]) {
		const index = rows.findIndex(line => status.test(line));
		assert.ok(index >= 0 && rows[index + 1]?.trimStart().startsWith(cwd), initial);
	}
	assert.doesNotMatch(initial, oldest);
	const first = frame().findIndex(line => newest.test(line));
	const wheel = (direction: 64 | 65) => press(`\x1b[<${direction};8;${first + 1}M`);
	await wheel(65);
	assert.notEqual(reviewText(), initial);
	await wheel(64);
	assert.equal(reviewText(), initial);
	for (let i = 0; i < 150 && !oldest.test(reviewText()); i++) await wheel(65);
	assert.match(reviewText(), oldest);
	statusBar.configure(ctx, { bottomBar: { result: false, runs: false, total: false } });
	assert.doesNotMatch(frame().join("\n"), /Reviews\b/);
	assert.equal(frame().at(-1)!.trim(), "Cache 92% Tasks 2");

	const advisory = { id: "R1-F1", disposition: "advisory", severity: "low", title: "Duplicate test", evidence: "Same inputs" } as const;
	statusBar.restore(ctx, [{ cwd, durationMs: 5000, result: { ...r, findings: [advisory] } }], {});
	assert.match(frame().at(-1)!, /Clean 1 advisory 1 run/);
	assertColor("success", "\uf4af ");
	assert.match(await click(11), /✓ Clean.*1 advisory.*R1-F1 +advisory +low +Duplicate test/s);
	statusBar.configure(ctx, { bottomBar: { short: true } });
	assert.match(frame().at(-1)!, /✓ ℹ 1 ×1 0:05 Tasks/);
	const mixed = statusBar.start(ctx, cwd);
	mixed({ ...progress, count: 2, advisoryCount: 1 });
	assert.match(frame().at(-1)!, /R1 ⚠ 1 ℹ 1 0:05 Tasks/);
	mixed({ ...r, outcome: "changes_required", findings: [advisory, { ...advisory, id: "R1-F2", disposition: "blocking" }] }, 5000);
	assert.match(frame().at(-1)!, /⚠ 1 ℹ 1 ×2 0:10 Tasks/);
	statusBar.configure(ctx, {});
	assert.match(frame().at(-1)!, /1 blocking · 1 advisory 2 runs 10s Tasks/);

	await press("\x1b");
	// A session-ID footer can reclaim context columns, insert dividers and add
	// rows above the statuses. Keep the native data long to catch estimated hits.
	ctx.ui.setStatus("cache", undefined);
	ctx.ui.setStatus("pi-context", "Context with a long meter");
	const review = "\uf4af  R1 0:09";
	const prefix = "界% │ ";
	// Include an identical visible label elsewhere: only the actual review owns hits.
	const duplicate = ctx.ui.theme.fg("accent", "\uf4af ") + review.slice(2);
	ctx.ui.setStatus("tasks", duplicate);
	statusBar.configure(ctx, { bottomBar: { short: true } });
	statusBar.start(ctx, cwd)({ ...progress, elapsed: "9s" });
	const wrapped: Component = dock.children[0];
	const original = wrapped.render.bind(wrapped);
	wrapped.render = width => {
		const [pwd, stats, statuses] = original(width);
		const wide = original(width + 128)[2];
		if (!statuses || !wide) return [pwd, stats];
		assert.ok(wide.endsWith(" " + duplicate));
		const rendered = wide.slice(0, -1 - duplicate.length).replace("Context with a long meter ", prefix)
			+ " │ " + duplicate;
		return [pwd, ...(width < 24 ? ["session ID"] : []), stats, truncateToWidth(rendered, width)];
	};
	const decorated = frame().at(-1)!.trimEnd();
	assert.equal(decorated, `${prefix}${review} │ ${review}`);
	const reviewWidth = visibleWidth(review);
	const start = visibleWidth(prefix) + 1;
	assert.doesNotMatch(await click(start - 2), /● Running/);
	assert.doesNotMatch(await click(start + reviewWidth), /● Running/);
	assert.doesNotMatch(await click(start + reviewWidth + 3), /● Running/);
	assert.doesNotMatch(await click(2), /● Running/);
	assert.equal(contextClicks, 2);
	assert.match(await click(start), /● Running/);
	assert.doesNotMatch(await click(start + reviewWidth - 1), /● Running/);
	columns = start + 3;
	assert.equal(frame().at(-1)!, prefix + "\uf4af...");
	const clickFooter = (x: number) => wrapped.handleMouse?.({ type: "click", button: "left", x,
		y: wrapped.render(columns).length - 1, width: columns, height: 4, screenX: x, screenY: terminal.rows - 1,
		shift: false, alt: false, ctrl: false });
	assert.equal(clickFooter(start), undefined); // Ellipsis, not review.
	assert.ok(clickFooter(start - 1)?.handled); // Only the icon is visible.
	assert.ok(clickFooter(start - 1)?.handled);
	columns--;
	assert.equal(clickFooter(start - 1), undefined); // Completely clipped.
	columns = 90;
	statusBar.configure(ctx, { bottomBar: { round: false, elapsed: false, findings: false } });
	assert.doesNotMatch(await click(start), /● Running/);
});

test("short fields lead with the result and keep a steady clock without truncating review data", () => {
	const theme = { fg: (_: string, text: string) => text, style: (text: string) => text } as unknown as Parameters<typeof statusLine>[0];
	const settings = { bottomBar: { short: true } };
	const running = { status: "running", round: 1, elapsed: "9s", count: 0 } as const;
	const finished = { status: "completed", outcome: "clean", rereview: false, count: 0, runs: 4, total: 9000, cost: 1.26 } as const;
	for (const [state, expected] of [
		[running, "R1 0:09"],
		[{ ...running, elapsed: "10s", round: 10 }, "R10 0:10"],
		[{ ...running, elapsed: "1m 0s" }, "R1 1:00"],
		[{ ...running, elapsed: "1h 2m 3s", round: 123, count: 2, advisoryCount: 1 }, "R123 ⚠ 1 ℹ 1 1:02:03"],
		[{ ...running, elapsed: "1h 0s" }, "R1 1:00:00"],
		[finished, "✓ ×4 0:09 $1.26"],
		[{ ...finished, total: 900 }, "✓ ×4 900ms $1.26"],
		[{ ...finished, count: 2, advisoryCount: 2 }, "✓ ℹ 2 ×4 0:09 $1.26"],
		[{ ...finished, runs: 123, outcome: "incomplete" }, "Incomplete ×123 0:09 $1.26"],
		[{ ...finished, outcome: "changes_required", rereview: true, count: 5 }, "⚠ 5 ↻ ×4 0:09 $1.26"],
		[{ ...finished, status: "failed", outcome: "failed", rereview: true }, "✗ ↻ ×4 0:09 $1.26"],
	] as const) assert.equal(statusLine(theme, settings, state), "\uf4af  " + expected);
	assert.equal(statusLine(theme, { ...settings, statusIcon: false }, running), "[review] R1 0:09");
	assert.equal(statusLine(theme, { bottomBar: { short: true, round: false } }, running), "\uf4af  0:09");
	const onlyCost = { result: false, runs: false, total: false };
	assert.equal(statusLine(theme, { bottomBar: onlyCost }, { ...finished, cost: 0 }), "\uf4af  $0.00");
	assert.equal(statusLine(theme, { bottomBar: { ...onlyCost, cost: false } }, finished), "");
	assert.equal(statusLine(theme, {}, running), "\uf4af  Round 1 9s");
});

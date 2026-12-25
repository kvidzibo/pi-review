import assert from "node:assert/strict";
import test from "node:test";
import type { ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import { resetCapabilitiesCache, setCapabilities, stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import { statusLine } from "../src/bottom-bar.ts";
import { footerIcons } from "../src/footer-icon.ts";

test("Kitty footer icons share the existing two cells and fall back when unavailable", t => {
	const original = process.env;
	process.env = { TERM: "xterm-kitty", KITTY_WINDOW_ID: "1" };
	setCapabilities({ images: "kitty", trueColor: true, hyperlinks: false });
	t.after(() => { process.env = original; resetCapabilitiesCache(); });
	const writes: string[] = [];
	const terminal = { isTTY: true, write: (data: string) => writes.push(data) };
	const tui = { mode: "fullscreen" };
	let widget: { render(): string[] } | undefined;
	const icons = footerIcons({
		setWidget(_key: string, factory?: (tui: unknown) => typeof widget) { widget = factory?.(tui); },
	} as Pick<ExtensionUIContext, "setWidget">, terminal);
	const theme = {
		fg: (_: string, s: string) => s, style: (s: string) => s, getFgAnsi: () => "\x1b[38;2;12;34;56m",
	} as unknown as ExtensionUIContext["theme"];
	const render = icons.render.bind(null, theme);
	const cells = "\u{10eeee}".repeat(2);
	for (const status of ["completed", "failed", "cancelled"] as const) {
		const state = { status, outcome: status === "completed" ? "clean" as const : "failed" as const, count: 0, runs: 2, total: 5000 };
		for (const bottomBar of [{}, { short: true }, { short: true, runs: false }, { short: true, runs: false, total: false }]) {
			const plain = statusLine(theme, { bottomBar }, state);
			const line = statusLine(theme, { bottomBar }, state, render);
			assert.equal(line, plain);
			assert.doesNotMatch(line, /[✔✖]/);
			if (bottomBar.total === false && status !== "cancelled") assert.equal(line.trim(), "\uf4af");
			assert.equal(visibleWidth(line), visibleWidth(plain));
		}
	}
	const running = { status: "running", round: 2, elapsed: "12s", count: 0 } as const;
	const settings = { bottomBar: { short: true } };
	const findings = { ...running, count: 3 };
	statusLine(theme, {}, findings, render);
	statusLine(theme, { bottomBar: { short: true, findings: false } }, findings, render);
	assert.equal(statusLine(theme, settings, running, render), "\uf4af  \u00a00:12 \u00a0R2");
	assert.equal(writes.length, 0);
	for (const state of [findings,
		{ status: "completed", outcome: "changes_required", count: 12, runs: 1, total: 5000 } as const]) {
		const plain = statusLine(theme, settings, state);
		const line = statusLine(theme, settings, state, render);
		assert.equal(stripTerminalSequences(line), plain.replace("⚠ ", cells));
		assert.equal(visibleWidth(line), visibleWidth(plain));
	}
	assert.equal(writes.length, 1);
	assert.match(writes[0], /^\x1b_Ga=T,U=1,.*c=2,r=1;/);
	tui.mode = "normal";
	widget!.render();
	assert.deepEqual(writes, [writes[0], writes[0]]);
	process.env.TMUX = "pane";
	assert.equal(render(), undefined);
	delete process.env.TMUX;
	terminal.isTTY = false;
	assert.equal(render(), undefined);
	icons.clear();
	assert.equal(widget, undefined);
	assert.equal(writes.filter(s => s.startsWith("\x1b_Ga=d,d=I,")).length, 1);
});

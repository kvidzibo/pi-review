import assert from "node:assert/strict";
import test from "node:test";
import type { ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import { resetCapabilitiesCache, setCapabilities, stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import { statusLine } from "../src/bottom-bar.ts";
import { footerIcons } from "../src/footer-icon.ts";

test("Kitty verdicts share the existing two cells and fall back when unavailable", t => {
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
			assert.equal(stripTerminalSequences(line), plain.replace(/[✔✖] /, cells));
			assert.equal(visibleWidth(line), visibleWidth(plain));
		}
	}
	assert.equal(writes.length, 2);
	for (const upload of writes) assert.match(upload, /^\x1b_Ga=T,U=1,.*c=2,r=1;/);
	tui.mode = "normal";
	widget!.render();
	assert.deepEqual(writes.slice(2), writes.slice(0, 2));
	process.env.TMUX = "pane";
	assert.equal(render("success", "✔"), undefined);
	delete process.env.TMUX;
	terminal.isTTY = false;
	assert.equal(render("success", "✔"), undefined);
	icons.clear();
	assert.equal(widget, undefined);
	assert.equal(writes.filter(s => s.startsWith("\x1b_Ga=d,d=I,")).length, 2);
});

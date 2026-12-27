import assert from "node:assert/strict";
import test from "node:test";
import type { ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import { resetCapabilitiesCache, setCapabilities, stripTerminalSequences } from "@earendil-works/pi-tui";
import { statusLine } from "../src/bottom-bar.ts";
import { footerIcons } from "../src/footer-icon.ts";

test("Kitty footer icons show each result in two cells and fall back to text when unavailable", t => {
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
	let rgb = "12;34;56";
	const theme = {
		fg: (_: string, s: string) => s, style: (s: string) => s, getFgAnsi: () => `\x1b[38;2;${rgb}m`,
	} as unknown as ExtensionUIContext["theme"];
	const render: Parameters<typeof statusLine>[3] = (name, fg) => icons.render(theme, name, fg);
	const cells = "\u{10eeee}".repeat(2);
	const short = { bottomBar: { short: true } };
	const draw = (state: Parameters<typeof statusLine>[2], settings: Parameters<typeof statusLine>[1] = short) =>
		statusLine(theme, settings, state, render);
	const running = { status: "running", round: 2, elapsed: "12s", count: 0 } as const;
	const done = { status: "completed", outcome: "clean", rereview: false, count: 0, runs: 2, total: 5000 } as const;
	const drawn = [
		[running, `${cells} R2 0:12`],
		[{ ...running, count: 5, advisoryCount: 2 }, `${cells} R2 ${cells}3 ${cells}2 0:12`],
		[done, `${cells} ×2 0:05`],
		[{ ...done, count: 2, advisoryCount: 2 }, `${cells} ${cells}2 ×2 0:05`],
		[{ ...done, outcome: "changes_required", rereview: true, count: 12 }, `${cells} 12 ${cells} ×2 0:05`],
		[{ ...done, outcome: "incomplete" }, `${cells} Incomplete ×2 0:05`],
		[{ ...done, status: "failed", outcome: "failed" }, `${cells} ×2 0:05`],
		[{ ...done, status: "cancelled", outcome: "failed" }, `${cells} Cancelled ×2 0:05`],
	] as const;
	for (const [state, expected] of drawn) assert.equal(stripTerminalSequences(draw(state)), expected);
	// One upload each: six bubbles, the warning, the advisory and the re-review loop. Redraws reuse them.
	assert.equal(writes.length, 9);
	const ids = writes.map(s => s.match(/^\x1b_Ga=T,U=1,q=2,i=(\d+),.*c=2,r=1;/)![1]);
	assert.equal(new Set(ids).size, 9);
	assert.equal(new Set(writes.map(s => s.split(";")[1])).size, 9);
	for (const [state] of drawn) draw(state);
	assert.equal(writes.length, 9);

	// Without symbols the result must still be readable; without Result the bubble stays neutral.
	assert.equal(draw(done, { ...short, statusIcon: false }), "[review] ✓ ×2 0:05");
	assert.equal(stripTerminalSequences(draw(done, { bottomBar: { short: true, runs: false, total: false } })), cells);
	assert.notEqual(draw(done, { bottomBar: { short: true, result: false } }), draw(done));
	assert.equal(writes.length, 10);

	tui.mode = "normal";
	widget!.render();
	assert.deepEqual(writes.slice(10), writes.slice(0, 10));
	rgb = "65;43;21";
	const before = writes.length;
	draw(done);
	assert.equal(writes.length, before + 1);
	assert.ok(writes.at(-1)!.includes(`i=${ids[3]},`), "a theme change recolours the existing image");
	process.env.TMUX = "pane";
	assert.equal(draw(done), "\uf4af  ✓ ×2 0:05");
	delete process.env.TMUX;
	terminal.isTTY = false;
	assert.equal(draw(done), "\uf4af  ✓ ×2 0:05");
	icons.clear();
	assert.equal(widget, undefined);
	assert.equal(writes.filter(s => s.startsWith("\x1b_Ga=d,d=I,")).length, 10);
});

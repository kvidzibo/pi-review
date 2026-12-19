import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { stripVTControlCharacters } from "node:util";
import { initTheme, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { getKeybindings, visibleWidth, type Component } from "@earendil-works/pi-tui";
import { defaults } from "../src/schema.ts";
import { openSettings, readSettings } from "../src/settings.ts";

const enter = "\r", esc = "\x1b", down = "\x1b[B", backspace = "\x7f";

function setup(t: TestContext) {
	const dir = mkdtempSync(join(tmpdir(), "pi-review-menu-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const path = join(dir, "review.json");
	initTheme("system");
	const screens: string[] = [], errors: string[] = [];
	const theme = { fg: (_: string, text: string) => text, bold: (text: string) => text };
	type Factory = (tui: { requestRender(): void }, palette: typeof theme, keys: ReturnType<typeof getKeybindings>, done: (value: unknown) => void) => Component;
	const ui = {
		async custom(_factory: Factory): Promise<unknown> { throw new Error("Unexpected dialog"); },
		async editor(_title: string, _text: string): Promise<string | undefined> { return undefined; },
		async select(_title: string, options: string[]) { return options[0]; },
		notify(message: string, type: string) { if (type === "error") errors.push(message); },
	};
	const ctx = { mode: "tui", ui, model: { provider: "one", id: "active" }, thinkingLevel: "high",
		modelRegistry: { getAvailable: () => [{ provider: "one", id: "reviewer" }, { provider: "two", id: "reviewer" }] },
	} as unknown as ExtensionContext;
	// Drive the actual Pi lists and input fields, one sequence per dialog.
	async function run(...dialogs: string[][]) {
		ui.custom = async factory => {
			const keys = dialogs.shift();
			assert.ok(keys, "Unexpected dialog");
			let completed = false, result: unknown;
			const view = factory({ requestRender() {} }, theme, getKeybindings(), (value: unknown) => {
				completed = true;
				result = value;
			});
			for (const key of keys) {
				for (const width of [18, 28, 80]) assert.ok(view.render(width).every(line => visibleWidth(line) <= width));
				screens.push(stripVTControlCharacters(view.render(80).join("\n")));
				view.handleInput!(key);
			}
			assert.ok(completed, "Dialog did not close");
			return result;
		};
		await openSettings(ctx, path);
		assert.deepEqual(dialogs, [], errors.join("\n"));
	}
	return { path, ui, run, screens, errors, read: () => readSettings(path) };
}

test("search, pin and clear independent model and thinking overrides", async t => {
	const { path, run, read, screens, errors } = setup(t);
	await run([enter], [..."nomatches", esc], [esc]);
	assert.ok(!existsSync(path));
	assert.match(screens[0], /session \(one\/active\)/);
	assert.match(screens[0], /session \(high\)/);
	await run([enter], [..."two", enter], [..."think", enter], [down, down, enter], [esc]);
	assert.deepEqual(read(), { ...defaults, model: "two/reviewer", thinking: "minimal" });
	await run([enter], [..."session", enter], [down, enter], ["\x1b[A", "\x1b[A", enter], [esc]);
	assert.deepEqual(read(), defaults);
	assert.deepEqual(errors, []);
});

test("numeric fields enforce limits, explain the actual trigger and confirm reset", async t => {
	const { run, ui, read, errors, screens } = setup(t);
	await run([..."rounds", enter], [backspace, "0", enter], [enter], [backspace, "1", "0", "0", enter],
		[down, enter], [backspace, "0", enter], [..."reset", enter], [esc]);
	assert.deepEqual(read(), { fullRounds: 100, mediumLimit: 0 });
	assert.equal(errors.length, 1);
	assert.match(errors[0], /whole number/);
	assert.ok(screens.some(s => s.includes("1+ medium findings")));
	ui.select = async (_title, options) => options[1];
	await run([..."reset", enter], [esc]);
	assert.deepEqual(read(), defaults);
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
});

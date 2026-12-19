import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { stripVTControlCharacters } from "node:util";
import { initTheme, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { getKeybindings, visibleWidth, type Component } from "@earendil-works/pi-tui";
import { defaults } from "../src/schema.ts";
import { openSettings, readSettings } from "../src/settings.ts";

const enter = "\r", esc = "\x1b", down = "\x1b[B", backspace = "\x7f";

function setup(t: TestContext, models = [{ provider: "one", id: "reviewer" }, { provider: "two", id: "reviewer" }]) {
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
		modelRegistry: { getAvailable: () => models },
	} as unknown as ExtensionContext;
	// Drive the actual Pi lists and input fields, one sequence per dialog.
	async function run(...dialogs: string[][]) {
		function drive(factory: Factory) {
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
		}
		// openSettings converts dialog failures to notifications. Preserve test failures.
		let failure: unknown;
		ui.custom = async factory => {
			try { return drive(factory); }
			catch (error) { failure = error; throw error; }
		};
		await openSettings(ctx, path);
		if (failure) throw failure;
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

test("only model IDs, not provider names, can contain slashes in a saved pin", async t => {
	const { run, screens, read, errors } = setup(t, [
		{ provider: "local/team", id: "review" },
		{ provider: "local", id: "team/review" },
	]);
	await run([enter], [down, enter], [esc]);
	assert.doesNotMatch(screens[1], /local\/team/);
	assert.match(screens[1], /team\/review\s+local/);
	assert.equal(read().model, "local/team/review");
	assert.deepEqual(errors, []);
});

test("unrepresentable providers still permit session follow without a login prompt", async t => {
	const { run, screens, errors } = setup(t, [{ provider: "local/team", id: "review" }]);
	await run([enter], [esc], [esc]);
	assert.match(screens[1], /Use the session model/);
	assert.doesNotMatch(screens[1], /\/login/);
	assert.deepEqual(errors, []);
});

test("a stale pin does not hide login guidance when there are no available models", async t => {
	const { path, run, screens, read } = setup(t, []);
	writeFileSync(path, '{"model":"missing/model"}');
	await run([enter], [down, esc], [esc]);
	assert.match(screens[1], /unavailable/);
	assert.match(screens[1], /\/login/);
	assert.match(screens[2], /\/login/);
	assert.equal(read().model, "missing/model");
});

test("a concurrent writer owns the settings lock until its save completes", async t => {
	const { path, run, errors } = setup(t);
	mkdirSync(`${path}.lock`);
	await run([enter], [down, enter]);
	assert.match(errors[0], /save in progress/);
	assert.ok(!existsSync(path));
	assert.ok(existsSync(`${path}.lock`));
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
	assert.ok(!existsSync(`${path}.lock`));
});

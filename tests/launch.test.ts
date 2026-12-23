import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test, type TestContext } from "node:test";
import { initTheme, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { getKeybindings, type Component } from "@earendil-works/pi-tui";
import { launchOptions } from "../src/launch.ts";
import { openSettings, parseSettings } from "../src/settings.ts";

const model = "fixture/reviewer", thinking = "high";
function command(code: string, signal = new AbortController().signal, cwd = process.cwd(), args: string[] = []) {
	return launchOptions([process.execPath, "-e", code, "--", ...args], model, thinking, cwd, signal);
}
function fixture(t: TestContext) {
	const dir = mkdtempSync(join(tmpdir(), "pi-review-launch-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	return dir;
}

function printPlan(plan: unknown) {
	return `console.log(${JSON.stringify(JSON.stringify(plan))})`;
}

test("review.json accepts a direct argv command and retains strict settings validation", () => {
	const launchArgsCommand = ["launcher", "--role", "code reviewer", ""];
	assert.deepEqual(parseSettings(JSON.stringify({ launchArgsCommand, fullRounds: 2 })).launchArgsCommand, launchArgsCommand);
	assert.equal(parseSettings("{}").launchArgsCommand, undefined);
	for (const value of [null, "launcher", [], [""], ["  "], ["launcher", 1], ["launcher", "nul\0"]]) {
		assert.throws(() => parseSettings(JSON.stringify({ launchArgsCommand: value })), /launchArgsCommand/);
	}
	assert.throws(() => parseSettings(JSON.stringify({ launchArgsCommand, unexpected: true })), /Invalid review.json/);
});

test("saving through settings UIs preserves the hidden command and existing preferences", async t => {
	const path = join(fixture(t), "review.json");
	const launchArgsCommand = ["launcher", "--role", "review"];
	const saved = { fullRounds: 3, bottomBar: { runs: false }, model, taskSummary: "detailed", launchArgsCommand };
	writeFileSync(path, JSON.stringify(saved));
	initTheme("system");
	const dialogs = [[..."after task", "\r"], ["\x1b"]];
	const errors: string[] = [];
	const ui = {
		async custom(factory: (tui: object, theme: object, keys: ReturnType<typeof getKeybindings>, done: (value: unknown) => void) => Component) {
			let result: unknown;
			const view = factory({ requestRender() {} }, {}, getKeybindings(), value => { result = value; });
			for (const key of dialogs.shift()!) view.handleInput!(key);
			return result;
		},
		async select(_title: string, options: string[]) { return options[0]; },
		notify(message: string, type: string) { if (type === "error") errors.push(message); },
	};
	await openSettings({ mode: "tui", ui } as unknown as ExtensionContext, path);
	assert.deepEqual(errors, []);
	assert.deepEqual(dialogs, []);
	assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), { mediumLimit: 2, ...saved, taskSummary: "compact" });

	const replacement = ["new-launcher"];
	await openSettings({ mode: "rpc", ui: { ...ui, async editor(_title: string, raw: string) {
		return JSON.stringify({ ...JSON.parse(raw), launchArgsCommand: replacement });
	} } } as unknown as ExtensionContext, path);
	assert.deepEqual(errors, []);
	assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), {
		mediumLimit: 2, ...saved, taskSummary: "compact", launchArgsCommand: replacement,
	});
});

test("default launch disables extension discovery and returns sanitized inherited environment", async t => {
	const before = process.env;
	process.env = { ...before, PI_CODING_AGENT_DIR: "relative-agent", pi_fixture_ROLE: "parent",
		PI_FIXTURE_FINGERPRINT: "parent", PI_CHILD_ENABLED: "1", PI_CHILD_MODEL: "old", PI_SUBAGENT_DEPTH: "4",
		PI_CODING_AGENT_SESSION_DIR: "parent-sessions", PI_REVIEW_WRAPPER_ACTIVE: "1", REVIEW_TEST_PASSTHROUGH: "keep" };
	t.after(() => { process.env = before; });
	const plan = await launchOptions(undefined, model, thinking, process.cwd(), new AbortController().signal);
	assert.deepEqual(plan.args, ["--no-extensions"]);
	assert.equal(plan.env.PI_CODING_AGENT_DIR, resolve("relative-agent"));
	assert.equal(plan.env.REVIEW_TEST_PASSTHROUGH, "keep");
	for (const key of ["pi_fixture_ROLE", "PI_FIXTURE_FINGERPRINT", "PI_CHILD_ENABLED", "PI_CHILD_MODEL",
		"PI_SUBAGENT_DEPTH", "PI_CODING_AGENT_SESSION_DIR", "PI_REVIEW_WRAPPER_ACTIVE"]) {
		assert.equal(plan.env[key], undefined);
		assert.ok(process.env[key]);
	}
});

test("launch command receives sanitized context and returns extension options and merged env", async t => {
	const cwd = fixture(t);
	const before = process.env;
	process.env = { ...before, PI_CODING_AGENT_DIR: "relative-agent", PI_FIXTURE_ROLE: "parent",
		PI_FIXTURE_FINGERPRINT: "parent", PI_CHILD_ENABLED: "1", PI_CHILD_MODEL: "old",
		REVIEW_TEST_PASSTHROUGH: "keep", REVIEW_TEST_OVERRIDE: "old" };
	t.after(() => { process.env = before; });
	const args = ["--review-role", "code reviewer", "--no-skills", "-e", "./worker.ts"];
	const literal = "review; echo $HOME";
	const plan = await command(`
		const { env } = process;
		console.log(JSON.stringify({args: ${JSON.stringify(args)}, env: {
			FIXTURE_CWD: process.cwd(), FIXTURE_ARG: process.argv[1],
			FIXTURE_AGENT_DIR: env.PI_CODING_AGENT_DIR, FIXTURE_PACKAGE: env.PI_PACKAGE_DIR,
			FIXTURE_MODEL: env.PI_CHILD_MODEL, FIXTURE_THINKING: env.PI_CHILD_THINKING,
			FIXTURE_INHERITED: [env.PI_FIXTURE_ROLE, env.PI_FIXTURE_FINGERPRINT, env.PI_CHILD_ENABLED].join('|'),
			PI_FIXTURE_ROLE: 'worker', PI_FIXTURE_FINGERPRINT: 'new', REVIEW_TEST_OVERRIDE: 'new',
		}}));
	`, undefined, cwd, [literal]);
	assert.deepEqual(plan.args, args);
	assert.equal(plan.env.FIXTURE_CWD, realpathSync(cwd));
	assert.equal(plan.env.FIXTURE_ARG, literal);
	assert.equal(plan.env.FIXTURE_AGENT_DIR, resolve("relative-agent"));
	assert.ok(plan.env.FIXTURE_PACKAGE);
	assert.equal(plan.env.FIXTURE_MODEL, model);
	assert.equal(plan.env.FIXTURE_THINKING, thinking);
	assert.equal(plan.env.FIXTURE_INHERITED, "||");
	assert.equal(plan.env.PI_FIXTURE_ROLE, "worker");
	assert.equal(plan.env.PI_FIXTURE_FINGERPRINT, "new");
	assert.equal(plan.env.REVIEW_TEST_PASSTHROUGH, "keep");
	assert.equal(plan.env.REVIEW_TEST_OVERRIDE, "new");
	assert.equal(process.env.REVIEW_TEST_OVERRIDE, "old");
	assert.deepEqual((await command(printPlan({ env: { ROLE: "reviewer" } }))).args, []);
	assert.deepEqual((await command(printPlan({ args: ["--extension-flag=review"] }))).args, ["--extension-flag=review"]);
});

test("invalid launch output cannot override worker controls or submit its own input", async () => {
	await assert.rejects(command('console.log("not JSON")'), /JSON/);
	for (const plan of [null, {}, { args: [], extra: true }, { args: null }, { args: [1] }, { args: ["nul\0"] },
		...[["--"], ["-e"], ["--model", "other"], ["--thinking=off"], ["--mode=json"], ["--agent-dir=/elsewhere"],
			["--session-dir", "elsewhere"], ["--no-session"], ["-r"], ["-p"], ["--approve"], ["--system-prompt", "other"],
			["--append-system-prompt", "other"], ["-t", "write"], ["--skill", "other"],
			["--prompt-template", "other"], ["@secret"], ["prompt"]].map(args => ({ args })),
		...Object.entries({ "INVALID=KEY": "x", PI_SUBAGENT_DEPTH: "0", pi_coding_agent_dir: "elsewhere",
			PI_CODING_AGENT_SESSION_DIR: "elsewhere", PI_CHILD_PROVIDER: "other", PI_PACKAGE_DIR: "elsewhere",
			PI_REVIEW_WRAPPER_ACTIVE: "0", ROLE: 1, NUL: "x\0" }).map(([key, value]) => ({ env: { [key]: value } })),
		{ env: null }, { env: [] }]) {
		await assert.rejects(command(printPlan(plan)), /launch/i, JSON.stringify(plan));
	}
});

test("launch failures, overflow and cancellation propagate without a fallback", async t => {
	const cwd = fixture(t);
	const controller = new AbortController();
	await assert.rejects(launchOptions([join(cwd, "missing")], model, thinking, cwd, controller.signal), /not found/);
	await assert.rejects(command('console.error("test-private-diagnostic"); process.exit(3)'),
		error => error instanceof Error && /exit code 3/.test(error.message) && !error.message.includes("test-private-diagnostic"));
	for (const stream of ["stdout", "stderr"]) {
		await assert.rejects(command(`process.${stream}.write(Buffer.alloc(256 * 1024 + 1))`), new RegExp(`${stream} maxBuffer`));
	}
	const pending = command("setInterval(() => {}, 1000)", controller.signal);
	const reason = new Error("Worker cancelled");
	controller.abort(reason);
	await assert.rejects(pending, error => error === reason);
	await assert.rejects(command("throw new Error('should not run')", controller.signal), error => error === reason);
});

test("launch command has a 15-second deadline", async t => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const pending = command("setInterval(() => {}, 1000)");
	t.mock.timers.tick(15_000);
	await assert.rejects(pending, /timed out after 15 seconds/);
});

test("launch kills the POSIX process group when a descendant holds its pipes open", { skip: process.platform === "win32" }, async t => {
	const kill = t.mock.method(process, "kill");
	await assert.rejects(command(`
		require("node:child_process").spawn(process.execPath, ["-e", "setTimeout(() => {}, 5000)"], {
			stdio: ["ignore", "inherit", "inherit"],
		}).unref();
	`), /output streams did not close/);
	assert.ok(kill.mock.calls.some(({ arguments: [pid, signal], error }) => pid < 0 && signal === "SIGKILL" && !error));
});

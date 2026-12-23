import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { createEventBus } from "@earendil-works/pi-coding-agent";
import { launchOptions, watchWorker } from "../src/launch.ts";
import { parseSettings } from "../src/settings.ts";

const model = { provider: "fixture", id: "reviewer" }, cwd = process.cwd();

test("standalone reviews disable discovery and do not inherit a parent preset or session", async t => {
	const before = process.env;
	process.env = { ...before, PI_CODING_AGENT_DIR: "relative-agent", PI_CONTEXT_ROLE: "parent",
		PI_CONTEXT_FINGERPRINT: "old", PI_CHILD_MODEL: "old", PI_CODING_AGENT_SESSION_DIR: "parent-sessions" };
	t.after(() => { process.env = before; });
	const { args, env } = await launchOptions(createEventBus(), model, cwd, new AbortController().signal);
	assert.deepEqual(args, ["--no-extensions"]);
	assert.equal(env.PI_CODING_AGENT_DIR, resolve("relative-agent"));
	for (const key of ["PI_CONTEXT_ROLE", "PI_CONTEXT_FINGERPRINT", "PI_CHILD_MODEL", "PI_CODING_AGENT_SESSION_DIR"]) {
		assert.equal(env[key], undefined);
		assert.ok(process.env[key]);
	}
});

test("a filtered preset supplies the only extension paths and uses the exact role, model and worktree", async () => {
	const events = createEventBus();
	const path = resolve("provider.ts");
	const { providerExtensions } = parseSettings(JSON.stringify({ providerExtensions: [`fixture=${path}`] }));
	const requests: unknown[] = [];
	events.on("pi-context:launch-v1", (data: any) => {
		const { reply, ...params } = data;
		requests.push(params);
		reply(Promise.resolve({ fingerprint: "new", reviewMethodology: "replace", extensions: params.providerExtensions ? [path] : [] }));
	});
	const { args, env, replaceMethodology } = await launchOptions(events, model, cwd, new AbortController().signal, providerExtensions);
	assert.equal(replaceMethodology, true);
	const expected = { role: "pi-review", model: "fixture/reviewer", cwd };
	assert.deepEqual(requests, [{ ...expected, providerExtensions: undefined }, { ...expected, providerExtensions }]);
	assert.deepEqual(args, ["--no-extensions", "-e", path]);
	assert.equal(env.PI_CONTEXT_ROLE, "pi-review");
	assert.equal(env.PI_CONTEXT_FINGERPRINT, "new");
});

test("a session provider cannot inherit mappings from its first path segment", async () => {
	const events = createEventBus();
	const mappings: unknown[] = [];
	events.on("pi-context:launch-v1", (data: any) => {
		mappings.push(data.providerExtensions);
		data.reply(Promise.resolve({ fingerprint: "preset", extensions: [] }));
	});
	const session = { provider: "fixture/team", id: "reviewer" };
	const { args } = await launchOptions(events, session, cwd, new AbortController().signal, ["fixture=/unused"]);
	assert.deepEqual(mappings, [undefined]);
	assert.deepEqual(args, ["--no-extensions"]);
});

test("configured provider mappings do not interfere with Default or unfiltered presets", async () => {
	for (const preset of [undefined, { fingerprint: "normal" }]) {
		const events = createEventBus();
		events.on("pi-context:launch-v1", (data: any) => data.reply(data.providerExtensions?.length
			? Promise.reject(new Error("requires a provider-only preset")) : Promise.resolve(preset)));
		const { args } = await launchOptions(events, model, cwd, new AbortController().signal, ["fixture=/unused"]);
		assert.deepEqual(args, preset ? [] : ["--no-extensions"]);
	}
});

test("a filtered preset already including the provider through a symlink needs no mappings", async t => {
	const dir = mkdtempSync(join(tmpdir(), "pi-review-links-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const link = join(dir, "provider");
	symlinkSync(cwd, link, "junction");
	const events = createEventBus();
	events.on("pi-context:launch-v1", (data: any) => data.reply(data.providerExtensions?.length
		? Promise.reject(new Error("requires a provider-only preset"))
		: Promise.resolve({ fingerprint: "normal", extensions: [join(link, "src/index.ts")] })));
	const { args } = await launchOptions(events, model, cwd, new AbortController().signal, ["fixture=" + resolve("src/index.ts")]);
	assert.deepEqual(args, ["--no-extensions", "-e", join(link, "src/index.ts")]);
});

test("authorizing a provider cannot silently change the selected preset or review methodology", async () => {
	for (const change of [{ fingerprint: "changed" }, { reviewMethodology: "replace" }]) {
		const events = createEventBus();
		events.on("pi-context:launch-v1", (data: any) => data.reply(Promise.resolve({
			fingerprint: "original", extensions: [], ...(data.providerExtensions && change),
		})));
		await assert.rejects(launchOptions(events, model, cwd, new AbortController().signal, ["fixture=/provider"]), /preset changed/);
	}
});

test("a preset without a fingerprint cannot enable discovery", async () => {
	const events = createEventBus();
	events.on("pi-context:launch-v1", (data: any) => data.reply(Promise.resolve({ fingerprint: "" })));
	await assert.rejects(launchOptions(events, model, cwd, new AbortController().signal), /fingerprint/);
});

test("cancelling during preset resolution does not wait for the extension", async () => {
	const events = createEventBus(), controller = new AbortController();
	events.on("pi-context:launch-v1", (data: any) => data.reply(new Promise(() => {})));
	const pending = launchOptions(events, model, cwd, controller.signal);
	controller.abort();
	await assert.rejects(pending, { name: "AbortError" });
});

test("the worker process group is stopped if a descendant holds stderr open", { skip: process.platform === "win32" }, async t => {
	const kill = t.mock.method(process, "kill");
	const child = spawn(process.execPath, ["-e", `
		require("node:child_process").spawn(process.execPath, ["-e", "setTimeout(() => {}, 5000)"], {
			stdio: ["ignore", "ignore", "inherit"],
		}).unref();
	`], { detached: true, stdio: ["ignore", "ignore", "pipe"] });
	await assert.rejects(watchWorker(child, new AbortController().signal).done, /output streams did not close/);
	assert.ok(kill.mock.calls.some(({ arguments: [pid, signal], error }) => pid === -child.pid! && signal === "SIGKILL" && !error));
});

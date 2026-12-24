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
	process.env = { ...before, PI_CODING_AGENT_DIR: "relative-agent", PI_CONTEXT_ROLE: "parent", PI_CONTEXT_PRESET: "parent",
		PI_CONTEXT_FINGERPRINT: "old", PI_CHILD_MODEL: "old", PI_CODING_AGENT_SESSION_DIR: "parent-sessions" };
	t.after(() => { process.env = before; });
	const { args, env } = await launchOptions(createEventBus(), model, cwd, new AbortController().signal);
	assert.deepEqual(args, ["--no-extensions"]);
	assert.equal(env.PI_CODING_AGENT_DIR, resolve("relative-agent"));
	for (const key of ["PI_CONTEXT_PRESET", "PI_CONTEXT_ROLE", "PI_CONTEXT_FINGERPRINT", "PI_CHILD_MODEL", "PI_CODING_AGENT_SESSION_DIR"]) {
		assert.equal(env[key], undefined);
		assert.ok(process.env[key]);
	}
});

const plan = { fingerprint: "new", launchExtensions: "providers", extensions: [],
	tags: ["replace-review-methodology"], ruleIds: ["other", "reviewer/security"] };
const signal = new AbortController().signal;

test("v2 migrates by name, authorizes only matching providers and pins metadata across lookups", async () => {
	const events = createEventBus();
	const requests: unknown[] = [];
	events.on("pi-context:assignment-v1", ({ reply, ...params }: any) => {
		requests.push(params);
		reply(Promise.resolve("Focused"));
	});
	let change = {};
	events.on("pi-context:launch-v2", ({ reply, ...params }: any) => {
		requests.push(params);
		reply(Promise.resolve(params.providerExtensions ? { ...plan, extensions: ["/provider"], ...change } : plan));
	});
	const launch = () => launchOptions(events, model, cwd, signal, ["other=/unused", "fixture=/provider"]);
	const { env, args, replaceMethodology } = await launch();
	const expected = { preset: "Focused", model: "fixture/reviewer", cwd };
	assert.deepEqual(requests, [{ role: "pi-review", edit: false }, { ...expected, providerExtensions: undefined },
		{ ...expected, providerExtensions: ["fixture=/provider"] }]);
	assert.equal(env.PI_CONTEXT_ROLE, undefined);
	assert.equal(env.PI_CONTEXT_PRESET, "Focused");
	assert.equal(env.PI_CONTEXT_FINGERPRINT, "new");
	assert.deepEqual(args, ["--no-extensions", "-e", "/provider"]);
	assert.equal(replaceMethodology, true);
	for (change of [{ fingerprint: "changed" }, { ruleIds: ["reviewer/other"] }, { tags: [] }, { launchExtensions: undefined }]) {
		await assert.rejects(launch(), /preset changed/);
	}
});

test("v2 ignores legacy replacement flags and requires all replacement conditions", async () => {
	for (const change of [{}, { extensions: undefined }, { launchExtensions: undefined }, { tags: [] }, { ruleIds: ["other/reviewer/check"] }]) {
		const events = createEventBus();
		events.on("pi-context:launch-v2", (data: any) => data.reply(Promise.resolve({ ...plan, reviewMethodology: "replace", ...change })));
		const name = Object.keys(change).length ? "Focused" : "Default";
		const result = await launchOptions(events, model, cwd, signal, undefined, name);
		assert.equal(result.replaceMethodology, false);
		assert.equal(result.env.PI_CONTEXT_PRESET, name);
	}
});

test("local choices bypass legacy roles; v2 errors or missing named plans never fall back", async () => {
	const events = createEventBus();
	const calls: string[] = [];
	for (const channel of ["assignment-v1", "launch-v1"]) {
		events.on("pi-context:" + channel, (data: any) => {
			calls.push(channel);
			data.reply(Promise.resolve(channel === "assignment-v1" ? "Focused" : plan));
		});
	}
	const launch = (name?: string) => launchOptions(events, model, cwd, signal, undefined, name);
	assert.deepEqual((await launch("Default")).args, ["--no-extensions"]);
	await assert.rejects(launch("Focused"), /Focused/);
	assert.deepEqual(calls, []);
	assert.equal((await launch()).env.PI_CONTEXT_ROLE, "pi-review");
	assert.deepEqual(calls.splice(0), ["assignment-v1", "launch-v1"]);
	events.on("pi-context:launch-v2", (data: any) => data.reply(data.preset === "Broken"
		? Promise.reject(new Error("resolution failed")) : Promise.resolve(undefined)));
	await assert.rejects(launch("Broken"), /resolution failed/);
	await assert.rejects(launch("Focused"), /Focused/);
	assert.deepEqual((await launch("Default")).args, ["--no-extensions"]);
	await assert.rejects(launch(), /Focused/);
	assert.deepEqual(calls, ["assignment-v1"]);
});

test("ambiguous named plans do not silently launch the last reply", async () => {
	const events = createEventBus();
	for (const result of [plan, undefined]) {
		events.on("pi-context:launch-v2", (data: any) => data.reply(Promise.resolve(result)));
	}
	await assert.rejects(launchOptions(events, model, cwd, signal, undefined, "Default"), /Multiple Pi Context/);
});

test("a failed assignment read blocks migration but not an explicit Default", async () => {
	const events = createEventBus();
	events.on("pi-context:assignment-v1", (data: any) => data.reply(Promise.reject(new Error("Cannot read assignment"))));
	events.on("pi-context:launch-v2", (data: any) => data.reply(Promise.resolve(plan)));
	await assert.rejects(launchOptions(events, model, cwd, signal), /Cannot read assignment/);
	const result = await launchOptions(events, model, cwd, signal, undefined, "Default");
	assert.equal(result.env.PI_CONTEXT_PRESET, "Default");
	assert.equal(result.replaceMethodology, false);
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

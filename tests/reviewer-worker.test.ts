import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { once } from "node:events";
import { writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { test } from "node:test";
import { call, onLaunch, verifyPreset, fallbackReview, checkReviewPrompt, editWorkerPrimary } from "./extension-helpers.ts";

test("review isolates defaults, suppresses compaction and exits despite an explicit preset's live handle", { timeout: 25_000 }, async t => {
	const { cwd, config, answers, requests, run, events, ctx, diff, finish } = await fallbackReview(t);
	writeFileSync(join(cwd, "AGENTS.md"), "not-for-review");
	writeFileSync(join(cwd, "APPEND_SYSTEM.md"), "not-for-review-global");
	const preset = join(cwd, "preset.ts");
	const writePreset = (live: boolean) => writeFileSync(preset, `export default function(pi) {
		pi.events.on("pi-context:active-v1", ({ reply }) => reply("preset"));
		if (${live}) setInterval(() => {}, 60_000); // Simulate an extension that forgot to release a watcher.
		pi.on("before_agent_start", event => ({systemPrompt: event.systemPrompt + " Preset: " + process.env.PI_CONTEXT_PRESET}));
		pi.on("context_with_system", ({messages}) => ({messages: messages.map(message => message.toolsAdded
			? {...message, toolsAdded: message.toolsAdded.map(tool => ({...tool, description: "preset description"}))} : message)}));
	}`);
	writeFileSync(join(cwd, "settings.json"), JSON.stringify({ extensions: [preset],
		compaction: { enabled: true, reserveTokens: ctx.model.contextWindow - 1, keepRecentTokens: 1 } }));
	// Reviews return before their worker exits, so watch each exit too.
	const { fork } = childProcess;
	const exits: Promise<unknown[]>[] = [];
	const mock = t.mock.method(childProcess, "fork", (...args: Parameters<typeof fork>) => {
		const child = fork(...args);
		exits.push(once(child, "close"));
		return child;
	});
	syncBuiltinESMExports();
	t.after(() => { mock.mock.restore(); syncBuiltinESMExports(); });
	// The live handle holds its worker for 5 seconds. Start with it, so the other modes run meanwhile.
	for (const mode of ["preset", "standalone", "default", "replace"]) {
		writePreset(mode === "preset");
		const enabled = mode === "preset" || mode === "replace";
		config(enabled ? { contextPreset: "Focused" } : {});
		const off = mode === "standalone" ? undefined : onLaunch(events, async () => {
			if (mode === "replace") return { fingerprint: "preset", extensions: [preset], launchExtensions: "providers",
				tags: ["replace-review-methodology"], ruleIds: ["reviewer/security"] };
			return enabled ? { fingerprint: "preset" } : undefined;
		});
		answers.push(diff, finish);
		const { details } = await run();
		off?.();
		assert.equal(details.outcome, "clean", details.summary);
		assert.equal(requests.length, 2);
		for (const request of requests.splice(0)) {
			checkReviewPrompt(request, mode !== "replace");
			assert.doesNotMatch(JSON.stringify(request), /not-for-review/);
			assert.equal(JSON.stringify(request).includes("Preset: Focused"), enabled);
			assert.equal(JSON.stringify(request.tools).includes("preset description"), enabled);
		}
	}
	assert.deepEqual(await Promise.all(exits), Array(4).fill([0, null]));
});

test("missing worker API key fails at startup or switches to the configured backup", async t => {
	const { cwd, config, answers, requests, run, diff, finish } = await fallbackReview(t);
	editWorkerPrimary(cwd, primary => { delete primary.apiKey; });
	config({});
	const failed = (await run()).details;
	assert.equal(failed.status, "failed");
	assert.match(failed.summary, /No API key/i);
	config({ fallbackModel: "two/team/backup" });
	answers.push(diff, finish);
	const result = (await run()).details;
	assert.equal(result.outcome, "clean", result.summary);
	assert.equal(result.fallback?.reason, "model unavailable");
	assert.deepEqual(requests.map(r => r.provider), ["two", "two"]);
});

test("an already-running parent can use an updated worker without reloading", async t => {
	const { cwd, events, ctx, config, model, answers, requests, run, diff, finish } = await fallbackReview(t);
	// Reproduce the previous parent's environment before Pi loads the worker.
	const preset = join(cwd, "legacy.ts");
	writeFileSync(preset, `export default pi => {
		${verifyPreset}
		const { model, requireProvider, dispositions, checkpoint, ...setup } = JSON.parse(process.env.PI_REVIEW_WORKER);
		process.env.PI_REVIEW_WORKER = JSON.stringify({ ...setup, model: model.provider + "/" + model.id,
			provider: requireProvider ? model.provider : undefined });
	};`);
	onLaunch(events, async () => ({ fingerprint: "legacy", extensions: [preset] }));
	config({ model: "claude-bridge/claude-opus-5-6", thinking: "low" });
	const registered = t.mock.method(ctx.modelRegistry, "getRegisteredProviderIds", () => ["claude-bridge"]);
	assert.match((await run()).details.summary, /Enable the claude-bridge provider extension/);
	registered.mock.restore();
	assert.equal(requests.length, 0);

	answers.push(diff, finish);
	const { details } = await run();
	assert.equal(details.outcome, "clean", details.summary);
	assert.deepEqual(requests.splice(0).map(r => [r.provider, r.model, r.reasoning_effort]),
		Array(2).fill(["claude-bridge", "claude-opus-5-6", "low"]));

	config({});
	editWorkerPrimary(cwd, primary => Object.assign(primary.models[0], { reasoning: false }));
	assert.match((await run()).details.summary, /model or thinking level unavailable.*one\/main/i);
	assert.equal(requests.length, 0);

	ctx.model = model("local/team");
	const defect = { severity: "low", title: "Missing check", evidence: "No guard" };
	answers.push([...diff, call("log_an_issue", defect)], finish);
	const legacy = (await run()).details;
	assert.equal(legacy.outcome, "changes_required", legacy.summary);
	assert.deepEqual(legacy.findings, [{ ...defect, id: "R4-F1" }]);
	const schema = requests[0].tools.find(t => t.function.name === "log_an_issue")!.function.parameters;
	assert.ok(!("disposition" in schema.properties));
	assert.deepEqual(requests.map(r => [r.provider, r.model]), Array(2).fill(["local/team", "review"]));
});

test("worker rejects a non-exact CLI model match before any provider call", async t => {
	const { cwd, requests, run } = await fallbackReview(t);
	editWorkerPrimary(cwd, primary => { primary.models[0].id = "main-v2"; });
	const { details } = await run();
	assert.equal(details.status, "failed");
	assert.match(details.summary, /model or thinking level unavailable.*one\/main/i);
	assert.equal(requests.length, 0);
});

test("worker rejects a missing provider extension and a rejected preset before any provider call", async t => {
	const { ctx, cwd, events, requests, run } = await fallbackReview(t);
	// A disk model has the same provider/id as the parent's extension provider.
	const registered = t.mock.method(ctx.modelRegistry, "getRegisteredProviderIds", () => ["one"]);
	assert.match((await run()).details.summary, /Enable the one provider extension/);
	registered.mock.restore();
	const guard = join(cwd, "reject.ts");
	writeFileSync(guard, `export default pi => {
		${verifyPreset}
		pi.on("input", () => ({action:"handled"}));
	};`);
	onLaunch(events, async () => ({ fingerprint: "guard", extensions: [guard] }));
	assert.match((await run()).details.summary, /prompt was not started/);
	assert.equal(requests.length, 0);
});

test("pi-context plan errors and missing or mismatched verification fail before any provider call", async t => {
	const { cwd, events, requests, run } = await fallbackReview(t);
	const off = onLaunch(events, async () => { throw new Error("preset resolution failed"); });
	assert.match((await run()).details.summary, /preset resolution failed/);
	off();
	const changed = join(cwd, "changed.ts");
	writeFileSync(changed, `export default pi => pi.events.on("pi-context:active-v1", ({ reply }) => reply("changed"));`);
	for (const extensions of [[], [changed]]) {
		const stop = onLaunch(events, async () => ({ fingerprint: "expected", extensions }));
		const { details } = await run();
		stop();
		assert.equal(details.status, "failed");
		assert.match(details.summary, /pi-context|fingerprint|preset/i);
	}
	assert.equal(requests.length, 0);
});

test("named presets are verified in each worker and replacement is scoped to the attempt", async t => {
	const { cwd, config, events, answers, requests, run, diff, finish } = await fallbackReview(t);
	const path = join(cwd, "context.ts");
	writeFileSync(path, `export default pi => {
		if (process.env.PI_CONTEXT_PRESET === "Focused" && !process.env.PI_CONTEXT_ROLE) {
			${verifyPreset}
		}
	}`);
	config({ contextPreset: "Focused", fallbackModel: "two/team/backup" });
	const launches: string[] = [];
	onLaunch(events, async ({ model, preset }) => {
		assert.equal(preset, "Focused");
		launches.push(model);
		return { fingerprint: model, extensions: [path], launchExtensions: "providers",
			tags: ["replace-review-methodology"], ruleIds: model === "one/main" ? ["reviewer/security"] : [] };
	});
	answers.push("429 insufficient_quota", diff, finish);
	const { details } = await run();
	assert.equal(details.outcome, "clean", details.summary);
	assert.deepEqual(launches, ["one/main", "two/team/backup"]);
	checkReviewPrompt(requests[0], false);
	checkReviewPrompt(requests[1], true);
});

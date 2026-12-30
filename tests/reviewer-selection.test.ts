import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { createEventBus, initTheme, type ExtensionContext, SessionManager } from "@earendil-works/pi-coding-agent";
import { Value } from "typebox/value";
import { getKeybindings, stripTerminalSequences, type Component } from "@earendil-works/pi-tui";
import { reviewCard } from "../src/card.ts";
import { history } from "../src/history.ts";
import { cardResult } from "../src/schema.ts";
import { parseSettings, registerReviews } from "../src/index.ts";
import { theme, cardOptions, call, onLaunch, verifyPreset, fallbackReview, manualReview, checkReviewPrompt, editWorkerPrimary, opus, sonnet, usage } from "./extension-helpers.ts";

test("review isolates defaults, suppresses compaction and exits despite an explicit preset's live handle", { timeout: 25_000 }, async t => {
	const { cwd, config, answers, requests, run, events, ctx, diff, finish } = await fallbackReview(t);
	writeFileSync(join(cwd, "AGENTS.md"), "not-for-review");
	writeFileSync(join(cwd, "APPEND_SYSTEM.md"), "not-for-review-global");
	const preset = join(cwd, "preset.ts");
	writeFileSync(preset, `export default function(pi) {
		pi.events.on("pi-context:active-v1", ({ reply }) => reply("preset"));
		setInterval(() => {}, 60_000); // Simulate an extension that forgot to release a watcher.
		pi.on("before_agent_start", event => ({systemPrompt: event.systemPrompt + " Preset: " + process.env.PI_CONTEXT_PRESET}));
		pi.on("context_with_system", ({messages}) => ({messages: messages.map(message => message.toolsAdded
			? {...message, toolsAdded: message.toolsAdded.map(tool => ({...tool, description: "preset description"}))} : message)}));
	}`);
	writeFileSync(join(cwd, "settings.json"), JSON.stringify({ extensions: [preset],
		compaction: { enabled: true, reserveTokens: ctx.model.contextWindow - 1, keepRecentTokens: 1 } }));
	for (const mode of ["standalone", "default", "preset", "replace"]) {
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

const adaptive = { enabled: true, switchAt: 15, returnAt: 5 };
test("an exact reviewer bypasses pacing for one call without changing saved or session settings", async t => {
	const { ctx, cwd, config, model, chatUsage, answers, requests, requested, run, diff, finish, runReview } = await fallbackReview(t);
	const settings = { model: opus, thinking: "low", adaptive, fallbackModel: "two/team/backup" };
	config(settings);
	ctx.model = model("claude-bridge");
	await chatUsage(.6);
	const reviewer = { model: "claude-bridge/team/saver", thinking: "medium" } as const;
	answers.push(diff, finish, diff, finish);
	const { details } = await runReview(ctx as unknown as ExtensionContext, { reviewer });
	assert.equal(details.outcome, "clean", details.summary);
	assert.equal(details.model, reviewer.model);
	assert.equal(details.thinking, reviewer.thinking);
	assert.equal((await run()).details.model, sonnet);
	assert.deepEqual(requested(), [reviewer.model, reviewer.model, sonnet, sonnet]);
	assert.deepEqual(requests.map(r => r.reasoning_effort), ["medium", "medium", "low", "low"]);
	assert.deepEqual(JSON.parse(readFileSync(join(cwd, "review.json"), "utf8")), settings);
	assert.equal(ctx.model.id, "claude-opus-5-6");
	assert.equal(ctx.thinkingLevel, "high");
});

test("an exact reviewer fails instead of clamping or switching to a backup", async t => {
	const { ctx, answers, requested, runReview } = await fallbackReview(t);
	const force = (model: string) => runReview(ctx as unknown as ExtensionContext, { reviewer: { model, thinking: "high" } });
	await assert.rejects(force("missing/model"), /unavailable: missing\/model/);
	await assert.rejects(force("two/team/backup"), /does not support thinking level high/);
	assert.deepEqual(requested(), []);
	answers.push("429 insufficient_quota");
	const { details } = await force("one/main");
	assert.equal(details.status, "failed");
	assert.equal(details.fallback, undefined);
	assert.deepEqual(requested(), ["one/main"]);
});

test("the scoped picker and session fallback route colliding names to their exact providers", async t => {
	const { command, ctx, cwd, config, model, answers, requests, run, diff, finish, notices } = await fallbackReview(t);
	initTheme("dark");
	const scopedModels = [model("local/team"), model("local")].map(model => ({ model }));
	const dialogs = [["\r"], ["\x1b[B", "\r"], ["\r"], ["\x1b"]];
	const screens: string[] = [];
	await command.handler("settings", { ...ctx, scopedModels, ui: { ...ctx.ui, async custom(factory: any) {
		let result: unknown;
		const tui = { terminal: { rows: 45, columns: 100 }, requestRender() {} };
		const view: Component = factory(tui, theme, getKeybindings(), (value: unknown) => { result = value; });
		for (const key of dialogs.shift()!) {
			screens.push(view.render(100).map(stripTerminalSequences).join("\n"));
			view.handleInput!(key);
		}
		return result;
	} } });
	assert.deepEqual(notices, []);
	assert.match(screens[2], /→\s+team\/review \[local\]/);
	assert.doesNotMatch(screens[2], /\[local\/team\]/);
	const saved = parseSettings(readFileSync(join(cwd, "review.json"), "utf8"));
	assert.equal(saved.model, "local/team/review");
	answers.push(diff, finish);
	const pinned = (await run()).details;
	assert.equal(pinned.outcome, "clean", pinned.summary);
	const destinations = () => requests.splice(0).map(r => [r.provider, r.model]);
	const local = ["local", "team/review"];
	assert.deepEqual(destinations(), [local, local]);

	// A session with the same display name is a distinct primary, not a duplicate backup.
	ctx.model = model("local/team");
	config({ fallbackModel: saved.model });
	answers.push("quota exceeded", diff, finish);
	const retried = (await run()).details;
	assert.equal(retried.outcome, "clean", retried.summary);
	assert.deepEqual(destinations(), [["local/team", "review"], local, local]);
});

test("a slash in the session provider cannot activate Bridge pacing or exhaust a colliding Bridge model", async t => {
	const { ctx, config, model, chatUsage, answers, requests, run, updates, diff, finish } = await fallbackReview(t);
	config({ adaptive, fallbackModel: sonnet });
	ctx.model = model("claude-bridge");
	await chatUsage(.6);
	ctx.model = model("claude-bridge/team");
	const session = ["claude-bridge/team", "saver"];
	answers.push(diff, finish);
	const first = (await run()).details;
	assert.equal(first.outcome, "clean", first.summary);
	assert.equal(first.fallback, undefined);
	assert.deepEqual(requests.splice(0).map(r => [r.provider, r.model]), [session, session]);

	answers.push("quota exceeded", diff, finish);
	const result = (await run()).details;
	assert.equal(result.outcome, "clean", result.summary);
	assert.ok(updates.every(update => !update.details?.pace));
	assert.equal(result.fallback?.reason, "quota exhausted");
	const backup = ["claude-bridge", "claude-sonnet-5-6"];
	assert.deepEqual(requests.splice(0).map(r => [r.provider, r.model]), [session, backup, backup]);

	config({ model: "claude-bridge/team/saver", fallbackModel: sonnet });
	answers.push(diff, finish);
	const pinned = (await run()).details;
	assert.equal(pinned.outcome, "clean", pinned.summary);
	assert.equal(pinned.fallback, undefined);
	const bridge = ["claude-bridge", "team/saver"];
	assert.deepEqual(requests.map(r => [r.provider, r.model]), [bridge, bridge]);
});

test("review responses select the next reviewer, not a mid-review switch or a fallback", async t => {
	const { config, answers, run, updates, diff, finish, ctx, command, notices, cwd, headers, requested, chatUsage } = await fallbackReview(t);
	const pinned = { adaptive, model: opus, thinking: "low", fallbackModel: "two/team/backup" };
	config(pinned);
	const view = () => reviewCard(updates.at(-1)!.details!, theme, cardOptions)
		.render(100).map(stripTerminalSequences).join("\n");
	// Unrelated chat providers can't supply Claude's quota, even with identical headers.
	await chatUsage(.8);
	headers.push(usage(.45));
	answers.push(diff, finish);
	assert.equal((await run()).details.model, sonnet);
	assert.match(view(), /Usage unavailable · Conserving quota/);
	headers.push(usage(.23));
	answers.push(diff, finish);
	const result = await run();
	assert.equal(result.details.model, sonnet);
	assert.equal(result.details.thinking, "low");
	assert.equal(result.details.fallback, undefined);
	assert.ok(!("pace" in result.result));
	assert.match(view(), /5h 45% · 7d 41% · Conserving quota · 5h usage is 25 points ahead/);
	assert.deepEqual(requested(), [sonnet, sonnet, sonnet, sonnet]);
	assert.equal(ctx.model.provider, "one");
	answers.push(diff, finish);
	await manualReview(command, ctx);
	assert.match(notices.at(-1)!, /claude-opus-5-6/);
	assert.deepEqual(requested().slice(-2), [opus, opus]);
	const path = join(cwd, "models.json");
	const catalog = JSON.parse(readFileSync(path, "utf8"));
	catalog.providers["claude-bridge"].models.pop(); // Sonnet 5.5 remains registered, but not 5.6
	writeFileSync(path, JSON.stringify(catalog));
	await ctx.modelRegistry.refresh();
	headers.push(usage(.6));
	answers.push(diff, finish, diff, finish);
	await run();
	assert.equal((await run()).details.model, opus);
	assert.match(view(), /Saving model unavailable/);
});

test("a new Pi session can conserve quota on its first review using another session's worker response", async t => {
	const { cwd, config, answers, run, diff, finish, ctx, headers, requested, model, chatUsage } = await fallbackReview(t);
	config({ adaptive: { ...adaptive, switchAt: 10 }, model: opus });
	ctx.model = model("claude-bridge");
	await chatUsage(.2);
	headers.push(usage(.32)); // 12 points ahead: use the configured threshold, not the default.
	answers.push(diff, finish, diff, finish);
	assert.equal((await run()).details.model, opus);

	const runReview = registerReviews({ events: createEventBus(), on() {},
		registerCommand() {}, appendUsage() {}, appendEntry() {} } as any);
	const sessionManager = SessionManager.create(cwd, join(cwd, "sessions"));
	const result = await runReview({ ...ctx, sessionManager } as unknown as ExtensionContext, {});
	assert.equal(result.details.model, sonnet);
	assert.deepEqual(requested(), [opus, opus, sonnet, sonnet]);
});

test("Bridge chat usage can pace the session reviewer; exhaustion still restarts on the configured backup", async t => {
	const { cwd, config, answers, run, updates, diff, finish, ctx, model, chatUsage, requested, command, notices } = await fallbackReview(t);
	ctx.model = model("claude-bridge");
	const settings = { fallbackModel: "two/team/backup", adaptive };
	config(settings);
	await chatUsage(.6);
	answers.push("Claude quota exceeded — rate limit (five_hour)", diff, finish);
	const result = await run();
	assert.equal(result.details.model, "two/team/backup");
	assert.equal(result.details.fallback?.from, sonnet);
	assert.equal(result.details.fallback?.reason, "quota exhausted");
	assert.deepEqual(requested(), [sonnet, "two/team/backup", "two/team/backup"]);
	assert.equal(updates.at(-1)!.details!.pace, undefined);
	const pace = { usage: "5h 60% · 7d 41%", saving: true, reason: "Conserving quota · 5h usage is 40 points ahead" };
	assert.deepEqual(result.details.pace, pace);
	assert.ok(Value.Check(cardResult, result.details));
	const [saved] = history(join(cwd, ".git/pi-review"));
	assert.deepEqual(saved.pace, pace);
	// The report can be posted publicly, so it leaves out plan usage.
	assert.doesNotMatch(readFileSync(result.result.report, "utf8"), /points ahead/);
	const decision = /5h 60% · 7d 41% · Conserving quota · 5h usage is 40 points ahead/;
	assert.match(reviewCard(result.details, theme, { ...cardOptions, expanded: true }).render(120).map(stripTerminalSequences).join("\n"), decision);
	for (const mode of ["tui", "rpc"]) {
		await command.handler("history", { ...ctx, mode });
		assert.match(notices.at(-1)!, decision);
	}
	config({ ...settings, adaptive: { ...adaptive, enabled: false } });
	answers.push(diff, finish);
	assert.equal((await run()).details.model, opus);
	assert.equal(updates.at(-1)!.details!.pace, undefined);
});

test("a custom Bridge pair switches on usage and reverses the promoted backup on retry exhaustion", async t => {
	const { config, answers, run, requests, requested, diff, finish, ctx, model, chatUsage, events } = await fallbackReview(t);
	const launches: string[] = [];
	onLaunch(events, async ({ model }) => { launches.push(model); return undefined; });
	ctx.model = model("claude-bridge");
	const primary = "claude-bridge/custom";
	const savingModel = "claude-bridge/team/saver";
	config({ model: primary, adaptive: { ...adaptive, savingModel }, fallbackModel: savingModel, thinking: "low", fallbackThinking: "medium" });
	await chatUsage(.6);
	answers.push("503 Service unavailable", "502 Bad Gateway", diff, finish);
	const result = (await run()).details;
	assert.equal(result.outcome, "clean");
	assert.equal(result.model, primary);
	assert.equal(result.fallback?.from, savingModel);
	assert.equal(result.fallback?.reason, "provider retries exhausted");
	assert.deepEqual(launches, [savingModel, primary]);
	assert.deepEqual(requested(), [savingModel, savingModel, primary, primary]);
	assert.deepEqual(requests.map(r => r.reasoning_effort), ["low", "low", "medium", "medium"]);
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

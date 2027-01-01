import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { createEventBus, type ExtensionContext, SessionManager } from "@earendil-works/pi-coding-agent";
import { Value } from "typebox/value";
import { stripTerminalSequences } from "@earendil-works/pi-tui";
import { reviewCard } from "../src/card.ts";
import { history } from "../src/history.ts";
import { cardResult } from "../src/schema.ts";
import { registerReviews } from "../src/index.ts";
import { theme, cardOptions, onLaunch, fallbackReview, manualReview, opus, sonnet, usage } from "./extension-helpers.ts";

const adaptive = { enabled: true, switchAt: 15, returnAt: 5 };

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
	const { config, answers, run, updates, diff, finish, ctx, command, cwd, headers, requested, chatUsage } = await fallbackReview(t);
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
	assert.match(await manualReview(command, ctx), /claude-opus-5-6/);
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

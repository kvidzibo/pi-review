import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { initTheme, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { getKeybindings, stripTerminalSequences, type Component } from "@earendil-works/pi-tui";
import { parseSettings } from "../src/index.ts";
import { theme, fallbackReview, opus, sonnet } from "./extension-helpers.ts";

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

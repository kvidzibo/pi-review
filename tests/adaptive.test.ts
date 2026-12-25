import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { AdaptiveReviewer, canAdapt, defaultSavingModel } from "../src/adaptive.ts";
import { parsePin } from "../src/models.ts";
import { adaptiveDefaults } from "../src/schema.ts";

const opus = parsePin("claude-bridge/claude-opus-5-6");
const config = { ...adaptiveDefaults, enabled: true };
const now = 1_800_000_000;
const header = "anthropic-ratelimit-unified-";
function readings(five: number, week: number) {
	return { headers: {
		[header + "5h-utilization"]: String(five), [header + "5h-reset"]: String(now + 4 * 3600),
		[header + "7d-utilization"]: String(week), [header + "7d-reset"]: String(now + 7 * 86400 * 0.6),
	} };
}

test("either window can switch; both must recover, including the exact thresholds", () => {
	const tracker = new AdaptiveReviewer();
	function check(five: number, week: number) {
		tracker.observe(readings(five, week), now);
		return tracker.decide(config, opus, now)!;
	}
	assert.equal(check(.3499, .5499).saving, false);
	assert.deepEqual(check(.35, .41), { usage: "5h 35% · 7d 41%", saving: true, reason: "Conserving quota · 5h usage is 15 points ahead" });
	assert.equal(check(.25, .4501).saving, true);
	assert.equal(check(.25, .45).saving, false);
	assert.match(check(.23, .55).reason, /7d usage is 15 points ahead/);
	assert.equal(check(.2501, .45).saving, true);
	assert.equal(check(0, 0).saving, false);
});

test("adaptive pairs require distinct Claude Bridge models", () => {
	const primary = parsePin("claude-bridge/custom");
	const saver = "claude-bridge/team/saver";
	assert.equal(defaultSavingModel, "claude-bridge/claude-sonnet-5-6");
	assert.ok(canAdapt(primary));
	assert.ok(canAdapt(primary, saver));
	for (const name of ["other/model", "claude-bridge/", "claude-bridge/bad id", "saver"]) {
		assert.equal(canAdapt(primary, name), false);
		assert.equal(canAdapt(parsePin(name), saver), false);
	}
	const tracker = new AdaptiveReviewer();
	tracker.observe(readings(.6, .4), now);
	assert.equal(tracker.decide({ ...config, savingModel: saver }, parsePin(saver), now), undefined);
	assert.equal(tracker.decide({ ...config, savingModel: saver }, primary, now)?.saving, true);
});

test("recompute elapsed time and honor custom thresholds and reviewer eligibility", () => {
	const tracker = new AdaptiveReviewer();
	tracker.observe(readings(.3, .41), now);
	const custom = { enabled: true, switchAt: 10, returnAt: 2 };
	assert.equal(tracker.decide(config, opus, now)?.saving, false);
	assert.equal(tracker.decide(custom, opus, now)?.saving, true);
	assert.equal(tracker.decide(custom, opus, now + 1439)?.saving, true);
	assert.equal(tracker.decide(custom, opus, now + 1440)?.saving, false);
	for (const name of [defaultSavingModel, "anthropic/claude-opus-5-6", "other/model"]) {
		assert.equal(tracker.decide(custom, parsePin(name), now), undefined);
	}
	assert.equal(tracker.decide(undefined, opus, now), undefined);
	assert.equal(tracker.decide(adaptiveDefaults, opus, now), undefined);
});

test("sessions refresh each shared window independently without extending its lifetime", t => {
	const dir = mkdtempSync(join(tmpdir(), "pi-review-usage-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const first = new AdaptiveReviewer(dir);
	const second = new AdaptiveReviewer(dir);
	first.observe(readings(.6, .41), now);
	assert.equal(second.decide(config, opus, now)?.saving, true);
	second.observe({ headers: { [header + "5h-utilization"]: ".2", [header + "5h-reset"]: String(now + 14400) } }, now + 100);
	assert.equal(first.decide(config, opus, now + 100)?.usage, "5h 20% · 7d 41%");
	assert.equal(new AdaptiveReviewer(dir).decide(config, opus, now + 1800)?.usage, "5h 20%");
	assert.equal(first.decide(config, opus, now + 1900)?.usage, "");
});

test("sharing is opt-in, stores only pacing inputs and tolerates a broken cache", t => {
	const dir = mkdtempSync(join(tmpdir(), "pi-review-usage-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	let enabled = false;
	const tracker = new AdaptiveReviewer(dir, () => enabled);
	const event = { headers: { [header + "5h-utilization"]: ".8", [header + "5h-reset"]: String(now + 14400), other: "private" } };
	tracker.observe(event, now);
	assert.deepEqual(readdirSync(dir), []);
	enabled = true;
	tracker.observe(event, now);
	const path = join(dir, "review-usage-5h.json");
	assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), { used: .8, reset: now + 14400, seen: now });
	for (const invalid of ["{", "null", JSON.stringify({ used: 2, reset: now + 14400, seen: now }),
		JSON.stringify({ used: .8, reset: now + 14400, seen: now + 1 })]) {
		writeFileSync(path, invalid);
		assert.equal(new AdaptiveReviewer(dir).decide(config, opus, now)?.usage, "");
		assert.equal(tracker.decide(config, opus, now)?.saving, true);
	}
	const unavailable = new AdaptiveReviewer(path);
	unavailable.observe(event, now);
	assert.equal(unavailable.decide(config, opus, now)?.saving, true);
});

function bridge(t: TestContext) {
	const dir = mkdtempSync(join(tmpdir(), "pi-review-bridge-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const modules = join(dir, "npm", "node_modules");
	const sdk = join(modules, "@anthropic-ai", "claude-agent-sdk");
	mkdirSync(sdk, { recursive: true });
	mkdirSync(join(modules, "pi-claude-bridge"));
	writeFileSync(join(modules, "pi-claude-bridge", "package.json"), "{}");
	writeFileSync(join(sdk, "index.js"), "module.exports = {}");
	const mock = { calls: 0, closed: 0, usage: async (): Promise<unknown> => null, executable: "" };
	createRequire(import.meta.url)(sdk).query = ({ options }: { options: { pathToClaudeCodeExecutable: string } }) => ({
		usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET({ skipBehaviors }: { skipBehaviors: boolean }) {
			assert.equal(skipBehaviors, true);
			mock.executable = options.pathToClaudeCodeExecutable;
			mock.calls++;
			return mock.usage();
		},
		close() { mock.closed++; },
	});
	return { dir, mock, tracker: new AdaptiveReviewer(dir), signal: new AbortController().signal };
}

test("only missing usage triggers a plan check; refreshed percentages drive pacing and are shared", async t => {
	const { dir, mock, tracker, signal } = bridge(t);
	const time = Math.floor(Date.now() / 1000);
	const window = (utilization: number, seconds: number) => ({ utilization, resets_at: new Date((time + seconds) * 1000).toISOString() });
	tracker.observe({ headers: { [header + "5h-utilization"]: ".9", [header + "5h-reset"]: String(time + 14400) } }, time - 1800);
	mock.usage = async () => ({ rate_limits_available: true, rate_limits: {
		five_hour: window(20, 14400), seven_day: window(41, 362880),
	} });
	await tracker.select(adaptiveDefaults, opus, signal);
	await tracker.select(config, parsePin(defaultSavingModel), signal);
	assert.equal(mock.calls, 0);
	const refreshed = await tracker.select(config, opus, signal);
	assert.deepEqual(refreshed, { usage: "5h 20% · 7d 41%", saving: false, reason: "On pace" });
	assert.deepEqual(await new AdaptiveReviewer(dir).select(config, opus, signal), refreshed);
	assert.equal(mock.calls, 1);
	assert.equal(mock.closed, 1);
});

test("a linked agent directory uses Bridge's SDK and absolute Claude executable", async t => {
	const { dir, mock, signal } = bridge(t);
	const linked = dir + "-link";
	symlinkSync(dir, linked, "junction");
	t.after(() => rmSync(linked, { recursive: true, force: true }));
	const pathToClaudeCodeExecutable = join(dir, "claude");
	writeFileSync(join(dir, "claude-bridge.json"), JSON.stringify({ provider: { pathToClaudeCodeExecutable } }));
	await new AdaptiveReviewer(linked).select(config, opus, signal);
	assert.equal(mock.executable, pathToClaudeCodeExecutable);
});

test("a concurrent chat response wins for its window without hiding refreshed weekly pressure", async t => {
	const { dir, mock, tracker, signal } = bridge(t);
	const time = Math.floor(Date.now() / 1000);
	mock.usage = async () => {
		new AdaptiveReviewer(dir).observe({ headers: {
			[header + "5h-utilization"]: ".2", [header + "5h-reset"]: String(time + 14400),
		} });
		return { rate_limits_available: true, rate_limits: {
			five_hour: { utilization: 10, resets_at: new Date((time + 14400) * 1000).toISOString() },
			seven_day: { utilization: 70, resets_at: new Date((time + 362880) * 1000).toISOString() },
		} };
	};
	const result = await tracker.select(config, opus, signal);
	assert.equal(result?.usage, "5h 20% · 7d 70%");
	assert.equal(result?.saving, true);
});

test("unavailable, invalid or failed refresh conserves quota; cancellation still stops selection", async t => {
	const { tracker, mock, signal } = bridge(t);
	for (const usage of [
		async () => ({ rate_limits_available: true, rate_limits: null }),
		async () => ({ rate_limits_available: true, rate_limits: { five_hour: { utilization: null, resets_at: "invalid" } } }),
		async () => { throw new Error("unavailable"); },
	]) {
		mock.usage = usage;
		assert.equal((await tracker.select(config, opus, signal))?.saving, true);
	}
	const time = Math.floor(Date.now() / 1000);
	mock.usage = async () => ({ rate_limits_available: true, rate_limits: {
		five_hour: { utilization: 30, resets_at: new Date((time + 14400) * 1000).toISOString() },
	} });
	// Ten points ahead in one window: below switchAt but above returnAt.
	assert.equal((await tracker.select(config, opus, signal))?.saving, false);
	tracker.observe({ headers: { [header + "5h-utilization"]: ".3", [header + "5h-reset"]: String(time + 14400) } }, time - 1800);
	mock.usage = () => new Promise(() => {});
	const controller = new AbortController();
	const pending = tracker.select(config, opus, controller.signal);
	controller.abort();
	await assert.rejects(pending, { name: "AbortError" });
	assert.equal(mock.calls, 5);
	assert.equal(mock.closed, 5);
});

test("reject invalid or mismatched pairs and expire windows independently", () => {
	const tracker = new AdaptiveReviewer();
	const decide = (time = now) => tracker.decide(config, opus, time)!;
	for (const [used, reset] of [["", now + 1], [" ", now + 1], ["bad", now + 1], [1.2, now + 1], [-1, now + 1],
		[1, now], [1, now + 18001], [1, now * 1000], [1, "invalid"]]) {
		tracker.observe({ headers: { [header + "5h-utilization"]: String(used), [header + "5h-reset"]: String(reset) } }, now);
	}
	tracker.observe({ headers: { [header + "5h-utilization"]: "1" } }, now);
	tracker.observe({ headers: { [header + "5h-reset"]: String(now + 12000) } }, now);
	assert.match(decide().reason, /Usage unavailable/);
	tracker.observe({ headers: { [header + "5h-utilization"]: ".9", [header + "5h-reset"]: String(now + 9000) } }, now);
	assert.equal(decide().saving, true);
	tracker.observe({ headers: { [header + "7d-utilization"]: "0", [header + "7d-reset"]: String(now + 3600) } }, now + 100);
	assert.equal(decide(now + 1800).usage, "7d 0%");
	assert.match(decide(now + 1800).reason, /Waiting for both/);
	assert.equal(decide(now + 1900).saving, true);
	tracker.observe({ headers: { [header + "5h-utilization"]: ".9", [header + "5h-reset"]: String(now + 2001) } }, now + 2000);
	assert.equal(decide(now + 2000).usage, "5h 90%");
	assert.match(decide(now + 2001).reason, /Usage unavailable/);
});

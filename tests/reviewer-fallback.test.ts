import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences } from "@earendil-works/pi-tui";
import { reviewCard } from "../src/card.ts";
import { history } from "../src/history.ts";
import { result as resultSchema } from "../src/schema.ts";
import { Value } from "typebox/value";
import { theme, cardOptions, call, onLaunch, verifyPreset, fallbackReview, manualReview, checkReviewPrompt } from "./extension-helpers.ts";

test("quota fallback starts fresh against the same commits, records both sessions and skips exhausted primaries", async t => {
	const { cwd, git, config, events, answers, requests, accounted, run, updates, diff, finish, ctx, command, notices } = await fallbackReview(t);
	config({ contextPreset: "Focused", fallbackModel: "two/team/backup" });
	const launches: string[] = [];
	const preset = join(cwd, "primary-preset.ts");
	writeFileSync(preset, `export default function(pi) { ${verifyPreset} }`);
	onLaunch(events, async ({ model }) => {
		launches.push(model);
		return { fingerprint: model, extensions: [preset], launchExtensions: "providers",
			tags: ["replace-review-methodology"], ruleIds: model === "one/main" ? ["reviewer/security"] : [] };
	});
	const head = git("rev-parse", "HEAD").toString().trim();
	answers.push([...diff, call("log_an_issue", { disposition: "blocking", title: "Interrupted", severity: "high", evidence: "Observed" })],
		() => {
			git("commit", "-q", "--allow-empty", "-m", "moved");
			return "429 insufficient_quota";
		}, finish, diff, finish);
	const result = await run();
	const r = result.result;
	assert.equal(r.outcome, "clean", r.summary);
	assert.deepEqual(launches, ["one/main", "two/team/backup"]);
	assert.equal(r.head, head);
	assert.equal(r.round, 1);
	assert.equal(r.model, "two/team/backup");
	assert.deepEqual(r.findings, []);
	assert.equal(r.fallback?.from, "one/main");
	assert.equal(r.fallback?.reason, "quota exhausted");
	assert.equal(result.details.thinking, "off");
	assert.equal(Value.Check(resultSchema, r), true);
	assert.deepEqual(accounted, ["one", "one", "two", "two", "two"]);
	assert.deepEqual(requests.map(a => a.reasoning_effort), ["high", "high", undefined, undefined, undefined]);
	checkReviewPrompt(requests[0], false);
	checkReviewPrompt(requests[2], true);
	assert.deepEqual(requests[2].messages.filter(m => m.role === "user"), requests[0].messages.filter(m => m.role === "user"));
	assert.match(JSON.stringify(requests[3].messages.at(-1)), /Missing complete git diff/);
	const runs = history(join(cwd, ".git/pi-review"));
	assert.equal(runs.length, 1);
	assert.equal(runs[0].interruptedFindings?.[0].title, "Interrupted");
	assert.equal(runs[0].cost, 0.05);
	assert.equal(result.details.cost, 0.05);
	assert.ok(updates.some(({ details }) => details?.cost === 0.02));
	assert.equal(runs[0].model, r.model);
	assert.match(readFileSync(r.report, "utf8"), /two\/team\/backup · off.*Fallback from one\/main: quota exhausted/s);
	const open = (id: string) => SessionManager.open(SessionManager.findById(cwd, id, ctx.sessionManager.getSessionDir())!);
	assert.ok(r.fallback?.sessionId && r.sessionId);
	assert.notEqual(r.fallback.sessionId, r.sessionId);
	assert.match(JSON.stringify(open(r.fallback.sessionId).getEntries()), /insufficient_quota/);
	assert.doesNotMatch(JSON.stringify(open(r.sessionId).getEntries()), /insufficient_quota|Interrupted/);
	for (const details of [updates.at(-1)!.details!, result.details]) {
		const view = reviewCard(details, theme, cardOptions)
			.render(85).map(stripTerminalSequences).join("\n");
		assert.match(view, /Round 1.*two\/team\/backup · thinking: off.*Fallback from one\/main: quota exhausted/s);
		assert.match(view, /Diff: 1 file \+1 −0/);
	}
	answers.push(diff, finish);
	await manualReview(command, ctx);
	assert.match(notices.at(-1)!, /Round 2.*\$0\.02.*Fallback from one\/main/s);
	assert.deepEqual(accounted.slice(5), ["two", "two"]);
});

test("fallback thinking is resolved independently for provider options and review metadata", async t => {
	for (const [name, settings, primary, backup] of [
		["explicit level clamps on the fallback", { thinking: "low", fallbackThinking: "max" }, "low", "xhigh"],
		["omitted level inherits before primary clamping", { thinking: "xhigh" }, "high", "xhigh"],
		["session level overrides the pinned primary level", { thinking: "low", fallbackThinking: "session" }, "low", "high"],
	] as const) {
		await t.test(name, async t => {
			const { config, answers, run, requests, updates, diff, finish } = await fallbackReview(t, true);
			config({ fallbackModel: "two/team/backup", ...settings });
			answers.push("429 insufficient_quota", diff, finish);
			const { details } = await run();
			assert.equal(details.outcome, "clean", details.summary);
			assert.deepEqual(requests.map(r => [r.provider, r.reasoning_effort]), [["one", primary], ["two", backup], ["two", backup]]);
			assert.equal(updates.at(-1)!.details!.thinking, backup);
			assert.equal(details.thinking, backup);
		});
	}
});

test("transient errors retry only the failed turn, then switch once without poisoning later reviews", async t => {
	const { answers, requests, run, diff, finish, accounted } = await fallbackReview(t);
	answers.push(diff, "429 quota exceeded for requests per minute", finish);
	assert.equal((await run()).details.outcome, "clean");
	assert.deepEqual(requests[1], requests[2]);
	answers.push("503 Service unavailable", "502 Bad Gateway", "Fallback failed");
	const failed = (await run()).details;
	assert.match(failed.summary, /one\/main: 502: .*Bad Gateway.*two\/team\/backup: 400: .*Fallback failed/);
	assert.equal(failed.status, "failed");
	answers.push(diff, finish);
	assert.equal((await run()).details.model, "one/main");
	assert.deepEqual(accounted, ["one", "one", "one", "one", "one", "two", "one", "one"]);
});

test("native retries apply without a fallback and within the backup attempt", async t => {
	const { answers, config, run, diff, finish, accounted } = await fallbackReview(t);
	config({});
	answers.push(diff, "503 Service unavailable", finish);
	assert.equal((await run()).details.outcome, "clean");
	config({ fallbackModel: "two/team/backup" });
	answers.push("429 insufficient_quota", diff, "503 Service unavailable", finish);
	assert.equal((await run()).details.outcome, "clean");
	assert.deepEqual(accounted, ["one", "one", "one", "one", "two", "two", "two"]);
});

test("a smaller affordable request switches this review only, unlike exhausted credits", async t => {
	const { answers, run, requests, diff, finish } = await fallbackReview(t);
	answers.push("402 This request requires more credits, or fewer max_tokens. You requested up to 8192 tokens, but can only afford 1024", diff, finish);
	const result = (await run()).details;
	assert.equal(result.outcome, "clean", result.summary);
	assert.equal(result.fallback?.reason, "request exceeds available credits");
	answers.push(diff, finish);
	assert.equal((await run()).details.model, "one/main");
	answers.push("402 Payment required: out of credits, can only afford 0 tokens", diff, finish, diff, finish);
	assert.equal((await run()).details.fallback?.reason, "quota exhausted");
	assert.equal((await run()).details.model, "two/team/backup");
	assert.deepEqual(requests.map(r => r.provider), ["one", "two", "two", "one", "one", "one", "two", "two", "two", "two"]);
});

test("per-minute usage limits and quotas both retry the failed turn on the primary", async t => {
	const { answers, run, requests, diff, finish } = await fallbackReview(t);
	for (const limit of ["usage limit", "quota"]) {
		answers.push(diff, `429 ${limit} exceeded per minute`, finish);
		const result = (await run()).details;
		assert.equal(result.outcome, "clean", result.summary);
		assert.equal(result.fallback, undefined);
		assert.deepEqual(requests.map(r => r.provider), ["one", "one", "one"]);
		assert.deepEqual(requests[1], requests[2]);
		requests.length = 0;
	}
});

test("abbreviated throttles retry the failed turn and leave the primary eligible after exhaustion", async t => {
	const { answers, run, requests, diff, finish } = await fallbackReview(t);
	for (const [first, second] of [["/min", " per min"], ["/sec", " per sec"]]) {
		answers.push(diff, "429 quota exceeded: 60 requests" + first, "429 usage limit exceeded: 60 requests" + second, diff, finish);
		const result = (await run()).details;
		assert.equal(result.outcome, "clean", result.summary);
		assert.equal(result.fallback?.reason, "provider retries exhausted");
		assert.deepEqual(requests[1], requests[2]);
		assert.deepEqual(requests.splice(0).map(r => r.provider), ["one", "one", "one", "two", "two"]);
	}

	answers.push("429 daily quota exceeded: 1000 requests/day", diff, finish, diff, finish);
	assert.equal((await run()).details.fallback?.reason, "quota exhausted");
	assert.equal((await run()).details.model, "two/team/backup");
	assert.deepEqual(requests.map(r => r.provider), ["one", "two", "two", "two", "two"]);
});

test("short-window quota wording takes priority over billing text and does not mark a model exhausted", async t => {
	const { answers, run, requests, diff, finish } = await fallbackReview(t);
	const first = "429 You exceeded your current quota, check billing details. Quota exceeded for GenerateRequestsPerMinute";
	const second = "429 usage limit exceeded per minute";
	answers.push(first, second, diff, finish);
	const r = (await run()).details;
	assert.equal(r.fallback?.reason, "provider retries exhausted");
	answers.push(diff, finish);
	assert.equal((await run()).details.model, "one/main");
	assert.deepEqual(requests.map(r => r.provider), ["one", "one", "two", "two", "one", "one"]);
});

test("Anthropic not_found_error must identify the missing model, not just a missing endpoint", async t => {
	const { answers, run, requests, diff, finish } = await fallbackReview(t);
	const missing = (message: string) => "404 " + JSON.stringify({ type: "error", error: { type: "not_found_error", message } });
	answers.push(missing("Unknown endpoint"));
	assert.equal((await run()).details.status, "failed");
	answers.push(missing("model: retired-model"), diff, finish);
	const r = (await run()).details;
	assert.equal(r.fallback?.reason, "model unavailable");
	assert.deepEqual(requests.map(r => r.provider), ["one", "one", "two", "two"]);
});

test("disabled retries switch without a wait and credit errors switch once", async t => {
	const { answers, requests, run, diff, finish, setRetryEnabled } = await fallbackReview(t);
	setRetryEnabled(false);
	answers.push("429 Too Many Requests", diff, finish);
	assert.equal((await run()).details.model, "two/team/backup");
	answers.push("400 invalid_request_error: Your credit balance is too low", diff, finish);
	const r = (await run()).details;
	assert.equal(r.outcome, "clean", r.summary);
	assert.equal(r.fallback?.reason, "quota exhausted");
	assert.deepEqual(requests.map(r => r.provider), ["one", "two", "two", "one", "two", "two"]);
});

test("unavailable pins switch once; no switch on cancellation, protocol errors, overflow or when disabled", async t => {
	const { answers, run, config, requests, diff, finish } = await fallbackReview(t);
	for (const error of ["400 invalid request", "Provider returned error: maximum context length is 4096", []]) {
		answers.push(...typeof error === "string" ? [error] : Array(6).fill(error));
		assert.equal((await run()).details.status, "failed");
	}
	const abort = new AbortController();
	answers.push(() => { abort.abort(); return "insufficient_quota"; });
	assert.equal((await run(abort.signal)).details.status, "cancelled");
	for (const settings of [{}, { fallbackModel: "one/main" }]) {
		config(settings);
		answers.push("insufficient_quota");
		assert.equal((await run()).details.status, "failed");
	}
	assert.deepEqual(requests.map(r => r.provider), Array(11).fill("one"));
	config({ model: "missing/model", fallbackModel: "two/team/backup" });
	answers.push(diff, finish);
	assert.equal((await run()).details.fallback?.from, "missing/model");
	config({ fallbackModel: "missing/backup" });
	answers.push("model_not_found");
	assert.match((await run()).details.summary, /model_not_found.*missing\/backup.*No fallback model/);
	assert.deepEqual(requests.slice(11).map(r => r.provider), ["two", "two", "one"]);
});

test("fallback reads the same pinned commit but must inspect its diff again", async t => {
	const { cwd, git, answers, requests, run, diff, finish } = await fallbackReview(t);
	const inspect = () => call("read_file", { path: "code" });
	answers.push([inspect(), ...diff], () => {
		writeFileSync(join(cwd, "code"), "later commit");
		git("commit", "-qam", "advance branch");
		return "You have hit your ChatGPT usage limit";
	}, [inspect()], finish, diff, finish);
	const { result } = await run();
	assert.equal(result.outcome, "clean", result.summary);
	assert.equal(result.model, "two/team/backup");
	assert.deepEqual(requests[2].messages.map(m => m.role), ["system", "user"]);
	for (const index of [1, 3, 5]) {
		const replies = JSON.stringify(requests[index].messages.filter(m => m.role === "tool"));
		assert.match(replies, /feature text/);
		assert.doesNotMatch(replies, /later commit/);
	}
	assert.match(JSON.stringify(requests[4].messages.at(-1)), /Missing complete git diff/);
});

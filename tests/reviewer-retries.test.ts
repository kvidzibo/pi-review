import assert from "node:assert/strict";
import { test } from "node:test";
import { fallbackReview } from "./extension-helpers.ts";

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

import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { type ExtensionContext, SessionManager } from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences } from "@earendil-works/pi-tui";
import { reviewCard } from "../src/card.ts";
import { runCode } from "../src/codemode.ts";
import { history } from "../src/history.ts";
import { result as resultSchema, type Result } from "../src/schema.ts";
import { reviewNotice } from "../src/summary.ts";
import { Value } from "typebox/value";
import { registerReviews } from "../src/index.ts";
import { reviewTools } from "../src/worker.ts";
import { taskSummary, theme, call, mockProvider, featureRepo, fallbackReview, finishReview, reviewDiff } from "./extension-helpers.ts";

function savedReplies(cwd: string, parent: SessionManager, id?: string) {
	assert.ok(id);
	const path = SessionManager.findById(cwd, id, parent.getSessionDir());
	assert.ok(path);
	return SessionManager.open(path).buildSessionContext().messages.filter(m => m.role === "toolResult");
}

// Agent reviews don't start beside uncommitted changes, so make them once the reviewer runs.
const whileDirty = (cwd: string, turn: ReturnType<typeof call>[]) => () => {
	writeFileSync(join(cwd, "code"), "uncommitted");
	return turn;
};

test("pinned file chunks cannot replace outstanding diff pages", async t => {
	const { cwd, git, answers, requests, ctx, run, diff, finish } = await fallbackReview(t);
	writeFileSync(join(cwd, "code"), "x".repeat(45000) + "\nlast page\n");
	git("commit", "-qam", "long patch");
	const finding = { disposition: "blocking", severity: "high", title: "Broken", evidence: "Missing type", file: "code", line: 1 };
	answers.push(whileDirty(cwd, [call("read_file", { path: "code" }), call("read_file", { path: "code", start: 2 }), ...diff]),
		finish, [call("git", { operation: "diff", page: 2 }), call("log_an_issue", finding)], finish);
	const { result } = await run();
	assert.equal(result.outcome, "changes_required", result.summary);
	assert.deepEqual(result.findings, [{ ...finding, id: "R1-F1" }]);
	const context = requests.at(-1)!;
	assert.deepEqual(context.tools.map(tool => tool.function.name).sort(), ["codemode", "find", "finish_review", "git", "grep", "log_an_issue", "ls", "read_file"]);
	assert.doesNotMatch(JSON.stringify(context.messages), /uncommitted|Bash starts in the live worktree/);
	const replies = context.messages.filter(m => m.role === "tool");
	assert.equal(replies.length, 6);
	assert.deepEqual(savedReplies(cwd, ctx.sessionManager, result.sessionId).map(m => m.isError), [false, false, false, true, false, false, false]);
	assert.match(JSON.stringify(replies[0]), /Truncated/);
	assert.ok(JSON.stringify(replies[0]).length < 17000);
	assert.match(JSON.stringify(replies[1]), /2: last page/);
	assert.doesNotMatch(JSON.stringify(replies[2]), /last page/);
	assert.match(JSON.stringify(replies[3]), /Missing complete git diff/);
	assert.match(JSON.stringify(replies[4]), /last page/);
});

test("Codemode searches for patterns as the script wrote them", async () => {
	const { inspections } = reviewTools(false);
	const searched = async (code: string) => {
		const patterns: unknown[] = [];
		const { isError, output } = await runCode(code, inspections, async (_name, args) => { patterns.push(args.pattern); return ""; }, AbortSignal.timeout(10_000));
		assert.equal(isError, false, output);
		return patterns;
	};
	const grep = (pattern: string, rest = "") => searched(`await tools.grep({pattern:${pattern}${rest}})`);
	for (const [source, pattern] of [
		[String.raw`'\.refresh\(true\)'`, String.raw`\.refresh\(true\)`],
		[String.raw`"\bon\(\"x\""`, String.raw`\bon\("x"`],
		[String.raw`'empty\x27|it\.'`, String.raw`empty'|it\.`],
		// Already escaped for JavaScript.
		[String.raw`'open\\(|a\\.b'`, String.raw`open\(|a\.b`],
		[String.raw`'url\\\(\\\s'`, String.raw`url\(\s`],
		["String.raw`open\\(`", String.raw`open\(`],
		// Scripts that add the escape themselves.
		[String.raw`'run\('.replace('(', '\\(')`, String.raw`run\(`],
		[String.raw`'run\('.replace('(', '[(]')`, "run[(]"],
		["`${'a'}\\\\.b`", String.raw`a\.b`],
	]) assert.deepEqual(await grep(source), [pattern], source);
	assert.deepEqual(await grep(String.raw`'open\('`, ",literal:true"), ["open("]);
	// The same value written both ways is ambiguous, so it stays as JavaScript reads it.
	for (const plain of ["'a.b'", "String.raw`a.b`"]) {
		assert.deepEqual(await searched(`for (const pattern of [${plain}, 'a\\.b']) await tools.grep({pattern});`), ["a.b", "a.b"]);
	}
	assert.deepEqual(await searched("text(`Callers don't: ${await tools.grep({pattern:'a\\.b'})} isn't ${await tools.grep({pattern:'c\\.d'})}`);"), [String.raw`a\.b`, String.raw`c\.d`]);
	// Quotes in comments and regex literals don't hide later strings. Other strings keep their JavaScript meaning.
	assert.deepEqual(await searched(String.raw`// don't
		const clean = s => { return /'/.test(s) ? s.replace(/'/g, '') : s; };
		const names = 'a.b'.split('\.').map(clean);
		for (const pattern of [...names, 'c\.d']) await tools.grep({pattern});`), ["a", "b", String.raw`c\.d`]);
});

test("Codemode batches pinned reads without Bash, diff access or report submission", async t => {
	const trace = process.env.GIT_TRACE;
	process.env.GIT_TRACE = "1"; // Workers inherit it. Traces precede Git's own errors.
	t.after(() => { if (trace === undefined) delete process.env.GIT_TRACE; else process.env.GIT_TRACE = trace; });
	const { cwd, answers, requests, ctx, run, diff, finish } = await fallbackReview(t);
	const script = (code: string) => call("codemode", { code });
	answers.push(whileDirty(cwd, [script(`const [file, matches] = await Promise.all([tools.read_file({path:"code"}), tools.grep({pattern:"feature"})]);
			text(file); return matches;`),
		script('return "bash" in tools'),
		script('return tools.read_file({path:"code",start:0})'),
		script('return ALL_TOOLS.map(t => t.name)'),
		script('return "x".repeat(20000)'),
		script('for (let i = 0; i < 17; i++) await tools.ls({});'),
		script('text("x".repeat(20000)); throw new Error("final diagnostic")'),
		script("return tools.grep({pattern:'text[',path:'code'})"),
		script("return tools.grep({pattern:'text',path:'../secret'})")]),
		finish, diff, finish);
	const { result } = await run();
	assert.equal(result.outcome, "clean", result.summary);
	assert.ok(!requests[0].tools.some(t => t.function.name === "bash"));
	const results = requests.at(-1)!.messages.filter(m => m.role === "tool");
	assert.match(JSON.stringify(results[0]), /lines.*feature text.*code:1:feature text/);
	assert.doesNotMatch(JSON.stringify(results[0]), /uncommitted/);
	assert.match(JSON.stringify(results[1]), /false/);
	const saved = savedReplies(cwd, ctx.sessionManager, result.sessionId);
	assert.equal(saved[2].isError, true);
	assert.match(JSON.stringify(results[2]), /start/);
	assert.match(JSON.stringify(results[3]), /read_file.*grep.*find.*ls/);
	assert.doesNotMatch(JSON.stringify(results[3]), /bash|git|finish_review|log_an_issue/);
	assert.match(JSON.stringify(results[4]), /Truncated/);
	assert.ok(JSON.stringify(results[4]).length < 17000);
	assert.match(JSON.stringify(results[5]), /at most 16/);
	assert.equal(saved[6].isError, true);
	assert.match(JSON.stringify(results[6]), /Truncated.*final diagnostic/);
	assert.ok(JSON.stringify(results[6]).length < 17000);
	assert.equal(saved[7].isError, true);
	assert.match(JSON.stringify(results[7]), /Invalid regex .*text\[.*literal: true.*String\.raw/);
	assert.match(JSON.stringify(results[8]), /Read failed/);
	assert.doesNotMatch(JSON.stringify(results[8]), /Invalid regex|secret/);
	assert.match(JSON.stringify(results[9]), /Missing complete git diff/);
});

test("file reviews require the whole file and use report instructions", async t => {
	const { cwd } = featureRepo(t);
	writeFileSync(join(cwd, ".git", "info", "exclude"), "report.svg\n");
	writeFileSync(join(cwd, "report.svg"), "claim\n".repeat(7500) + "conclusion\n");
	const runReview = registerReviews({ registerCommand() {}, on() {}, appendUsage() {}, appendEntry() {} } as any);
	const { answers, requests, modelRegistry, model } = await mockProvider(t, cwd);
	const ctx = { cwd, sessionManager: SessionManager.inMemory(cwd), model: model(), modelRegistry } as unknown as ExtensionContext;
	const finish = [call("finish_review", { summary: "Checked report", limits: [] })];
	answers.push(reviewDiff, finish, [call("git", { operation: "diff", page: 2 })], finish);
	assert.equal((await runReview(ctx, { files: ["report.svg"] })).details.outcome, "clean");
	assert.match(JSON.stringify(requests[0].messages[0]), /reports, plans or other files.*unstated assumptions/);
	assert.match(JSON.stringify(requests[2].messages.at(-1)), /Missing complete git diff/);
	assert.match(JSON.stringify(requests[3].messages.at(-1)), /\+conclusion.*complete git diff: 0/);

	answers.push(reviewDiff, finish);
	assert.equal((await runReview(ctx, {})).details.outcome, "clean");
	assert.doesNotMatch(JSON.stringify(requests[4].messages[0]), /unstated assumptions/);

	mkdirSync(join(cwd, "audit"));
	writeFileSync(join(cwd, "audit", "report.md"), "claim\n");
	writeFileSync(join(cwd, "audit", "empty.md"), "");
	answers.push(reviewDiff, finish);
	assert.match((await runReview(ctx, { files: ["audit"] })).details.summary, /^Checked report Skipped: audit\/empty\.md \(empty\)\.$/);
	assert.match(JSON.stringify(requests[6].messages), /HEAD · audit\/.*skipped.*audit\/empty\.md \(empty\)/);
});

test("diff pages report outstanding paths and other limits cannot hide missing diffs", async t => {
	const { cwd, git } = featureRepo(t);
	writeFileSync(join(cwd, "large"), "x".repeat(45000) + "end\n");
	git("add", "large"); git("commit", "-qm", "add large");
	const runReview = registerReviews({ registerCommand() {}, on() {}, appendUsage() {}, appendEntry() {} } as any);
	const { answers, requests, modelRegistry, model } = await mockProvider(t, cwd);
	const replies = () => requests.flatMap(({ messages }) => {
		const last = messages.at(-1);
		return last?.role === "tool" && typeof last.content === "string" ? [last.content] : [];
	});
	const ctx = { cwd, sessionManager: SessionManager.inMemory(cwd), model: model(), modelRegistry };
	const execute = () => runReview(ctx as unknown as ExtensionContext, {});
	const page = (page: number) => call("git", { operation: "diff", path: "large", page });
	const other = "Dependency sources unavailable";
	const partial = { summary: "Checked large file", limits: [other] };
	const reason = { ...partial, skippedDiffReason: "Could not fetch code" };
	const skipped = call("finish_review", { ...reason, blocked: true });
	answers.push([page(1)], [page(2)], [call("finish_review", partial)], [call("finish_review", reason)], [skipped]);
	const result = await execute();
	assert.match(replies()[0], /Continue with page 2.*Paths needing a complete git diff: 2 \["code","large"\]/s);
	assert.match(replies()[1], /end\n.*Paths needing a complete git diff: 1 \["code"\]/s);
	assert.match(replies()[2], /Missing complete git diff.*skippedDiffReason/);
	assert.match(replies()[3], /Set blocked/);
	assert.equal(result.details.outcome, "incomplete");
	assert.equal(result.details.blocked, true);
	assert.equal(result.details.rereview, false);
	assert.deepEqual(result.details.limits, ['Paths needing a complete git diff: 1 ["code"]. Reason: Could not fetch code', other]);

	answers.push([page(1)], [page(2)], [call("git", { operation: "diff", path: "code" })], [skipped],
		[call("finish_review", { summary: "Checked both files", limits: [] })]);
	assert.equal((await execute()).details.outcome, "clean");
	assert.match(replies().at(-2)!, /Paths needing a complete git diff: 0/);
	assert.match(replies().at(-1)!, /Omit skippedDiffReason/);

	answers.push(reviewDiff, [call("git", { operation: "diff", page: 2 })],
		[call("finish_review", { ...partial, limits: ["Transient read error"], blocked: false })]);
	const transient = await execute();
	assert.equal(transient.details.outcome, "incomplete");
	assert.equal(transient.details.rereview, true);

	// Even if the next page is the last, a different prefix cannot close coverage.
	git("config", "diff.noprefix", "false");
	answers.push(reviewDiff, () => {
		git("config", "diff.noprefix", "true");
		return [call("git", { operation: "diff", page: 2 })];
	}, finishReview(), [skipped]);
	const changed = await execute();
	assert.match(replies().at(-2)!, /Restart from page 1.*Paths needing a complete git diff: 2/s);
	assert.match(replies().at(-1)!, /Missing complete git diff/);
	assert.equal(changed.details.outcome, "incomplete");
	assert.match(changed.details.limits[0], /Paths needing a complete git diff: 2/);
});

test("advisories survive worker logging, structured results, cards and summaries without requiring changes", async t => {
	const { answers, run, requests, diff, finish, updates } = await fallbackReview(t);
	const suggestion = { title: "Redundant test", evidence: "Same assertion twice", severity: "low", disposition: "advisory" };
	answers.push([...diff, call("log_an_issue", suggestion)], finish);
	const output = await run();
	const r: Result = output.result;
	assert.equal(r.outcome, "clean", r.summary);
	assert.equal(r.rereview, false);
	assert.ok(Value.Check(resultSchema, r));
	assert.deepEqual(r.findings, [{ ...suggestion, id: "R1-F1" }]);
	assert.deepEqual(output.details.findings, r.findings);
	const schema = requests[0].tools.find(t => t.function.name === "log_an_issue")!.function.parameters;
	assert.ok(schema.required?.includes("disposition"));
	assert.match(JSON.stringify(requests[1].messages.at(-1)), /Logged advisory finding/);
	assert.match(updates.at(-1)!.line, /1 advisory/);
	assert.match(reviewNotice(r, 500), /clean · 1 advisory.*R1-F1 advisory LOW.*Same assertion twice/s);
	const view = (result: Result) => reviewCard(result, theme, { expanded: false, key: "alt+o", outputPad: 1 })
		.render(96).map(stripTerminalSequences).join("\n");
	const card = view(r);
	assert.match(card, /✓ Clean.*R1-F1 +advisory +low +Redundant test.*1 advisory +alt\+o details/s);
	assert.doesNotMatch(card, /No findings|Changes required|Re-review/);
	for (const mode of ["compact", "detailed", "issues"] as const) {
		const summary = taskSummary([{ cwd: "/tmp/review", target: "main", rounds: [{ r, durationMs: 500 }] }], mode, theme);
		assert.match(stripTerminalSequences(summary), /✓ Clean.*R1-F1 +advisory +low +Redundant test/s);
	}

	// A different disposition must not be suppressed as a duplicate of the first call.
	const blocking = { ...suggestion, disposition: "blocking" };
	answers.push([...diff, call("log_an_issue", suggestion), call("log_an_issue", blocking)], finish);
	const mixed = (await run()).result;
	assert.equal(mixed.outcome, "changes_required");
	assert.equal(mixed.rereview, false);
	assert.match(view(mixed), /Changes required.*R2-F2 +blocking +low.*R2-F1 +advisory +low.*1 blocking · 1 advisory/s);
});

test("a duplicate advisory cannot resolve a rejected blocker with its retry ID", async t => {
	const { answers, run, requests, diff, finish } = await fallbackReview(t);
	const advisory = { disposition: "advisory", severity: "low", title: "Cleanup", evidence: "Redundant" };
	const blocker = { disposition: "blocking", severity: "critical", title: "Data loss", evidence: "Overwrite", line: 1 };
	const corrected = { ...blocker, file: "code", evidence: "Overwrites existing data" };
	const log = (args: object) => call("log_an_issue", args);
	answers.push([...diff, log(advisory), log(blocker)], [log({ ...advisory, retryId: 1 })], finish,
		[log({ ...corrected, retryId: 1 }), log({ ...corrected, retryId: 1 })], finish);
	const result = (await run()).details;
	assert.equal(result.status, "completed", result.summary);
	assert.equal(result.outcome, "changes_required");
	assert.equal(result.rereview, true);
	assert.match(JSON.stringify(requests[3].messages.at(-1)), /pending retryId before finishing: 1/);
	assert.deepEqual(result.findings, [{ ...advisory, id: "R1-F1" }, { ...corrected, id: "R1-F2" }]);
});

test("an unrelated finding cannot clear a rejected blocker, even when it is rejected too", async t => {
	const { answers, run, requests, diff, finish } = await fallbackReview(t);
	const advisory = { disposition: "advisory", severity: "low", title: "Cleanup", evidence: "Redundant" };
	const blocker = { disposition: "blocking", severity: "critical", title: "Data loss", evidence: "Overwrite" };
	const corrected = { ...blocker, file: "code", evidence: "Overwrites existing data" };
	const other = { ...blocker, title: "Leak", evidence: "Unclosed handle" };
	const log = (args: object) => call("log_an_issue", args);
	answers.push([...diff, log({ ...blocker, file: "/abs/code" })], [log({ ...advisory, retryId: 1 })], finish,
		[log({ ...other, title: "x".repeat(181), retryId: 1 })], [log({ ...other, retryId: 2 })], finish,
		[log({ ...corrected, severity: "Critical", retryId: 1 })], [log({ ...corrected, retryId: 1 })], finish);
	const result = (await run()).details;
	assert.equal(result.status, "completed", result.summary);
	assert.equal(result.outcome, "changes_required");
	assert.match(JSON.stringify(requests[2].messages.at(-1)), /Logged advisory finding\. retryId 1 is still pending/);
	assert.match(JSON.stringify(requests[3].messages.at(-1)), /pending retryId before finishing: 1/);
	assert.match(JSON.stringify(requests[4].messages.at(-1)), /Resubmit this finding with retryId: 2/);
	assert.match(JSON.stringify(requests[6].messages.at(-1)), /pending retryId before finishing: 1(?!,)/);
	assert.match(JSON.stringify(requests[7].messages.at(-1)), /Resubmit this finding with retryId: 1/);
	assert.deepEqual(result.findings, [advisory, other, corrected].map((finding, i) => ({ ...finding, id: `R1-F${i + 1}` })));
});

test("a retry ID stays with its finding through partial repairs and shared titles", async t => {
	const { answers, run, requests, diff, finish } = await fallbackReview(t);
	const issue = { severity: "medium", title: "Missing guard", evidence: "Unprotected write" };
	const blocker = { ...issue, disposition: "blocking", file: "code" };
	const advisory = { ...issue, disposition: "advisory", evidence: "Redundant" };
	const elsewhere = { ...blocker, evidence: "Unprotected delete", file: "delete.ts" };
	const log = (args: object) => call("log_an_issue", args);
	answers.push([...diff, log({ ...issue, file: "/abs/code" })], [log({ ...blocker, file: "/abs/code", retryId: 1 })],
		[log({ ...advisory, retryId: 1 })], [log({ ...blocker, retryId: 1 })],
		[log({ ...blocker, evidence: "Second write", line: 0 })], [log({ ...elsewhere, retryId: 2 })], finish,
		[log({ ...blocker, evidence: "Second write", line: 1, retryId: 2 })], finish);
	const result = (await run()).details;
	assert.equal(result.status, "completed", result.summary);
	assert.match(JSON.stringify(requests[3].messages.at(-1)), /retryId 1 is still pending/);
	assert.match(JSON.stringify(requests[7].messages.at(-1)), /pending retryId before finishing: 2/);
	assert.deepEqual(result.findings, [advisory, blocker, elsewhere, { ...blocker, evidence: "Second write", line: 1 }]
		.map((finding, i) => ({ ...finding, id: `R1-F${i + 1}` })));
});

test("a missing-file correction without a retry ID counts once at the medium limit", async t => {
	const { cwd, config, answers, run, requests, diff, finish } = await fallbackReview(t);
	config({ mediumLimit: 1 });
	const issue = { disposition: "blocking", title: "Missing guard", evidence: "Observed", severity: "medium", line: 1 };
	const corrected = { ...issue, file: "code" };
	answers.push([...diff, call("log_an_issue", issue)], [call("log_an_issue", corrected)], finish);
	const result = (await run()).result;
	assert.equal(result.status, "completed", result.summary);
	assert.equal(result.outcome, "changes_required");
	assert.equal(result.rereview, false);
	assert.deepEqual(result.limits, []);
	assert.deepEqual(result.findings, [{ ...corrected, id: "R1-F1" }]);
	assert.deepEqual(history(join(cwd, ".git/pi-review"))[0].findings, result.findings);
	assert.equal(requests.length, 3);
	assert.match(JSON.stringify(requests[1].messages.at(-1)), /Resubmit this finding with retryId: 1/);
});

test("corrections resolve only the matching rejection, even when an explicit retry follows", async t => {
	const { answers, run, requests, diff, finish } = await fallbackReview(t);
	const issue = { disposition: "blocking", title: "Missing guard", evidence: "Observed", severity: "medium" };
	const log = (args: object) => call("log_an_issue", { ...issue, ...args });
	answers.push([...diff, log({ line: 1 }), log({ line: 2 })],
		[log({ file: "code", line: 3 }), log({ file: "code", line: 2 })], finish,
		[log({ retryId: 2, line: 2, file: "code" }), log({ file: "code", line: 1 })], finish);
	const result = (await run()).details;
	assert.equal(result.status, "completed", result.summary);
	assert.match(JSON.stringify(requests[3].messages.at(-1)), /pending retryId before finishing: 1(?!,)/);
	assert.deepEqual(result.findings.map(f => f.line), [3, 2, 1]);
});

test("a title correction logged without an ID can be confirmed after finish reports the pending retry", async t => {
	const { answers, run, requests, diff, finish } = await fallbackReview(t);
	const issue = { disposition: "blocking", severity: "medium", title: "Missing guard", evidence: "Unprotected write" };
	const log = (args: object) => call("log_an_issue", { ...issue, ...args });
	const unrelated = { title: "Other issue", evidence: "Different trigger" };
	answers.push([...diff, log({ title: "x".repeat(181) })], [log(unrelated), log({})],
		[log({ ...unrelated, retryId: 1 })], finish, [log({ retryId: 1 })], finish);
	const result = (await run()).details;
	assert.equal(result.status, "completed", result.summary);
	assert.match(JSON.stringify(requests[4].messages.at(-1)), /pending retryId before finishing: 1/);
	assert.deepEqual(result.findings, [{ ...issue, ...unrelated, id: "R1-F1" }, { ...issue, id: "R1-F2" }]);
});

test("explicit retries disambiguate identical missing-file rejections without logging twice", async t => {
	const { answers, run, diff, finish } = await fallbackReview(t);
	const issue = { disposition: "blocking", severity: "medium", title: "Guard", evidence: "Missing", line: 1 };
	const log = (args: object) => call("log_an_issue", { ...issue, ...args });
	answers.push([...diff, log({}), log({})], [log({ file: "code" })],
		[1, 2, 1].map(retryId => log({ file: "code", retryId })), finish);
	const result = (await run()).details;
	assert.equal(result.status, "completed", result.summary);
	assert.deepEqual(result.findings, [{ ...issue, file: "code", id: "R1-F1" }]);
});

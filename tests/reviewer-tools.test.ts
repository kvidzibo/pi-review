import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { once } from "node:events";
import fs, { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { type ServerResponse } from "node:http";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { test } from "node:test";
import { Worker } from "node:worker_threads";
import { createEventBus, type ExtensionContext, SessionManager } from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences } from "@earendil-works/pi-tui";
import { reviewCard } from "../src/card.ts";
import { runCode } from "../src/codemode.ts";
import { logPath } from "../src/log.mjs";
import { history } from "../src/history.ts";
import { result as resultSchema, type Result } from "../src/schema.ts";
import { reviewNotice, taskSummary } from "../src/summary.ts";
import { Value } from "typebox/value";
import extension, { registerReviews } from "../src/index.ts";
import { reviewTools } from "../src/worker.ts";
import { theme, call, mockProvider, featureRepo, onLaunch, verifyPreset, fallbackReview, editWorkerPrimary, finishReview, manualReview, reviewDiff } from "./extension-helpers.ts";

test("native review streams cards, cancels the worker, records one result and shares the recap", async t => {
	const { cwd } = featureRepo(t);
	writeFileSync(join(cwd, "review.json"), '{"agentInterface":"tools"}');
	const { answers, model, modelRegistry } = await mockProvider(t, cwd);
	const notices: string[] = [], entries: unknown[] = [], updates: unknown[] = [];
	const handlers: Record<string, Function> = {};
	let tool: any;
	extension({ registerTool(value: any) { tool = value; }, registerCommand() {}, registerEntryRenderer() {},
		on(name: string, fn: Function) { handlers[name] = fn; }, events: createEventBus(),
		appendUsage() {}, appendEntry(_name: string, entry: unknown) { entries.push(entry); } } as any);
	const ctx = { cwd, mode: "tui", model: model(), modelRegistry, sessionManager: SessionManager.inMemory(cwd),
		ui: { theme, notify(message: string) { notices.push(stripTerminalSequences(message)); }, setStatus() {}, setWidget() {} } };
	const controller = new AbortController();
	answers.push(reviewDiff, () => { controller.abort(); return finishReview(); });
	const result = await tool.execute("id", {}, controller.signal, (value: unknown) => updates.push(value), ctx);
	assert.ok(result.isError);
	assert.ok(Value.Check(tool.outputSchema, result.structuredContent));
	assert.equal(result.structuredContent.status, "cancelled");
	assert.match(JSON.parse(result.content[0].text).guidance, /Re-review after fixes/);
	assert.equal(history(join(cwd, ".git", "pi-review"))[0].status, "cancelled");
	assert.equal(entries.length, 1);
	const render = (value: unknown, isPartial: boolean) => tool.renderResult(value, { expanded: false, isPartial }, theme,
		{ state: {}, keyText: () => "", outputPad: 1 }).render(96).map(stripTerminalSequences).join("\n");
	assert.match(render(updates.at(-1), true), /Round 1/);
	assert.match(render(result, false), /Cancelled/);
	handlers.agent_settled({}, ctx);
	assert.match(notices[0], /Cancelled/);

	// The model gets a bounded reply even though structured output and the card keep all findings.
	const issues = Array.from({ length: 3 }, (_, i) => call("log_an_issue", {
		disposition: "blocking", severity: "high", title: `Issue ${i}`, evidence: "界".repeat(4000),
	}));
	answers.push(reviewDiff, issues, finishReview());
	const retry = await tool.execute("retry", {}, undefined, undefined, ctx);
	assert.equal(retry.isError, false);
	assert.equal(retry.details.round, 2);
	assert.equal(retry.structuredContent.round, 1);
	const { fullResult, guidance } = JSON.parse(retry.content[0].text);
	assert.match(guidance, /Read fullResult.*Re-review after fixes/);
	assert.deepEqual(JSON.parse(readFileSync(fullResult, "utf8")).findings, retry.structuredContent.findings);
	handlers.session_shutdown();
	assert.ok(!fs.existsSync(fullResult));
});

test("/review stop covers Git discovery and a running worker without cancelling the next review", async t => {
	const { cwd, command, ctx, events, answers, requests, notices, diff, finish } = await fallbackReview(t);
	const dir = join(cwd, ".git", "pi-review");
	let launches = 0;
	onLaunch(events, async () => { launches++; return undefined; });
	// Keep the event loop in this turn: Git's async discovery cannot settle until we yield.
	const pending = manualReview(command, ctx);
	await command.handler("", ctx);
	await command.handler("stop", ctx);
	await pending;
	assert.deepEqual(notices, ["Review already in progress. Use /review stop to cancel it.", "Cancelling review…", "Review cancelled."]);
	assert.equal(launches, 0);
	assert.equal(requests.length, 0);
	assert.deepEqual(history(dir), []);
	await command.handler("stop", ctx);
	assert.equal(notices.at(-1), "No active review.");

	answers.push(diff, finish);
	const first = await manualReview(command, ctx);
	assert.equal(launches, 1);
	assert.equal(requests.length, 2);
	assert.match(first, /Round 1.*Checked code/s);

	answers.push(diff, [call("log_an_issue", { disposition: "blocking", title: "Timeout", severity: "high", evidence: "Unbounded wait" })], () => {
		void command.handler("stop", ctx);
		return finish;
	});
	assert.match(await manualReview(command, ctx), /Cancelled.*Timeout/s);
	const cancelled = history(dir).at(-1)!;
	assert.equal(cancelled.status, "cancelled");
	assert.equal(cancelled.findings[0].id, "R2-F1");
	answers.push(diff, finish);
	// Other modes have no input loop to free. Their callers wait for the result.
	await command.handler("", { ...ctx, mode: "print" });
	assert.deepEqual(history(dir).map(r => [r.round, r.status]), [[1, "completed"], [2, "cancelled"], [2, "completed"]]);
});

// Small deltas keep the response alive past any idle timeout.
function endless(res: ServerResponse, onChunk: () => void) {
	res.writeHead(200, { "content-type": "text/event-stream" });
	const timer = setInterval(() => {
		res.write(`data: ${JSON.stringify({ id: "mock", choices: [{ index: 0, delta: { content: "More " } }] })}\n\n`);
		onChunk();
	}, 20);
	res.once("close", () => clearInterval(timer));
}

test("a never-ending response stops at the time limit, keeps findings and does not start the fallback", { timeout: 25_000 }, async t => {
	const { cwd, config, answers, run, requests, diff } = await fallbackReview(t);
	const { setTimeout } = globalThis;
	const limits: (() => void)[] = [];
	let minutes: number;
	// Capture only the overall limit so the test can expire it mid-response.
	t.mock.method(globalThis, "setTimeout", ((callback: () => void, ms?: number, ...args: unknown[]) => {
		if (ms === minutes * 60_000) limits.push(callback);
		return setTimeout(callback, ms, ...args);
	}) as typeof setTimeout);
	for (const blocked of [undefined, true]) {
		// Cover the default, then a saved setting.
		minutes = blocked ? 90 : 60;
		if (blocked) config({ fallbackModel: "two/team/backup", timeLimitMinutes: minutes });
		let chunks = 0;
		let closed: Promise<unknown> | undefined;
		answers.push([...diff, call("log_an_issue", { disposition: "advisory", severity: "low", title: "Guard", evidence: "Missing" })], res => {
			closed = once(res, "close");
			endless(res, () => { if (++chunks === 10) limits.at(-1)!(); });
		});
		const result = (await run(t.signal)).details;
		await closed;
		assert.equal(result.status, "completed", result.summary);
		assert.equal(result.outcome, "incomplete");
		assert.ok(result.summary.includes(`${minutes}-minute limit`));
		assert.match(result.limits.join(), /Coverage unknown/);
		assert.equal(result.findings.length, 1);
		assert.equal(result.fallback, undefined);
		// A second timeout on the same commit asks for intervention instead of another hour.
		assert.equal(result.blocked, blocked);
		assert.equal(result.rereview, !blocked);
		assert.equal(history(join(cwd, ".git/pi-review")).at(-1)?.findings.length, 1);
		assert.deepEqual(requests.splice(0).map(r => r.provider), ["one", "one"]);
	}
	assert.equal(limits.length, 2);
});

test("the provider cannot advance while a finding checkpoint is held or fails", async t => {
	const { cwd, answers, run, requests, diff, finish } = await fallbackReview(t);
	// The normal mock endpoint shares the parent's event loop and would not see
	// a premature request during renameSync. Count arrivals in a separate thread.
	const arrivals = new Int32Array(new SharedArrayBuffer(4));
	const endpoint = new URL(JSON.parse(readFileSync(join(cwd, "models.json"), "utf8")).providers.one.baseUrl);
	const proxy = new Worker(`
		const { parentPort, workerData: { arrivals, origin } } = require("node:worker_threads");
		const http = require("node:http");
		const server = http.createServer((req, res) => {
			Atomics.add(arrivals, 0, 1);
			Atomics.notify(arrivals, 0);
			req.pipe(http.request(origin + req.url, { method: req.method, headers: req.headers }, upstream => {
				res.writeHead(upstream.statusCode, upstream.headers);
				upstream.pipe(res);
			}));
		});
		server.listen(0, "127.0.0.1", () => parentPort.postMessage(server.address().port));
	`, { eval: true, workerData: { arrivals, origin: endpoint.origin } });
	t.after(async () => { await proxy.terminate(); });
	[endpoint.port] = await once(proxy, "message");
	editWorkerPrimary(cwd, primary => { primary.baseUrl = endpoint.href; });
	const dir = join(cwd, ".git/pi-review");
	const rename = fs.renameSync;
	let during: number | undefined, fail: boolean;
	const mock = t.mock.method(fs, "renameSync", (from: string, to: string) => {
		if (during === undefined && to === join(dir, "history.json") && JSON.parse(readFileSync(from, "utf8")).runs.at(-1).findings.length) {
			Atomics.wait(arrivals, 0, 1, 300);
			during = Atomics.load(arrivals, 0);
			if (fail) throw new Error("Checkpoint failed");
		}
		rename(from, to);
	});
	syncBuiltinESMExports();
	t.after(() => { mock.mock.restore(); syncBuiltinESMExports(); });
	for (fail of [false, true]) {
		during = undefined;
		Atomics.store(arrivals, 0, 0);
		answers.push([...diff, call("log_an_issue", { disposition: "blocking", severity: "high", title: "Guard", evidence: "Missing" })]);
		if (!fail) answers.push(finish);
		const result = (await run()).details;
		assert.equal(during, 1);
		assert.equal(result.status, fail ? "failed" : "completed", result.summary);
		if (fail) assert.match(result.summary, /Checkpoint failed/);
		else assert.match(JSON.stringify(requests[1].messages.at(-1)), /Logged blocking finding/);
		assert.equal(requests.splice(0).length, fail ? 1 : 2);
		assert.equal(Atomics.load(arrivals, 0), fail ? 1 : 2);
		assert.equal(history(dir).at(-1)?.findings.length, 1);
	}
});

test("cancellation and IPC disconnect end a worker waiting for its checkpoint", { timeout: 25_000 }, async t => {
	const { answers, run, requests, diff } = await fallbackReview(t);
	const { fork } = childProcess;
	for (const cancel of [true, false]) {
		const controller = new AbortController();
		let waiting = false;
		const mock = t.mock.method(childProcess, "fork", (...args: Parameters<typeof fork>) => {
			const child = fork(...args);
			child.send = () => {
				waiting = true;
				if (cancel) controller.abort();
				else child.disconnect();
				return true;
			};
			return child;
		});
		syncBuiltinESMExports();
		answers.push([...diff, call("log_an_issue", { disposition: "blocking", severity: "high", title: "Guard", evidence: "Missing" })]);
		const result = (await run(AbortSignal.any([controller.signal, t.signal])).finally(() => {
			mock.mock.restore();
			syncBuiltinESMExports();
		})).details;
		assert.equal(waiting, true);
		assert.equal(result.status, cancel ? "cancelled" : "failed", result.summary);
		assert.equal(result.findings.length, 1);
		assert.equal(requests.splice(0).length, 1);
	}
});

test("a submitted report returns before the worker exits and a bad exit is logged", { skip: process.platform === "win32", timeout: 25_000 }, async t => {
	const { answers, run, diff, finish } = await fallbackReview(t);
	const { fork } = childProcess;
	let child!: childProcess.ChildProcess;
	const mock = t.mock.method(childProcess, "fork", (...args: Parameters<typeof fork>) => {
		child = fork(...args);
		child.on("message", (event: { type: string }) => { if (event.type === "report") child.kill("SIGSTOP"); });
		return child;
	});
	syncBuiltinESMExports();
	t.after(() => { child.kill("SIGKILL"); });
	answers.push(diff, finish);
	const controller = new AbortController();
	const { details } = await run(controller.signal).finally(() => {
		mock.mock.restore();
		syncBuiltinESMExports();
	});
	assert.equal(details.outcome, "clean", details.summary);
	controller.abort();
	await new Promise(resolve => setTimeout(resolve, 100));
	assert.equal(child.signalCode, null, "Cancelling a returned review must not kill its worker.");
	child.kill("SIGKILL");
	await once(child, "close");
	const exits = readFileSync(logPath(), "utf8").trim().split("\n").map(line => JSON.parse(line)).filter(entry => entry.event === "exit");
	assert.deepEqual(exits.map(({ sessionId, error }) => ({ sessionId, error })), [{ sessionId: details.sessionId, error: "Exited (SIGKILL)." }]);
});

test("an unwritable initial report consumes no attempt and never starts a reviewer", async t => {
	const { cwd, events, requests, run, updates, answers, diff, finish } = await fallbackReview(t);
	const dir = join(cwd, ".git", "pi-review");
	const report = join(dir, "comment.md");
	mkdirSync(report, { recursive: true });
	let launches = 0;
	onLaunch(events, async () => { launches++; return undefined; });
	await assert.rejects(run(), /EISDIR|ENOTDIR|EPERM/);
	assert.equal(launches, 0);
	assert.equal(requests.length, 0);
	assert.ok(!updates.some(update => update.details));
	assert.deepEqual(history(dir), []);
	rmSync(report, { recursive: true });
	answers.push(diff, finish);
	const retry = await run();
	assert.equal(retry.details.round, 1);
	assert.equal(retry.result.round, 1);
	assert.equal(retry.result.outcome, "clean");
});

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
	writeFileSync(join(cwd, "code"), "x".repeat(18000) + "\nlast page\n");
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

test("the reviewer gets omission notices instead of paging through generated assets", async t => {
	const { cwd, git, answers, requests, run, diff, finish } = await fallbackReview(t);
	writeFileSync(join(cwd, "a.svg"), "<path/>\n".repeat(60000));
	writeFileSync(join(cwd, "bundle.js"), "minified".repeat(60000) + "\n");
	git("add", "a.svg", "bundle.js");
	git("commit", "-qm", "Generated assets");
	answers.push(diff, finish);
	assert.equal((await run()).details.outcome, "clean");
	const output = JSON.stringify(requests[1].messages.at(-1));
	assert.match(output, /a\.svg.*SVG diff omitted: \+60000 -0/);
	assert.match(output, /bundle\.js.*Large diff omitted: \+1 -0/);
	assert.match(output, /\+feature text.*Paths needing a complete git diff: 0/);
	assert.doesNotMatch(output, /<path|minified|Continue with page/);
});

test("file reviews require the whole file and use report instructions", async t => {
	const { cwd } = featureRepo(t);
	writeFileSync(join(cwd, ".git", "info", "exclude"), "report.svg\n");
	writeFileSync(join(cwd, "report.svg"), "claim\n".repeat(3000) + "conclusion\n");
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
	writeFileSync(join(cwd, "large"), "x".repeat(18000) + "end\n");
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

test("review limits stop provider requests even before the parent receives the failure", async t => {
	const { cwd, events, answers, requests, accounted, run, diff, finish } = await fallbackReview(t);
	// Hold terminal IPC until Pi stops, so the parent's process kill can't mask an extra turn.
	const preset = join(cwd, "delay.ts");
	writeFileSync(preset, `export default pi => {
		${verifyPreset}
		const send = process.send.bind(process);
		const pending = [];
		process.send = event => {
			if (event.type !== "failure" && !pending.length) return send(event);
			pending.push(event);
			return true;
		};
		pi.on("agent_end", () => { for (const event of pending) send(event); });
	};`);
	onLaunch(events, async () => ({ fingerprint: "delay", extensions: [preset] }));
	const unknown = [call("bash", {})];
	for (const [turn, count, error] of [[unknown, 6, /correction limit/], [finish, 6, /correction limit/], [diff, 60, /60-turn limit/]] as const) {
		for (let i = 0; i < count; i++) answers.push(turn);
		const { details } = await run();
		assert.match(details.summary, error);
		assert.equal(requests.splice(0).length, count);
		assert.equal(accounted.splice(0).length, count);
	}
	// Text stops and rejected calls share one budget.
	answers.push(...Array(5).fill(unknown), []);
	assert.match((await run()).details.summary, /correction limit/);
	assert.equal(requests.splice(0).length, 6);
	answers.push(...Array(5).fill(finish), diff, finish);
	assert.equal((await run()).details.outcome, "clean");
});

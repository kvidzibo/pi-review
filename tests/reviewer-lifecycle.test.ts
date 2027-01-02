import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { once } from "node:events";
import fs, { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { type ServerResponse } from "node:http";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { test } from "node:test";
import { Worker } from "node:worker_threads";
import { createEventBus, SessionManager } from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences } from "@earendil-works/pi-tui";
import { logPath } from "../src/log.mjs";
import { history } from "../src/history.ts";
import { Value } from "typebox/value";
import extension from "../src/index.ts";
import { theme, call, mockProvider, featureRepo, onLaunch, verifyPreset, fallbackReview, editWorkerPrimary, finishReview, manualReview, reviewDiff, savedRecaps } from "./extension-helpers.ts";

test("native review streams cards, cancels the worker, records one result and shares the recap", async t => {
	const { cwd } = featureRepo(t);
	writeFileSync(join(cwd, "review.json"), '{"agentInterface":"tools"}');
	const { answers, model, modelRegistry } = await mockProvider(t, cwd);
	const entries: unknown[] = [], updates: unknown[] = [];
	const handlers: Record<string, Function> = {};
	let tool: any;
	extension({ registerTool(value: any) { tool = value; }, registerCommand() {}, registerEntryRenderer() {},
		on(name: string, fn: Function) { handlers[name] = fn; }, events: createEventBus(),
		appendUsage() {}, appendEntry(name: string, entry: unknown) {
			ctx.sessionManager.appendCustomEntry(name, entry);
			if (name === "pi-review") entries.push(entry);
		} } as any);
	const ctx = { cwd, mode: "tui", model: model(), modelRegistry, sessionManager: SessionManager.inMemory(cwd),
		ui: { theme, notify() {}, setStatus() {}, setWidget() {} } };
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
	await handlers.agent_settled({}, ctx);
	assert.match(savedRecaps(ctx.sessionManager)[0], /Cancelled/);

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

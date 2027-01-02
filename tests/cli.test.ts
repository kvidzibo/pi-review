import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { EventEmitter, once } from "node:events";
import { existsSync, readFileSync, statSync } from "node:fs";
import { Server } from "node:net";
import { dirname, resolve } from "node:path";
import { test, type TestContext } from "node:test";
import { promisify } from "node:util";
import { createEventBus, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { parseReviewArgs, registerCli } from "../src/cli.ts";
import { logPath } from "../src/log.mjs";
import type { Input, Result } from "../src/schema.ts";
import "./isolated-state.ts";

const exec = promisify(execFile);
const result: Result = { status: "completed", outcome: "clean", round: 1, scope: "full", model: "fake/test",
	base: "a", head: "b", rereview: false, summary: "Reviewed CLI", findings: [], limits: [], report: "comment.md" };

test("CLI validates review options before Git or provider access", () => {
	assert.deepEqual({ ...parseReviewArgs([]) }, {});
	assert.deepEqual(parseReviewArgs(["--cwd", ".", "--base=main", "--requirements", "check timeout", "--model", "local/team/id", "--thinking", "max"]),
		{ cwd: ".", base: "main", requirements: "check timeout", reviewer: { model: "local/team/id", thinking: "max" } });
	assert.deepEqual(parseReviewArgs(["--file", "a.md", "--file=/tmp/b.md"]), { files: ["a.md", "/tmp/b.md"] });
	for (const args of [["--file", " "], ["--file", "a", "--base", "main"], ["--file", "a", "--file", "b", "--cwd", ".", "--cwd", "."], ["--base"], ["--cwd", " "], ["--base", ""], ["--model", "provider/id"], ["--thinking", "low"],
		["--model", "bare", "--thinking", "high"], ["--model", "provider/id", "--thinking", "auto"], ["--base", "a", "--base=b"],
		["--requirements", "x".repeat(16001)], ["--tools", "bash"], ["--help", "--base", "main"], ["main"]]) {
		assert.throws(() => parseReviewArgs(args));
	}
});

function bridge(t: TestContext, run: Parameters<typeof registerCli>[1]) {
	const handlers: Record<string, Function> = {};
	const turn = new AbortController();
	const ctx = { sessionManager: { getSessionId: () => "test" }, signal: turn.signal as AbortSignal | undefined, mode: "print" };
	const bash = { name: "bash", sourceInfo: { source: "builtin" } };
	let active = ["bash"];
	const events = createEventBus();
	const preview = (customPrompt = false, selectedTools = active) => {
		const replies: unknown[] = [];
		events.emit("system-prompt:preview-v1", { selectedTools, customPrompt, reply: (value: unknown) => replies.push(value) });
		return replies;
	};
	registerCli({ events, on: (name: string, fn: Function) => { handlers[name] = fn; }, getAllTools: () => [bash],
		getActiveTools: () => active, registerToolRenderer() {} } as unknown as ExtensionAPI, run);
	const prompt = async (extra = {}) => {
		const options = { selectedTools: active, promptGuidelines: [] as string[], sections: {} as Record<string, string>, forceSystemPrompt: undefined as string | undefined, ...extra };
		await handlers.before_agent_start({ systemPromptOptions: options }, ctx);
		return options;
	};
	const shutdown = () => handlers.session_shutdown();
	t.after(shutdown);
	return { events, preview, prompt, ctx, turn, bash, shutdown, disable: () => { active = []; } };
}

async function command(prompt: ReturnType<typeof bridge>["prompt"]) {
	const { promptGuidelines } = await prompt();
	assert.equal(promptGuidelines.length, 1);
	const rule = promptGuidelines[0];
	assert.match(rule, /^Review: node .* \[OPTIONS\]\. Commit first\. Once the commit succeeds, run this alone with a long timeout; never in parallel with a commit\. For reports or plans, use --file PATH \(no commit needed\)\. Run without options for defaults; --help for options\.$/);
	assert.doesNotMatch(rule, /reviewer|rereview|thinking|blocking/);
	const match = rule.match(/^Review: node '(.+)' \[OPTIONS\]/)!;
	const client = match[1].replaceAll("'\\''", "'");
	const path = process.env["PI_REVIEW_CLI_" + Buffer.from("test").toString("hex")]!;
	assert.match(path, /^\/tmp\/pi-review-\w+\/cli$/);
	const invoke = (args: string[] = [], session = "test") => exec(process.execPath, [client, ...args],
		{ env: { ...process.env, PI_SESSION_ID: session }, timeout: 5000 });
	return { rule, path, invoke };
}

test("context sources label only the CLI section and live rule without starting the socket", async t => {
	const listen = t.mock.method(Server.prototype, "listen");
	const { events, prompt, preview } = bridge(t, async () => ({ result }));
	const sources = () => {
		const replies: unknown[] = [];
		events.emit("context:sources-v1", { reply: (value: unknown) => replies.push(value) });
		return replies;
	};
	const path = resolve("src/index.ts");
	const source = { id: "pi-review", name: "pi-review", path, sections: { pi_review: "CLI instructions" } };
	const [startup] = preview() as { promptGuidelines: string[] }[];
	assert.deepEqual(sources(), [{ ...source, rules: { [startup.promptGuidelines[0]]: "CLI instructions" } }]);
	assert.equal(listen.mock.callCount(), 0);
	const { rule } = await command(prompt);
	assert.deepEqual(sources(), [{ ...source, rules: { [rule]: "CLI instructions" } }]);
	assert.deepEqual((await prompt({ customPrompt: true })).sections, { pi_review: rule });
	assert.deepEqual(preview(true), [{ path, section: "pi_review", content: rule }]);
	assert.equal(listen.mock.callCount(), 1);
});

test("Startup previews the same Bash command without opening the session socket", async t => {
	const listen = t.mock.method(Server.prototype, "listen");
	const { preview, prompt, bash } = bridge(t, async () => ({ result }));
	assert.deepEqual(preview(false, ["read"]), []);
	bash.sourceInfo.source = "sdk";
	assert.deepEqual(preview(true), []);
	bash.sourceInfo.source = "builtin";
	const normal = preview();
	const custom = preview(true);
	assert.equal(listen.mock.callCount(), 0);

	const { rule } = await command(prompt);
	const entry = resolve("src/index.ts");
	assert.deepEqual(normal, [{ path: entry, promptGuidelines: [rule] }]);
	assert.deepEqual(custom, [{ path: entry, section: "pi_review", content: rule }]);
	assert.deepEqual(preview(), [{ path: entry, promptGuidelines: [rule] }]);
	assert.deepEqual(preview(true), [{ path: entry, section: "pi_review", content: rule }]);
	assert.equal(listen.mock.callCount(), 1);
});

test("one private session command supports defaults, help and one-call overrides", async t => {
	const calls: Input[] = [];
	const { prompt, ctx, disable, bash, shutdown } = bridge(t, async (_, args) => {
		calls.push(args);
		return { result: calls.length < 2 ? result : { ...result, status: "failed", outcome: "failed", rereview: true } };
	});
	bash.sourceInfo.source = "sdk";
	assert.deepEqual((await prompt()).promptGuidelines, []);
	bash.sourceInfo.source = "builtin";
	const { rule, invoke, path } = await command(prompt);
	const logged = existsSync(logPath()) ? readFileSync(logPath(), "utf8").trim().split("\n").length : 0;
	assert.deepEqual((await prompt()).promptGuidelines, [rule]);
	assert.equal((await prompt({ customPrompt: "custom" })).sections.pi_review, rule);
	assert.equal((await prompt({ forceSystemPrompt: "fixed" })).forceSystemPrompt, "fixed\n\n" + rule);
	assert.match((await invoke(["--help"])).stdout, /--cwd.*--base.*--requirements.*--model.*--thinking.*user specifies both/s);
	await assert.rejects(invoke(["--model", "only/id"]), /thinking/);
	await assert.rejects(invoke([], "another"), /session unavailable/);
	const signal = ctx.signal;
	ctx.signal = undefined;
	await assert.rejects(invoke(), /active Bash/);
	ctx.signal = signal;
	assert.equal(calls.length, 0);
	const { guidance, ...review } = JSON.parse((await invoke()).stdout);
	assert.deepEqual(review, result);
	assert.match(guidance, /even if low.*optional.*locally.*don't re-review.*authorized delivery/);
	await assert.rejects(invoke(["--cwd", "repo's path", "--model", "test/alt", "--thinking", "high"]), (error: any) => {
		assert.equal(error.code, 1);
		assert.match(JSON.parse(error.stdout).guidance, /Re-review after fixes/);
		return true;
	});
	assert.deepEqual(calls, [{ cwd: process.cwd() }, { cwd: resolve("repo's path"), reviewer: { model: "test/alt", thinking: "high" } }]);
	disable();
	assert.deepEqual((await prompt()).promptGuidelines, []);
	await assert.rejects(invoke(), /active Bash/);
	shutdown();
	await assert.rejects(invoke(), /session unavailable/);
	await assert.rejects(invoke(["--help"]), /session unavailable/);
	assert.equal(existsSync(dirname(path)), false);
	// Every refused review is logged once, but help never is.
	assert.deepEqual(readFileSync(logPath(), "utf8").trim().split("\n").map(line => JSON.parse(line).event).slice(logged),
		["rejected", "unavailable", "rejected", "rejected", "unavailable"]);
});

test("a reload keeps the same command, and closing the old session late leaves the new one connected", async t => {
	const old = bridge(t, async () => ({ result }));
	const before = await command(old.prompt);
	const after = await command(bridge(t, async () => ({ result })).prompt);
	assert.equal(after.rule, before.rule);
	assert.notEqual(after.path, before.path);
	old.shutdown();
	assert.equal(JSON.parse((await before.invoke()).stdout).status, "completed");
});

test("a blocked review never asks for another review or delivery", async t => {
	const { prompt } = bridge(t, async () => ({ result: { ...result, outcome: "incomplete", limits: ["Cannot read image"], blocked: true } }));
	const { invoke } = await command(prompt);
	const { guidance } = JSON.parse((await invoke()).stdout);
	assert.match(guidance, /Blocked: .*until they are resolved.*list anything still unchecked in your final summary.*not a clean review/);
	assert.doesNotMatch(guidance, /Re-review|proceed/);
});

test("warnings reach the agent without changing the next step", async t => {
	const warnings = ["HEAD moved"];
	const { prompt } = bridge(t, async () => ({ result: { ...result, warnings } }));
	const { invoke } = await command(prompt);
	const reply = JSON.parse((await invoke()).stdout);
	assert.deepEqual(reply.warnings, warnings);
	assert.equal(reply.rereview, false);
	assert.match(reply.guidance, /^Check warnings: .*don't re-review/);
});

test("oversized UTF-8 results keep the verdict inline and every finding readable until shutdown", async t => {
	const findings: Result["findings"] = Array.from({ length: 4 }, (_, i) => ({
		id: `R1-F${i + 1}`, title: `Defect ${i}`, evidence: "界".repeat(5500), severity: "high", disposition: "blocking",
	}));
	const warnings = ["Uncommitted"];
	const large: Result = { ...result, warnings, outcome: "changes_required", rereview: true, findings, limits: ["Cannot inspect dependency"], blocked: true };
	assert.ok(JSON.stringify(large).length < 32 * 1024 && Buffer.byteLength(JSON.stringify(large)) > 50 * 1024);
	const { prompt, shutdown } = bridge(t, async () => ({ result: large }));
	const { invoke, path } = await command(prompt);
	const { stdout } = await invoke();
	assert.ok(Buffer.byteLength(stdout) < 1024);
	const { fullResult, guidance, ...verdict } = JSON.parse(stdout);
	assert.match(guidance, /Read fullResult in full before acting.*Check warnings.*not a clean review.*Re-review after fixes and unblocking/);
	assert.deepEqual(verdict, { base: "a", head: "b", warnings, status: "completed", outcome: "changes_required",
		rereview: true, blocked: true, count: 4, advisoryCount: 0, limitCount: 1 });
	assert.equal(dirname(fullResult), dirname(path));
	assert.equal(statSync(fullResult).mode & 0o777, 0o600);
	const full = readFileSync(fullResult, "utf8");
	assert.ok(full.split("\n").every(line => Buffer.byteLength(line) < 50 * 1024));
	assert.deepEqual(JSON.parse(full), { ...large, guidance: guidance.slice("Read fullResult in full before acting. ".length) });
	assert.notEqual(JSON.parse((await invoke()).stdout).fullResult, fullResult);
	shutdown();
	assert.equal(existsSync(fullResult), false);
});

test("live progress is removed even when the CLI review throws", async t => {
	const widgets: unknown[] = [];
	const { prompt, ctx } = bridge(t, async (_, _args, _signal, update) => {
		update("Starting review");
		update("Running", { status: "running", round: 1, scope: "full", head: "b", model: "fake/test",
			thinking: "high", count: 0, toolCalls: 1, elapsed: "2s" });
		throw new Error("Could not save review");
	});
	Object.assign(ctx, { mode: "tui", ui: { setWidget(_key: string, value: unknown) { widgets.push(value); } } });
	const { invoke } = await command(prompt);
	await assert.rejects(invoke(), /Could not save review/);
	assert.deepEqual(widgets[0], ["Starting review"]);
	assert.equal(typeof widgets[1], "function");
	assert.equal(widgets[2], undefined);
	assert.equal(widgets.length, 3);
});

for (const reason of ["disconnect", "turn", "shutdown"]) test(`review cancellation on ${reason}`, { timeout: 8000 }, async t => {
	const events = new EventEmitter();
	const stopped = once(events, "stopped");
	const { prompt, turn, shutdown } = bridge(t, async (_, _args, signal) => {
		events.emit("started");
		signal.addEventListener("abort", () => events.emit("stopped"), { once: true });
		await stopped;
		return { result: { ...result, status: "cancelled", outcome: "failed", rereview: true } };
	});
	const { invoke } = await command(prompt);
	const request = invoke();
	const failure = assert.rejects(request);
	await once(events, "started");
	if (reason === "disconnect") request.child.kill();
	else if (reason === "turn") turn.abort();
	else shutdown();
	await stopped;
	await failure;
});

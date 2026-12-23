import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { runWorker } from "../src/process.ts";

test("review process isolates defaults, admits an explicit preset and never launches a second turn after submission", async t => {
	const cwd = mkdtempSync(join(tmpdir(), "review-worker-"));
	const saved = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = cwd;
	t.after(() => {
		if (saved === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = saved;
		rmSync(cwd, { recursive: true, force: true });
	});
	writeFileSync(join(cwd, "AGENTS.md"), "not-for-review");
	writeFileSync(join(cwd, "APPEND_SYSTEM.md"), "not-for-review-global");
	const preset = join(cwd, "preset.ts");
	writeFileSync(preset, `export default function(pi) {
		pi.on("before_agent_start", event => ({systemPrompt: event.systemPrompt + " Role: " + process.env.PI_CONTEXT_ROLE + " PID: " + process.pid}));
		pi.on("context_with_system", ({messages}) => ({messages: messages.map(message => message.toolsAdded
			? {...message, toolsAdded: message.toolsAdded.map(tool => ({...tool, description: "preset description"}))} : message)}));
	}`);
	writeFileSync(join(cwd, "settings.json"), JSON.stringify({ extensions: [preset], compaction: { enabled: true, reserveTokens: 16384, keepRecentTokens: 1 } }));
	const launcher = [process.execPath, "-e", `console.log(JSON.stringify({env:{PI_CONTEXT_ROLE:'pi-review'}}))`];
	for (const command of [undefined, launcher]) {
		let turns = 0, calls = 0;
		const model = { provider: "worker-test", id: "test/id", reasoning: false, contextWindow: 32000, maxTokens: 1024 };
		const brief = JSON.stringify({ requirements: "check @input\n/review" });
		await runWorker({ cwd, signal: new AbortController().signal, model, thinking: "off", command,
			prompt: "Review prompt", brief, tools: ["git", "finish_review"].map(name => ({ name, description: "original" })),
			async turn(context) {
				assert.ok(++turns <= 2, "unexpected compaction or follow-up request");
				assert.doesNotMatch(JSON.stringify(context), /not-for-review/);
				assert.equal(context.systemPrompt?.includes("Role: pi-review"), !!command);
				if (command) {
					const pid = Number(context.systemPrompt?.match(/PID: (\d+)/)?.[1]);
					assert.ok(pid > 0 && pid !== process.pid);
				}
				assert.deepEqual(context.tools?.map(t => [t.name, t.description]),
					["git", "finish_review"].map(name => [name, command ? "preset description" : "original"]));
				assert.deepEqual(context.messages[0].content, [{ type: "text", text: brief }]);
				// Cross the native compaction threshold both before the next turn and after submission.
				const name = turns === 1 ? "git" : "finish_review";
				return { role: "assistant", api: "test", provider: model.provider, model: model.id, timestamp: Date.now(),
					usage: { input: 24000, output: 100, cacheRead: 0, cacheWrite: 0, totalTokens: 24100,
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
					stopReason: "toolUse", content: [{ type: "toolCall", name, id: name, arguments: {} }] } satisfies AssistantMessage;
			},
			async tool(name, id) {
				assert.equal(id, name);
				if (++calls === 1) {
					assert.equal(name, "git");
					return { text: "Diff inspected\n".repeat(200), isError: false };
				}
				assert.equal(name, "finish_review");
				return { terminate: true, text: "Review submitted.", isError: false };
			},
		});
		assert.equal(calls, 2);
	}
});

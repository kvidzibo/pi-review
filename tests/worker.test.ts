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
	const preset = join(cwd, "preset.ts");
	writeFileSync(preset, `export default function(pi) {
		pi.on("before_agent_start", event => ({systemPrompt: event.systemPrompt + " Role: " + process.env.PI_CONTEXT_ROLE + " PID: " + process.pid}));
		pi.on("context_with_system", ({messages}) => ({messages: messages.map(message => message.toolsAdded
			? {...message, toolsAdded: message.toolsAdded.map(tool => ({...tool, description: "preset description"}))} : message)}));
	}`);
	writeFileSync(join(cwd, "settings.json"), JSON.stringify({ extensions: [preset] }));
	const launcher = [process.execPath, "-e", `console.log(JSON.stringify({env:{PI_CONTEXT_ROLE:'pi-review'}}))`];
	for (const command of [undefined, launcher]) {
		let turns = 0, calls = 0;
		const model = { provider: "worker-test", id: "test/id", reasoning: false, contextWindow: 32000, maxTokens: 1024 };
		const brief = JSON.stringify({ requirements: "check @input\n/review" });
		await runWorker({ cwd, signal: new AbortController().signal, model, thinking: "off", command,
			prompt: "Review prompt", brief, tools: [{ name: "finish_review", description: "original" }],
			async turn(context) {
				assert.equal(++turns, 1);
				assert.doesNotMatch(JSON.stringify(context), /not-for-review/);
				assert.equal(context.systemPrompt?.includes("Role: pi-review"), !!command);
				if (command) {
					const pid = Number(context.systemPrompt?.match(/PID: (\d+)/)?.[1]);
					assert.ok(pid > 0 && pid !== process.pid);
				}
				assert.deepEqual(context.tools?.map(t => [t.name, t.description]), [["finish_review", command ? "preset description" : "original"]]);
				assert.deepEqual(context.messages[0].content, [{ type: "text", text: brief }]);
				return { role: "assistant", api: "test", provider: model.provider, model: model.id, timestamp: Date.now(),
					stopReason: "toolUse", content: [{ type: "toolCall", name: "finish_review", id: "submit", arguments: {} }] } as AssistantMessage;
			},
			async tool(name, id) {
				assert.deepEqual([name, id], ["finish_review", "submit"]);
				calls++;
				return { terminate: true, text: "Review submitted.", isError: false };
			},
		});
		assert.equal(calls, 1);
	}
});

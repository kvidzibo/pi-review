// Loaded only by the review subprocess. Pi owns the turn loop and context;
// the parent owns credentials, tool implementations, validation and persistence.
import { createAssistantMessageEventStream, getCurrentSystemPrompt, getCurrentTools, type AssistantMessage, type Context } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

type Model = NonNullable<ExtensionContext["model"]>;
export interface Setup {
	model: Pick<Model, "provider" | "id" | "reasoning" | "thinkingLevelMap" | "contextWindow" | "maxTokens">;
	tools: { name: string; description: string }[];
}
export type Request = { type: "setup" } | { type: "ready" } | { type: "turn"; context: Context }
	| { type: "tool"; name: string; id: string };
export interface Reply { text: string; isError: boolean; terminate?: boolean }

// All tools explicitly run sequentially. Only one request is in flight.
function ask<T>(request: Request): Promise<T> {
	return new Promise(resolve => {
		process.once("message", resolve);
		process.send!(request);
	});
}

export default async function worker(pi: ExtensionAPI) {
	if (!process.send) throw new Error("Expected a review worker IPC channel.");
	process.once("disconnect", () => process.exit(1));
	const { model, tools } = await ask<Setup>({ type: "setup" });
	for (const { name, description } of tools) {
		// Keep the original call in the parent. Its strict schemas are supplied to
		// the provider there, so even malformed findings get a tracked retryId.
		pi.registerTool({ name, label: name, description, parameters: Type.Object({}),
			exposure: "model-only", executionMode: "sequential",
			async execute(id) {
				const reply = await ask<Reply>({ type: "tool", name, id });
				if (reply.isError) throw new Error(reply.text);
				return { content: [{ type: "text", text: reply.text }], details: {}, terminate: reply.terminate };
			},
		});
	}
	// Keep the original provider/id visible to model- and role-based presets.
	const api = "pi-review-ipc";
	pi.registerProvider(model.provider, {
		api, baseUrl: "http://127.0.0.1", apiKey: "local-ipc",
		models: [{ id: model.id, name: model.id, input: ["text"], reasoning: model.reasoning,
			thinkingLevelMap: model.thinkingLevelMap, contextWindow: model.contextWindow ?? 128000,
			maxTokens: model.maxTokens ?? 8192, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }],
		streamSimple(selected, { messages }, options) {
			const stream = createAssistantMessageEventStream();
			void (async () => {
				const context: Context = { systemPrompt: getCurrentSystemPrompt(messages), tools: getCurrentTools(messages),
					messages: messages.filter(message => message.role !== "system") };
				const payload = await options?.onPayload?.(context, selected) ?? context;
				const answer = await ask<AssistantMessage>({ type: "turn", context: payload as Context });
				await options?.onResponse?.({ status: 200, headers: {} }, selected);
				stream.push({ type: "start", partial: answer });
				stream.push({ type: "done", message: answer, reason: "toolUse" });
			})();
			return stream;
		},
	});
	pi.on("session_start", (_event, ctx) => {
		if (ctx.model?.api !== api || ctx.model.id !== model.id || ctx.model.provider !== model.provider) {
			console.error("Review provider was not selected.");
			ctx.shutdown();
			return;
		}
		process.send!({ type: "ready" });
	});
	// Summarization would be a non-review request to the same provider, even
	// after a terminating tool. Keep the pinned evidence until the real limit.
	pi.on("session_before_compact", () => ({ cancel: true }));
	pi.on("agent_end", (_event, ctx) => ctx.shutdown());
}

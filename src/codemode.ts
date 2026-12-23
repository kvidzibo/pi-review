import { validateToolArguments, type Tool, type ToolCall } from "@earendil-works/pi-ai";
import { CodemodeSandbox } from "@earendil-works/pi-codemode";
import { inspectionLimit } from "./git.ts";

// Only expose contextual reads. A script could discard a diff without delivering it to the reviewer.
export async function runCode(code: string, tools: Tool[], read: (name: string, args: Record<string, unknown>, signal: AbortSignal) => Promise<string>, signal: AbortSignal) {
	let calls = 0;
	const sandbox = new CodemodeSandbox({
		timeoutMs: 30_000,
		memoryLimitBytes: 32 * 1024 * 1024,
		tools: tools.map(tool => ({
			name: tool.name, description: tool.description,
			async execute(input, ctx) {
				ctx.signal.throwIfAborted();
				if (++calls > 16) throw new Error("Use at most 16 calls per script.");
				const args = validateToolArguments(tool, { type: "toolCall", name: tool.name, id: String(calls), arguments: input as ToolCall["arguments"] });
				try {
					return await read(tool.name, args, ctx.signal);
				} catch (error) {
					if (tool.name === "bash") throw error;
					throw new Error("Read failed. Check path, pattern, revision side or result size.");
				}
			},
		})),
	});
	try {
		const result = await sandbox.execute(code, { signal });
		signal.throwIfAborted();
		const lines = result.output.map(item => item.type === "text" ? item.text : "[Image omitted; return text only.]");
		if (result.ok && result.value !== undefined) lines.push(typeof result.value === "string" ? result.value : JSON.stringify(result.value));
		const text = lines.join("\n");
		const output = text.length > inspectionLimit ? text.slice(0, inspectionLimit) + "\n[Truncated. Filter or return less text.]" : text;
		return { output: result.ok ? output || "Script completed." : `${result.error.message.slice(0, 1024)}\n${output}`, isError: !result.ok };
	} finally {
		await sandbox.close();
	}
}

import { validateToolArguments, type Tool, type ToolCall } from "@earendil-works/pi-ai";
import { CodemodeSandbox } from "@earendil-works/pi-codemode";
import { inspectionLimit, InvalidPattern } from "./git.ts";

// Comments and regex literals come first because they can contain quotes.
const strings = /\/\/.*|\/\*[^]*?\*\/|String\.raw`([^`]*)`|(?<=(?:[(,=:[!&|?{};>]|\breturn)\s*)\/(?:\\.|\[(?:\\.|[^\]\\\n])*\]|[^\/\\[\n])+\/|(["'`])((?:\\[^]|(?!\2)[^\\])*)\2/g;
const escapes: Record<string, string> = { n: "\n", r: "\r", t: "\t", v: "\v", f: "\f", 0: "\0", "\n": "" };

// JavaScript reads "\.open\(" as ".open(", a different regex. Map what each string becomes to what its author wrote.
// Restoring only patterns that equal a whole string leaves the script's other text, and patterns it escapes itself, alone.
function writtenPatterns(code: string, written = new Map<string, string>()) {
	for (const [, raw, quote, body] of code.matchAll(strings)) {
		if (raw === undefined && !quote) continue;
		// Searches can sit inside the ${} of a template.
		if (quote === "`") for (const expression of body.split("${").slice(1)) writtenPatterns(expression, written);
		// "\\\(" already reaches grep as "\(".
		const read = (keep: boolean) => body.replace(/\\{3}(?=[^\\nrtvfbxu0])|\\(?:x([\da-fA-F]{2})|u([\da-fA-F]{4})|([^]))/g, (escape, x, u, char) =>
			x || u ? String.fromCharCode(parseInt(x ?? u, 16))
				: char === undefined ? "\\"
				: escapes[char] ?? (keep && !/["'`\\]/.test(char) ? escape : char === "b" ? "\b" : char));
		const value = raw ?? read(false), pattern = raw ?? read(true);
		// If the script wrote the same value in different ways, don't guess which one a search used.
		written.set(value, (written.get(value) ?? pattern) === pattern ? pattern : value);
	}
	return written;
}

// Only expose contextual reads. A script could discard a diff without delivering it to the reviewer.
export async function runCode(code: string, tools: Tool[], read: (name: string, args: Record<string, unknown>, signal: AbortSignal) => Promise<string>, signal: AbortSignal) {
	let calls = 0;
	const written = writtenPatterns(code);
	const sandbox = new CodemodeSandbox({
		timeoutMs: 30_000,
		memoryLimitBytes: 32 * 1024 * 1024,
		tools: tools.map(tool => ({
			name: tool.name, description: tool.description,
			async execute(input, ctx) {
				ctx.signal.throwIfAborted();
				if (++calls > 16) throw new Error("Use at most 16 calls per script.");
				const args = validateToolArguments(tool, { type: "toolCall", name: tool.name, id: String(calls), arguments: input as ToolCall["arguments"] });
				if (tool.name === "grep" && !args.literal) args.pattern = written.get(args.pattern) ?? args.pattern;
				try {
					return await read(tool.name, args, ctx.signal);
				} catch (error) {
					if (tool.name === "bash" || error instanceof InvalidPattern) throw error;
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
		if (!result.ok) lines.push(result.error.message);
		let output = lines.join("\n");
		if (output.length > inspectionLimit) {
			// On failure preserve the last diagnostic, including Bash's exit status.
			output = result.ok ? output.slice(0, inspectionLimit) + "\n[Truncated. Filter or return less text.]"
				: `[Truncated to last ${inspectionLimit} characters]\n${output.slice(-inspectionLimit)}`;
		}
		return { output: output || (result.ok ? "Script completed." : "Script failed."), isError: !result.ok };
	} finally {
		await sandbox.close();
	}
}

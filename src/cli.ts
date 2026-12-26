import { once } from "node:events";
import { mkdtempSync, rmdirSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { isAbsolute, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Value } from "typebox/value";
import { reviewCard } from "./card.ts";
import { plain } from "./history.ts";
import { input, thinkingLevels, type Input, type Progress, type Result } from "./schema.ts";

const help = `Review committed changes. Run the session command without options for defaults.
  --cwd PATH           Worktree (default: current directory)
  --base REF           Local Git revision (previous target or default branch)
  --requirements TEXT  Review criteria, not a request for approval (max 16000 characters)
  --model PROVIDER/ID --thinking LEVEL  Only when the user specifies both; no fallback.
                       Levels: ${thinkingLevels.join(", ")}
Returns JSON. Check status, findings, limits, blocked and rereview. Failed or cancelled reviews exit nonzero.`;

export function parseReviewArgs(args: string[]): Input {
	const string = { type: "string" } as const;
	const { values, tokens } = parseArgs({ args, tokens: true, options: {
		cwd: string, base: string, requirements: string, model: string, thinking: string,
	} });
	if (tokens.length !== Object.keys(values).length) throw new Error("Specify each option once.");
	const { model, thinking, ...options } = values;
	const parsed = model === undefined && thinking === undefined ? options : { ...options, reviewer: { model, thinking } };
	if (Value.Check(input, parsed)) return parsed;
	const [error] = Value.Errors(input, parsed);
	throw new Error(`${error.instancePath} ${error.message}`);
}

type Run = (ctx: ExtensionContext, args: Input, signal: AbortSignal,
	update: (line: string, progress?: Progress) => void) => Promise<{ result: Result }>;

function guidance(result: Result) {
	return "Fix blocking findings even if low. Advisories are optional. " + (result.rereview
		? "Re-review after fixes or unblocking. Never retry while blocked."
		: "Verify locally; don't re-review. If checks pass and nothing is blocked, proceed with authorized delivery.");
}

async function listen(handle: (line: string, signal: AbortSignal) => Promise<unknown>, lifetime: AbortSignal) {
	const directory = mkdtempSync("/tmp/pi-review-");
	const path = directory + "/cli";
	const clients = new Set<Socket>();
	const server = createServer(socket => {
		clients.add(socket);
		const closed = new AbortController();
		socket.on("error", () => socket.destroy());
		socket.on("close", () => { clients.delete(socket); closed.abort(); });
		socket.setTimeout(5000, () => socket.destroy());
		let line = "", received = false;
		socket.setEncoding("utf8").on("data", async chunk => {
			if (received) return socket.destroy();
			line += chunk;
			if (line.length > 128 * 1024) return socket.destroy();
			if (!line.includes("\n")) return;
			received = true;
			socket.setTimeout(0); // Reviews can outlast the request handshake by many minutes.
			try {
				socket.end(JSON.stringify(await handle(line, closed.signal)));
			} catch (error) {
				socket.end(JSON.stringify({ error: plain(error instanceof Error ? error.message : String(error)) }));
			}
		});
	});
	const close = () => {
		for (const socket of clients) socket.destroy();
		server.close(() => {
			try { rmdirSync(directory); } catch { /* Never remove other files. */ }
		});
	};
	try {
		server.listen(path);
		await once(server, "listening");
		lifetime.throwIfAborted();
	} catch (error) { close(); throw error; }
	server.unref();
	lifetime.addEventListener("abort", close, { once: true });
	return path;
}

export function registerCli(pi: ExtensionAPI, run: Run) {
	const client = fileURLToPath(new URL("./cli.mjs", import.meta.url));
	if (process.platform === "win32" || /[\x00-\x1f\x7f]/.test(client)) return;
	const lifetime = new AbortController();
	let path: string | undefined, sequence = 0;
	const builtinBash = () => pi.getAllTools().some(t => t.name === "bash" && t.sourceInfo.source === "builtin");
	pi.on("session_shutdown", () => lifetime.abort());
	pi.on("before_agent_start", async ({ systemPromptOptions: options }, ctx) => {
		if (!options.selectedTools.includes("bash") || !builtinBash()) return;
		// Pi context getters track the current turn, model and thinking level across calls.
		path ??= await listen(async (line, closed) => {
			const request = JSON.parse(line);
			const signal = ctx.signal;
			if (!signal || signal.aborted || request.session !== ctx.sessionManager.getSessionId() ||
				!pi.getActiveTools().includes("bash") || !builtinBash()) throw new Error("Use this Pi session’s active Bash tool.");
			if (!Array.isArray(request.args) || !request.args.every((v: unknown) => typeof v === "string") ||
				typeof request.cwd !== "string" || !isAbsolute(request.cwd)) throw new Error("Invalid review request.");
			if (request.args.length === 1 && request.args[0] === "--help") return { help };
			const args = parseReviewArgs(request.args);
			args.cwd = resolve(request.cwd, args.cwd ?? ".");
			const key = `pi-review-live-${++sequence}`;
			const tui = ctx.mode === "tui";
			try {
				const { result } = await run(ctx, args, AbortSignal.any([closed, signal, lifetime.signal]), (line, progress) => {
					if (tui && progress) ctx.ui.setWidget(key, (_, theme) =>
						reviewCard(progress, theme, { expanded: false, outputPad: 1, key: "", cwd: args.cwd }));
					else if (tui) ctx.ui.setWidget(key, [line]);
					else if (ctx.hasUI) ctx.ui.setStatus(key, line);
				});
				return { result: { ...result, guidance: guidance(result) } };
			} finally {
				if (!lifetime.signal.aborted) {
					if (tui) ctx.ui.setWidget(key, undefined);
					else if (ctx.hasUI) ctx.ui.setStatus(key, undefined);
				}
			}
		}, lifetime.signal);
		const rule = `Review: node '${client.replaceAll("'", "'\\''")}' '${path}' [OPTIONS]. Run without options for defaults; --help for options.`;
		if (options.forceSystemPrompt !== undefined) options.forceSystemPrompt += `\n\n${rule}`;
		else if (options.customPrompt) options.sections.pi_review = rule;
		else options.promptGuidelines.push(rule);
	});
}

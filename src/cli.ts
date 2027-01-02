import { once } from "node:events";
import { mkdtempSync, rmdirSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { homedir } from "node:os";
import { isAbsolute, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { plain } from "./history.ts";
import { logRun } from "./log.mjs";
import { showLive } from "./overview.ts";
import { reviewReplies } from "./reply.ts";
import { thinkingLevels, validateInput, type Input, type Progress, type Result } from "./schema.ts";

const help = `Review committed changes, or named files and folders. Run the session command without options for defaults.
  --cwd PATH           Worktree (default: current directory)
  --base REF           Local Git revision (previous target or default branch)
  --file PATH          Review a report, plan, other text file or folder against HEAD, not code changes.
                       Repeat for more files or evidence. Relative to --cwd. Commit not needed; excludes --base.
  --requirements TEXT  Review criteria, not a request for approval (max 16000 characters)
  --model PROVIDER/ID --thinking LEVEL  Only when the user specifies both; no fallback.
                       Levels: ${thinkingLevels.join(", ")}
Returns JSON. If fullResult is present, read that file before acting. Check status, findings, limits, warnings, blocked and rereview.
Failed or cancelled reviews exit nonzero.`;

export function parseReviewArgs(args: string[]): Input {
	const string = { type: "string" } as const;
	const { values, tokens } = parseArgs({ args, tokens: true, options: {
		cwd: string, base: string, requirements: string, model: string, thinking: string,
		file: { type: "string", multiple: true },
	} });
	const { model, thinking, file: files, ...single } = values;
	if (tokens.length !== Object.keys(values).length + (files ? files.length - 1 : 0)) throw new Error("Specify each option except --file once.");
	const options = files ? { ...single, files } : single;
	const parsed = model === undefined && thinking === undefined ? options : { ...options, reviewer: { model, thinking } };
	return validateInput(parsed);
}

type Run = (ctx: ExtensionContext, args: Input, signal: AbortSignal,
	update: (line: string, progress?: Progress) => void) => Promise<{ result: Result }>;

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
	const reply = reviewReplies(lifetime.signal);
	let path: string | undefined, variable = "", sequence = 0;
	// The agent needs the JSON. People get the card below it, so show the reply only when expanded.
	const home = homedir() + "/";
	const command = client.startsWith(home) ? client.slice(home.length) : client; // Also matches ~ and $HOME.
	// Match how reply.ts starts and ends its line, so that no other JSON is hidden. Head can cut the end, and tail the start.
	const start = '\\{"(?:round":\\d+,"base|status":"\\w+","outcome)":"';
	const end = '"guidance":"(?:[^"\\\\]|\\\\.)*"\\}$';
	const whole = new RegExp(`${start}.*${end}`, "m"), cut = new RegExp(`${start}.*$`, "m"), rest = new RegExp(`^.*${end}`, "m");
	pi.registerToolRenderer((name, next) => {
		const base = next();
		const render = base?.renderResult;
		if (name !== "bash" || !render) return base;
		return { ...base, renderResult(result, options, theme, context) {
			const bash = String((context.args as { command?: unknown } | undefined)?.command);
			if (options.expanded || !bash.includes(command)) return render(result, options, theme, context);
			const replies = /\|\s*tail\b/.test(bash) ? [whole, rest] : [whole, cut];
			const hide = (text: string) => text.replace(replies.find(reply => reply.test(text)) ?? whole, "");
			const content = result.content.map(part => part.type === "text" ? { ...part, text: hide(part.text) } : part);
			return render({ ...result, content }, options, theme, context);
		} };
	});
	const hasBash = (tools: readonly string[]) => tools.includes("bash") &&
		pi.getAllTools().some(t => t.name === "bash" && t.sourceInfo.source === "builtin");
	// The prompt only names the packaged client, so it stays identical across reloads and resumes.
	// Shell commands inherit the private socket path instead.
	const rule = `Review: node '${client.replaceAll("'", "'\\''")}' [OPTIONS]. Commit first. Once the commit succeeds, run this alone with a long timeout; never in parallel with a commit. For reports or plans, use --file PATH (no commit needed). Run without options for defaults; --help for options.`;
	const entry = fileURLToPath(new URL("./index.ts", import.meta.url));
	pi.events.on("context:sources-v1", data => {
		if (!data || typeof data !== "object" || !("reply" in data) || typeof data.reply !== "function") return;
		data.reply({
			id: "pi-review", name: "pi-review", path: entry,
			sections: { pi_review: "CLI instructions" },
			rules: { [rule]: "CLI instructions" },
		});
	});
	pi.events.on("system-prompt:preview-v1", data => {
		const { selectedTools, customPrompt, reply } = data as {
			selectedTools: readonly string[];
			customPrompt?: boolean;
			reply(value: { path: string } & ({ promptGuidelines: string[] } | { section: string; content: string })): void;
		};
		if (!hasBash(selectedTools)) return;
		reply(customPrompt ? { path: entry, section: "pi_review", content: rule } : { path: entry, promptGuidelines: [rule] });
	});
	pi.on("session_shutdown", () => {
		lifetime.abort();
		if (path && process.env[variable] === path) delete process.env[variable];
	});
	pi.on("before_agent_start", async ({ systemPromptOptions: options }, ctx) => {
		if (!hasBash(options.selectedTools)) return;
		// Pi context getters track the current turn, model and thinking level across calls.
		path ??= await listen(async (line, closed) => {
			const request = JSON.parse(line);
			const signal = ctx.signal;
			const wantsHelp = Array.isArray(request.args) && request.args.length === 1 && request.args[0] === "--help";
			let args: Input;
			try {
				if (!signal || signal.aborted || request.session !== ctx.sessionManager.getSessionId() ||
					!hasBash(pi.getActiveTools())) throw new Error("Use this Pi session’s active Bash tool.");
				if (!Array.isArray(request.args) || !request.args.every((v: unknown) => typeof v === "string") ||
					typeof request.cwd !== "string" || !isAbsolute(request.cwd)) throw new Error("Invalid review request.");
				if (wantsHelp) return { help };
				args = parseReviewArgs(request.args);
			} catch (error) {
				if (!wantsHelp) logRun({ event: "rejected", via: "cli", parentId: request.session, cwd: request.cwd, error: plain(String(error)) });
				throw error;
			}
			args.cwd = resolve(request.cwd, args.cwd ?? ".");
			const key = `pi-review-live-${++sequence}`;
			const tui = ctx.mode === "tui";
			try {
				const { result } = await run(ctx, args, AbortSignal.any([closed, signal, lifetime.signal]), (line, progress) => {
					if (tui && progress) showLive(ctx, key, progress);
					else if (tui) ctx.ui.setWidget(key, [line]);
					else if (ctx.hasUI) ctx.ui.setStatus(key, line);
				});
				return { result: reply(result, `${path}.${key}.json`) };
			} finally {
				if (!lifetime.signal.aborted) {
					if (tui) ctx.ui.setWidget(key, undefined);
					else if (ctx.hasUI) ctx.ui.setStatus(key, undefined);
				}
			}
		}, lifetime.signal);
		variable = "PI_REVIEW_CLI_" + Buffer.from(ctx.sessionManager.getSessionId()).toString("hex");
		process.env[variable] = path;
		if (options.forceSystemPrompt !== undefined) options.forceSystemPrompt += `\n\n${rule}`;
		else if (options.customPrompt) options.sections.pi_review = rule;
		else options.promptGuidelines.push(rule);
	});
}

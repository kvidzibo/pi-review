import { fork } from "node:child_process";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { stripVTControlCharacters } from "node:util";
import { getPackageDir } from "@earendil-works/pi-coding-agent";
import type { AssistantMessage, Context } from "@earendil-works/pi-ai";
import { launchOptions } from "./launch.ts";
import type { Request, Reply, Setup } from "./worker.ts";

interface WorkerOptions extends Setup {
	cwd: string;
	command?: string[];
	thinking: string;
	signal: AbortSignal;
	prompt: string;
	brief: string;
	turn(context: Context): Promise<AssistantMessage>;
	tool(name: string, id: string): Promise<Reply>;
}

export async function runWorker({ command, cwd, model, tools, thinking, signal, prompt, brief, turn, tool }: WorkerOptions) {
	const plan = await launchOptions(command, `${model.provider}/${model.id}`, thinking, cwd, signal);
	signal.throwIfAborted();
	const extension = fileURLToPath(new URL("./worker.ts", import.meta.url));
	const cli = join(getPackageDir(), "dist", "bundle", "cli.js");
	const child = fork(cli, ["--mode", "rpc", "--no-session", "--no-approve", "--no-context-files", "--no-skills",
		"--no-prompt-templates", "--no-mcp", "--no-builtin-tools", "--tools", tools.map(t => t.name).join(","),
		"--provider", model.provider, "--model", model.id, "--thinking", thinking, "--system-prompt", prompt,
		// An explicit empty addendum disables discovery of the global APPEND_SYSTEM.md.
		"--append-system-prompt", "", ...plan.args, "-e", extension], { cwd, env: { ...plan.env, PI_SUBAGENT_DEPTH: "1", PI_REVIEW_WORKER: "1" },
		execArgv: [], windowsHide: true, stdio: ["pipe", "ignore", "pipe", "ipc"] });
	let diagnostics = "";
	child.stderr!.setEncoding("utf8").on("data", chunk => { diagnostics = (diagnostics + chunk).slice(-2048); });
	// RPC stdin only carries the prompt, after the worker has registered its
	// provider. Never interpret stdout, tool output or assistant text as IPC.
	await new Promise<void>((resolve, reject) => {
		let state: "setup" | "ready" | "running" | "closed" = "setup";
		let busy = false;
		// Bound worker startup and handoffs, not provider or inspection latency.
		const watchdog = () => setTimeout(() => fail(new Error("Pi review worker timed out.")), 30_000);
		let timer = watchdog();
		function abort() { fail(signal.reason); }
		function finish() {
			state = "closed";
			clearTimeout(timer);
			signal.removeEventListener("abort", abort);
		}
		function fail(error: unknown) {
			if (state === "closed") return;
			finish();
			if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
			reject(error);
		}
		function reply(value: Setup | AssistantMessage | Reply) {
			if (state === "closed") return;
			child.send(value, error => { if (error) fail(error); });
		}
		async function handle(request: Request) {
			if (state === "setup" && request.type === "setup") {
				state = "ready";
				reply({ model, tools });
			} else if (state === "ready" && request.type === "ready") {
				state = "running";
				child.stdin!.write(JSON.stringify({ type: "prompt", message: brief }) + "\n");
			} else if (state === "running" && request.type === "turn") {
				reply(await turn(request.context));
			} else if (state === "running" && request.type === "tool") {
				reply(await tool(request.name, request.id));
			} else throw new Error("Unexpected review worker request.");
		}
		child.on("message", (request: Request) => {
			if (state === "closed") return;
			if (busy) return fail(new Error("Concurrent review worker requests."));
			busy = true;
			clearTimeout(timer);
			void handle(request).then(() => {
				busy = false;
				if (state !== "closed") timer = watchdog();
			}, fail);
		});
		child.stdin!.on("error", fail);
		child.once("error", fail);
		child.once("exit", code => {
			if (state === "closed") return;
			if (code !== 0 || state !== "running" || busy) {
				fail(new Error(stripVTControlCharacters(diagnostics).trim() || `Pi review worker exited (${code}).`));
			} else { finish(); resolve(); }
		});
		signal.addEventListener("abort", abort, { once: true });
		if (signal.aborted) abort();
	});
}

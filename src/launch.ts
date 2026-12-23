import { spawn, type ChildProcess } from "node:child_process";
import { resolve } from "node:path";
import { getAgentDir, getPackageDir, parseArgs } from "@earendil-works/pi-coding-agent";

const reservedArgs = new Set([
	"--model", "--models", "--provider", "--thinking", "--api-key", "--agent-dir",
	"--session", "--session-id", "--session-dir", "--no-session", "--name", "-n", "--fork",
	"--continue", "-c", "--resume", "-r", "--print", "-p", "--mode", "--export",
	"--help", "-h", "--version", "-v", "--list-models", "--approve", "-a", "--no-approve", "-na",
	"--system-prompt", "--append-system-prompt", "--tools", "-t", "--exclude-tools", "-xt",
	"--no-tools", "-nt", "--no-builtin-tools", "-nbt", "--skill", "--prompt-template", "--",
]);
const reservedEnv = /^(?:PI_CHILD_|PI_REVIEW_WORKER(?:_|$)|PI_REVIEW_WRAPPER_ACTIVE$|PI_DELEGATE_CHILD$|PI_SUBAGENT_DEPTH$|PI_CODING_AGENT_(?:SESSION_)?DIR$|PI_PACKAGE_DIR$)/i;
const windows = process.platform === "win32";

function string(value: unknown): value is string {
	return typeof value === "string" && !value.includes("\0");
}

export function validateLaunchCommand(value: unknown): value is string[] {
	return Array.isArray(value) && value.length > 0 && [...value].every(string) && !!value[0].trim();
}

function record(value: unknown): value is Record<string, unknown> {
	return !!value && typeof value === "object" && !Array.isArray(value);
}

function parsePlan(stdout: string) {
	let plan: unknown;
	try { plan = JSON.parse(stdout); }
	catch { throw new Error("Launch command must print one JSON object on stdout."); }
	if (!record(plan) || !("args" in plan || "env" in plan) || Object.keys(plan).some(key => key !== "args" && key !== "env")) {
		throw new Error("Expected a launch object with args and/or env.");
	}
	const { args = [], env = {} } = plan;
	if (!Array.isArray(args) || !args.every(string) || args.some(arg => reservedArgs.has(arg.split("=", 1)[0]))) {
		throw new Error("Invalid or reserved launch arguments.");
	}
	// A dangling option must not consume a worker flag. Pi also separates
	// extension flags (including their values) from prompts and @file inputs.
	const parsed = parseArgs([...args, "--print"]);
	if (!parsed.print || parsed.diagnostics.length || parsed.messages.length || parsed.fileArgs.length) {
		throw new Error("Launch arguments must be complete Pi options, not prompts or files.");
	}
	if (!record(env) || Object.entries(env).some(([key, value]) => !/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(key) ||
		reservedEnv.test(key) || !string(value))) {
		throw new Error("Invalid or reserved launch environment.");
	}
	return { args, env: env as Record<string, string> };
}

function workerEnvironment(): NodeJS.ProcessEnv {
	const env = { ...process.env };
	// Parent opt-ins and role verification do not identify this worker. A
	// trusted launch command may explicitly assign a new role and fingerprint.
	for (const key of Object.keys(env)) {
		if (reservedEnv.test(key) || /^PI_.*_(?:ROLE|FINGERPRINT)$/i.test(key)) delete env[key];
	}
	env.PI_CODING_AGENT_DIR = resolve(getAgentDir());
	if (process.env.PI_PACKAGE_DIR) env.PI_PACKAGE_DIR = resolve(getPackageDir());
	return env;
}

// Both the optional launcher and Pi may leave descendants holding a pipe open.
// On POSIX give each a process group so cancellation reaches the whole tree.
export const childOptions = { detached: !windows, windowsHide: true };

export function watchChild(child: ChildProcess, signal: AbortSignal, ms: number, timeoutMessage: string) {
	let failure: Error | undefined, drain: NodeJS.Timeout | undefined, closed = false;
	const deadline = setTimeout(() => stop(new Error(timeoutMessage)), ms);
	function kill() {
		if (!child.pid) return;
		if (windows) { child.kill("SIGKILL"); return; }
		try { process.kill(-child.pid, "SIGKILL"); }
		catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") child.kill("SIGKILL"); }
	}
	function stop(error: Error) {
		if (closed || failure) return;
		failure = error;
		kill();
		child.stdout?.destroy();
		child.stderr?.destroy();
	}
	const abort = () => stop(signal.reason);
	process.once("exit", kill);
	signal.addEventListener("abort", abort, { once: true });
	child.once("exit", () => {
		drain = setTimeout(() => stop(new Error("Child output streams did not close.")), 1_000);
	});
	// Do not expose spawn arguments or helper diagnostics: they can contain credentials.
	child.on("error", (error: NodeJS.ErrnoException) => {
		stop(new Error(error.code === "ENOENT" ? "Executable or working directory not found." : `Child process error: ${error.code ?? "unknown"}`));
	});
	const done = new Promise<number | string>((resolve, reject) => {
		child.once("close", (code, termination) => {
			closed = true;
			clearTimeout(deadline);
			clearTimeout(drain);
			signal.removeEventListener("abort", abort);
			process.removeListener("exit", kill);
			if (failure) reject(failure);
			else resolve(termination ?? code!);
		});
	});
	if (signal.aborted) abort();
	return { done, stop, started: () => clearTimeout(deadline), get stopped() { return !!failure; } };
}

async function runCommand([file, ...args]: string[], cwd: string, env: NodeJS.ProcessEnv, signal: AbortSignal) {
	const child = spawn(file, args, { ...childOptions, cwd, env, stdio: ["ignore", "pipe", "pipe"] });
	const task = watchChild(child, signal, 15_000, "Launch command timed out after 15 seconds.");
	const chunks: Buffer[] = [];
	for (const stream of ["stdout", "stderr"] as const) {
		let bytes = 0;
		child[stream].on("data", (chunk: Buffer) => {
			bytes += chunk.length;
			if (bytes > 256 * 1024) task.stop(new Error(`Launch command ${stream} maxBuffer length exceeded.`));
			else if (stream === "stdout") chunks.push(chunk);
		});
	}
	const code = await task.done;
	if (code !== 0) throw new Error(`Launch command failed (exit code ${code}).`);
	return Buffer.concat(chunks).toString("utf8");
}

export async function launchOptions(command: string[] | undefined, model: string, thinking: string, cwd: string, signal: AbortSignal):
	Promise<{ args: string[]; env: NodeJS.ProcessEnv }> {
	signal.throwIfAborted();
	const env = workerEnvironment();
	if (command === undefined) return { args: ["--no-extensions"], env };
	if (!validateLaunchCommand(command)) throw new Error("Invalid launchArgsCommand.");
	const stdout = await runCommand(command, cwd, {
		...env, PI_CHILD_MODEL: model, PI_CHILD_THINKING: thinking, PI_PACKAGE_DIR: resolve(getPackageDir()),
	}, signal);
	signal.throwIfAborted();
	const plan = parsePlan(stdout);
	// Windows treats environment names case-insensitively; remove inherited
	// spellings of keys that the launch plan replaces.
	if (windows) {
		const overrides = new Set(Object.keys(plan.env).map(key => key.toUpperCase()));
		for (const key of Object.keys(env)) if (overrides.has(key.toUpperCase())) delete env[key];
	}
	return { args: plan.args, env: { ...env, ...plan.env } };
}

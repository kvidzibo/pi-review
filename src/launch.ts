import { spawn } from "node:child_process";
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

function runCommand([file, ...args]: string[], cwd: string, env: NodeJS.ProcessEnv, signal: AbortSignal): Promise<string> {
	return new Promise((done, reject) => {
		const child = spawn(file, args, { cwd, env, detached: !windows, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
		const maxBuffer = 256 * 1024;
		const chunks: Buffer[] = [];
		let outputBytes = 0, diagnosticBytes = 0, settled = false;
		let drain: NodeJS.Timeout | undefined;
		const timeout = setTimeout(() => fail("timed out after 15 seconds"), 15_000);
		function stop() {
			if (child.pid) {
				try {
					if (windows) child.kill("SIGKILL");
					else process.kill(-child.pid, "SIGKILL");
				} catch (error) {
					if ((error as NodeJS.ErrnoException).code !== "ESRCH") child.kill("SIGKILL");
				}
			}
		}
		function finish() {
			if (settled) return false;
			settled = true;
			clearTimeout(timeout);
			clearTimeout(drain);
			signal.removeEventListener("abort", abort);
			process.removeListener("exit", stop);
			return true;
		}
		function abort() {
			if (!finish()) return;
			stop();
			child.stdout.destroy();
			child.stderr.destroy();
			reject(signal.reason);
		}
		function fail(reason: string) {
			if (!finish()) return;
			stop();
			child.stdout.destroy();
			child.stderr.destroy();
			// Do not echo helper output: diagnostics can include credentials.
			reject(new Error(`Launch command failed (${reason}).`));
		}
		child.stdout.on("data", (chunk: Buffer) => {
			outputBytes += chunk.length;
			if (outputBytes > maxBuffer) fail("stdout maxBuffer length exceeded");
			else chunks.push(chunk);
		});
		child.stderr.on("data", (chunk: Buffer) => {
			diagnosticBytes += chunk.length;
			if (diagnosticBytes > maxBuffer) fail("stderr maxBuffer length exceeded");
		});
		child.once("error", (error: NodeJS.ErrnoException) => {
			fail(error.code === "ENOENT" ? "executable or working directory not found" : error.code ?? "could not start");
		});
		child.once("exit", () => {
			if (!settled) drain = setTimeout(() => fail("output streams did not close"), 1_000);
		});
		child.once("close", (code, termination) => {
			if (code !== 0) fail(termination ?? `exit code ${code}`);
			else if (finish()) done(Buffer.concat(chunks, outputBytes).toString("utf8"));
		});
		process.once("exit", stop);
		signal.addEventListener("abort", abort, { once: true });
		if (signal.aborted) abort();
	});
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

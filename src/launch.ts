import type { ChildProcess } from "node:child_process";
import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { aborted } from "node:util";
import { getAgentDir, getPackageDir, type EventBus } from "@earendil-works/pi-coding-agent";
import { modelName, type ModelRef } from "./models.ts";

const role = "pi-review";

// Pi Context replies synchronously with a promise. No reply means the
// integration is absent, whereas a rejected promise must not be ignored.
export function contextRequest<T>(events: EventBus | undefined, channel: string, data: object) {
	let pending: Promise<T> | undefined;
	events?.emit(channel, { role, ...data, reply(result: Promise<T>) { pending = result; } });
	return pending;
}

interface Preset {
	fingerprint: string;
	extensions?: string[];
	reviewMethodology?: "replace";
}

// Pi discovery can return a symlink while a mapping names its target.
function real(path: string) {
	try { return realpathSync(path); } catch { return path; }
}

export async function launchOptions(events: EventBus, model: ModelRef, cwd: string, signal: AbortSignal, providerExtensions?: string[]) {
	signal.throwIfAborted();
	const env = { ...process.env };
	const deadline = AbortSignal.any([signal, AbortSignal.timeout(15_000)]);
	async function lookup(mappings?: string[]) {
		const request = contextRequest<Preset | undefined>(events, "pi-context:launch-v1", { model: modelName(model), cwd, providerExtensions: mappings });
		if (!request) return;
		const plan = await Promise.race([request, aborted(deadline, env)]);
		deadline.throwIfAborted();
		return plan;
	}
	// Never let a parent role, preset or session directory identify this review.
	for (const key of Object.keys(env)) {
		if (/^PI_(?:CHILD_|.*_(?:ROLE|FINGERPRINT)$|REVIEW_WORKER|REVIEW_WRAPPER_ACTIVE$|DELEGATE_CHILD$|SUBAGENT_DEPTH$)/i.test(key)
			|| /^PI_(?:CODING_AGENT_(?:SESSION_)?DIR|PACKAGE_DIR)$/i.test(key)) delete env[key];
	}
	env.PI_CODING_AGENT_DIR = resolve(getAgentDir());
	if (process.env.PI_PACKAGE_DIR) env.PI_PACKAGE_DIR = resolve(getPackageDir());
	const preset = await lookup();
	const replaceMethodology = preset?.reviewMethodology === "replace";
	if (preset === undefined) return { args: ["--no-extensions"], env, replaceMethodology };
	if (typeof preset?.fingerprint !== "string" || !preset.fingerprint) throw new Error("Missing pi-context preset fingerprint.");
	// pi-context rejects provider mappings on Default. Ask it to authorize
	// missing paths only for a filtered preset, never enable paths ourselves.
	env.PI_CONTEXT_ROLE = role;
	env.PI_CONTEXT_FINGERPRINT = preset.fingerprint;
	if (!preset.extensions) return { args: [], env, replaceMethodology };
	let extensions = preset.extensions;
	const prefix = model.provider + "=";
	const loaded = providerExtensions?.length ? extensions.map(real) : [];
	const missing = providerExtensions?.filter(entry => entry.startsWith(prefix) && !loaded.includes(real(entry.slice(prefix.length))));
	if (missing?.length) {
		const filtered = await lookup(missing);
		if (!filtered?.extensions || filtered.fingerprint !== preset.fingerprint || filtered.reviewMethodology !== preset.reviewMethodology) {
			throw new Error("pi-context preset changed during launch.");
		}
		extensions = filtered.extensions;
	}
	return { args: ["--no-extensions", ...extensions.flatMap(path => ["-e", path])], env, replaceMethodology };
}

// Kill the worker's POSIX process group if a descendant keeps its pipes open.
export function watchWorker(child: ChildProcess, signal: AbortSignal) {
	let failure: Error | undefined, drain: NodeJS.Timeout | undefined, closed = false;
	const deadline = setTimeout(() => stop(new Error("Pi review worker startup timed out.")), 30_000);
	function kill() {
		if (!child.pid) return;
		if (process.platform === "win32") { child.kill("SIGKILL"); return; }
		try { process.kill(-child.pid, "SIGKILL"); }
		catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") child.kill("SIGKILL"); }
	}
	function stop(error: Error) {
		if (closed || failure) return;
		failure = error;
		kill();
		child.stderr?.destroy();
	}
	const abort = () => stop(signal.reason);
	process.once("exit", kill);
	signal.addEventListener("abort", abort, { once: true });
	child.once("exit", () => {
		drain = setTimeout(() => stop(new Error("Child output streams did not close.")), 1_000);
	});
	// Avoid including spawn arguments in diagnostics.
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

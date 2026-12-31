import type { ChildProcess } from "node:child_process";
import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { aborted, isDeepStrictEqual } from "node:util";
import { getAgentDir, getPackageDir, type EventBus } from "@earendil-works/pi-coding-agent";
import { modelName, type ModelRef } from "./models.ts";

// Pi Context replies synchronously with a promise. No reply means the
// integration is absent, whereas a rejected promise must not be ignored.
export function contextRequest<T>(events: EventBus | undefined, channel: string, data: object) {
	const replies: Promise<T>[] = [];
	events?.emit(channel, { ...data, reply(result: Promise<T>) { replies.push(result); } });
	if (replies.length > 1) {
		void Promise.allSettled(replies);
		return Promise.reject(new Error(`Multiple Pi Context replies on ${channel}.`));
	}
	return replies.at(0);
}

interface Preset {
	launchExtensions?: "providers";
	tags?: string[];
	ruleIds?: string[];
	fingerprint: string;
	extensions?: string[];
}

// Pi discovery can return a symlink while a mapping names its target.
function real(path: string) {
	try { return realpathSync(path); } catch { return path; }
}

export async function launchOptions(events: EventBus, model: ModelRef, cwd: string, signal: AbortSignal, providerExtensions?: string[], name = "Default") {
	signal.throwIfAborted();
	const env = { ...process.env };
	const deadline = AbortSignal.any([signal, AbortSignal.timeout(15_000)]);
	async function wait<T>(request: Promise<T> | undefined) {
		if (!request) return;
		const result = await Promise.race([request, aborted(deadline, env)]);
		deadline.throwIfAborted();
		return result;
	}
	const named = name !== "Default";
	const launch = (providerExtensions?: string[]) => contextRequest<Preset | undefined>(events, "pi-context:launch-v2",
		{ preset: name, model: modelName(model), cwd, providerExtensions });
	const preset = await wait(launch());
	if (named && preset === undefined) throw new Error(`Cannot load pi-context preset "${name}". Check the name and enable Pi Context 0.36.0+.`);
	// Never let a parent role, preset or session directory identify this review.
	for (const key of Object.keys(env)) {
		if (/^PI_(?:CONTEXT_PRESET$|CHILD_|.*_(?:ROLE|FINGERPRINT)$|REVIEW_WORKER|REVIEW_WRAPPER_ACTIVE$|DELEGATE_CHILD$|SUBAGENT_DEPTH$)/i.test(key)
			|| /^PI_(?:CODING_AGENT_(?:SESSION_)?DIR|PACKAGE_DIR)$/i.test(key)) delete env[key];
	}
	env.PI_CODING_AGENT_DIR = resolve(getAgentDir());
	if (process.env.PI_PACKAGE_DIR) env.PI_PACKAGE_DIR = resolve(getPackageDir());
	// Claude Code defaults to a 1-hour cache, which costs more to write. Reviews never pause long enough to need it.
	if (process.env.CLAUDE_CODE_PROMPT_CACHE_TTL === undefined) env.CLAUDE_CODE_PROMPT_CACHE_TTL = "5m"; // Any casing on Windows.
	if (preset === undefined) return { args: ["--no-extensions"], env, replaceMethodology: false };
	if (typeof preset?.fingerprint !== "string" || !preset.fingerprint) throw new Error("Missing pi-context preset fingerprint.");
	const replaceMethodology = named && preset.launchExtensions === "providers" && Array.isArray(preset.extensions)
		&& Array.isArray(preset.tags) && preset.tags.includes("replace-review-methodology")
		&& Array.isArray(preset.ruleIds) && preset.ruleIds.some(id => id.startsWith("reviewer/"));
	// pi-context rejects provider mappings on Default. Ask it to authorize
	// missing paths only for a filtered preset, never enable paths ourselves.
	env.PI_CONTEXT_PRESET = name;
	env.PI_CONTEXT_FINGERPRINT = preset.fingerprint;
	if (!preset.extensions) return { args: [], env, replaceMethodology };
	let extensions = preset.extensions;
	const prefix = model.provider + "=";
	const loaded = providerExtensions?.length ? extensions.map(real) : [];
	const missing = providerExtensions?.filter(entry => entry.startsWith(prefix) && !loaded.includes(real(entry.slice(prefix.length))));
	if (missing?.length) {
		const filtered = await wait(launch(missing));
		if (!filtered?.extensions || filtered.fingerprint !== preset.fingerprint
			|| filtered.launchExtensions !== preset.launchExtensions || !isDeepStrictEqual(filtered.tags, preset.tags)
			|| !isDeepStrictEqual(filtered.ruleIds, preset.ruleIds)) {
			throw new Error("pi-context preset changed during launch.");
		}
		extensions = filtered.extensions;
	}
	return { args: ["--no-extensions", ...extensions.flatMap(path => ["-e", path])], env, replaceMethodology };
}

export class ReviewTimeout extends Error {}

// Kill the worker's POSIX process group if a descendant keeps its pipes open.
export function watchWorker(child: ChildProcess, signal: AbortSignal, minutes: number) {
	let failure: Error | undefined, drain: NodeJS.Timeout | undefined, closed = false;
	const deadline = setTimeout(() => stop(new Error("Pi review worker startup timed out.")), 30_000);
	let limit = setTimeout(() => stop(new ReviewTimeout(`Review reached the ${minutes}-minute limit.`)), minutes * 60_000);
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
	// The report is in. The time limit, cancellation or quitting Pi must not cut off the worker's own shutdown now.
	function release() {
		if (closed) return;
		clearTimeout(limit);
		signal.removeEventListener("abort", abort);
		process.removeListener("exit", kill);
		limit = setTimeout(() => stop(new Error("Still running 10 seconds after the report.")), 10_000);
	}
	process.once("exit", kill);
	signal.addEventListener("abort", abort, { once: true });
	// Avoid including spawn arguments in diagnostics.
	child.on("error", (error: NodeJS.ErrnoException) => {
		stop(new Error(error.code === "ENOENT" ? "Executable or working directory not found." : `Child process error: ${error.code ?? "unknown"}`));
	});
	const done = new Promise<number | string>((resolve, reject) => {
		function finish(code: number | null, termination: NodeJS.Signals | null) {
			closed = true;
			clearTimeout(deadline);
			clearTimeout(limit);
			clearTimeout(drain);
			signal.removeEventListener("abort", abort);
			process.removeListener("exit", kill);
			if (failure) reject(failure);
			else resolve(termination ?? code!);
		}
		child.once("close", finish);
		child.once("exit", (code, termination) => {
			// After a parent-side IPC disconnect Node can emit exit but never close.
			drain = setTimeout(() => {
				stop(new Error("Child output streams did not close."));
				child.off("close", finish);
				finish(code, termination);
			}, 1_000);
		});
	});
	if (signal.aborted) abort();
	return { done, stop, release, started: () => clearTimeout(deadline), get stopped() { return !!failure; } };
}

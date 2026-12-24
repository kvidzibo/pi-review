import type { ChildProcess } from "node:child_process";
import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { aborted, isDeepStrictEqual } from "node:util";
import { getAgentDir, getPackageDir, type EventBus, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { modelName, type ModelRef } from "./models.ts";

const role = "pi-review";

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

export function legacyAssignment(events: EventBus | undefined, ctx?: ExtensionContext, edit = false) {
	return contextRequest<string>(events, "pi-context:assignment-v1", { role, edit, ...(ctx && { ctx }) });
}

interface Preset {
	launchExtensions?: "providers";
	tags?: string[];
	ruleIds?: string[];
	fingerprint: string;
	extensions?: string[];
	reviewMethodology?: "replace";
}

// Pi discovery can return a symlink while a mapping names its target.
function real(path: string) {
	try { return realpathSync(path); } catch { return path; }
}

export async function launchOptions(events: EventBus, model: ModelRef, cwd: string, signal: AbortSignal, providerExtensions?: string[], contextPreset?: string) {
	signal.throwIfAborted();
	const env = { ...process.env };
	const deadline = AbortSignal.any([signal, AbortSignal.timeout(15_000)]);
	async function wait<T>(request: Promise<T> | undefined) {
		if (!request) return;
		const result = await Promise.race([request, aborted(deadline, env)]);
		deadline.throwIfAborted();
		return result;
	}
	const name = contextPreset ?? await wait(legacyAssignment(events)) ?? "Default";
	const named = name !== "Default";
	const params = { model: modelName(model), cwd };
	const launch = (legacy: boolean, providerExtensions?: string[]) => contextRequest<Preset | undefined>(events,
		legacy ? "pi-context:launch-v1" : "pi-context:launch-v2",
		{ ...(legacy ? { role } : { preset: name }), ...params, providerExtensions });
	const request = launch(false);
	// Only an unanswered event means v2 is absent. Never retry an explicit
	// selection through a role, even when the selection is Default.
	const legacy = !request && contextPreset === undefined;
	const preset = await wait(legacy ? launch(true) : request);
	if (named && preset === undefined) throw new Error(`Cannot load pi-context preset "${name}". Check the name and enable Pi Context 0.36.0+.`);
	// Never let a parent role, preset or session directory identify this review.
	for (const key of Object.keys(env)) {
		if (/^PI_(?:CONTEXT_PRESET$|CHILD_|.*_(?:ROLE|FINGERPRINT)$|REVIEW_WORKER|REVIEW_WRAPPER_ACTIVE$|DELEGATE_CHILD$|SUBAGENT_DEPTH$)/i.test(key)
			|| /^PI_(?:CODING_AGENT_(?:SESSION_)?DIR|PACKAGE_DIR)$/i.test(key)) delete env[key];
	}
	env.PI_CODING_AGENT_DIR = resolve(getAgentDir());
	if (process.env.PI_PACKAGE_DIR) env.PI_PACKAGE_DIR = resolve(getPackageDir());
	if (preset === undefined) return { args: ["--no-extensions"], env, replaceMethodology: false };
	if (typeof preset?.fingerprint !== "string" || !preset.fingerprint) throw new Error("Missing pi-context preset fingerprint.");
	const replaceMethodology = legacy ? preset.reviewMethodology === "replace"
		: named && preset.launchExtensions === "providers" && Array.isArray(preset.extensions)
			&& Array.isArray(preset.tags) && preset.tags.includes("replace-review-methodology")
			&& Array.isArray(preset.ruleIds) && preset.ruleIds.some(id => id.startsWith("reviewer/"));
	// pi-context rejects provider mappings on Default. Ask it to authorize
	// missing paths only for a filtered preset, never enable paths ourselves.
	if (legacy) env.PI_CONTEXT_ROLE = role;
	else env.PI_CONTEXT_PRESET = name;
	env.PI_CONTEXT_FINGERPRINT = preset.fingerprint;
	if (!preset.extensions) return { args: [], env, replaceMethodology };
	let extensions = preset.extensions;
	const prefix = model.provider + "=";
	const loaded = providerExtensions?.length ? extensions.map(real) : [];
	const missing = providerExtensions?.filter(entry => entry.startsWith(prefix) && !loaded.includes(real(entry.slice(prefix.length))));
	if (missing?.length) {
		const filtered = await wait(launch(legacy, missing));
		if (!filtered?.extensions || filtered.fingerprint !== preset.fingerprint || filtered.reviewMethodology !== preset.reviewMethodology
			|| filtered.launchExtensions !== preset.launchExtensions || !isDeepStrictEqual(filtered.tags, preset.tags)
			|| !isDeepStrictEqual(filtered.ruleIds, preset.ruleIds)) {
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

import { randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, rmdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { disposition, findingCount } from "./findings.ts";
import { result, text, legacyValidation, type Result, type Run } from "./schema.ts";

const { report: _report, ...fields } = result.properties;
const historySchema = Type.Object({ version: Type.Literal(1), runs: Type.Array(Type.Object({
	reportFailed: Type.Optional(Type.Boolean()), advisoryIds: Type.Optional(Type.Array(text(64))),
	...fields, interruptedFindings: Type.Optional(fields.findings), branch: Type.String(), target: Type.String(), tip: Type.String(), cycle: Type.Integer(),
	requirements: Type.String(), validation: Type.Optional(legacyValidation),
	mergeBase: Type.String(), partial: Type.Boolean(), durationMs: Type.Number(), thinking: Type.String(),
	focus: Type.Optional(Type.Array(Type.String())), // Legacy review hints, retained only in saved history.
	manualLimits: Type.Optional(Type.Array(Type.String())), // Legacy host exclusions, retained only in saved history.
})) });
export function history(dir: string): Run[] {
	const path = join(dir, "history.json");
	if (!existsSync(path)) return [];
	if (!lstatSync(path).isFile()) throw new Error("Expected a regular history file.");
	const data = JSON.parse(readFileSync(path, "utf8"));
	if (!Value.Check(historySchema, data)) throw new Error("Invalid pi-review history; refusing to overwrite it.");
	for (const run of data.runs) {
		const advisory = new Set(run.advisoryIds);
		delete run.advisoryIds;
		for (const item of [...run.findings, ...(run.interruptedFindings ?? [])]) {
			item.disposition ??= advisory.has(item.id) ? "advisory" : "blocking";
		}
	}
	return data.runs as Run[];
}

export function atomic(path: string, content: string) {
	const tmp = `${path}.${randomUUID()}.tmp`;
	try {
		writeFileSync(tmp, content, { flag: "wx", mode: 0o600 });
		renameSync(tmp, path);
	} finally { rmSync(tmp, { force: true }); }
}

export async function locked<T>(dir: string, operation: (runs: Run[]) => Promise<T>) {
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	if (!lstatSync(dir).isDirectory()) throw new Error("Expected a regular pi-review directory.");
	const lock = join(dir, ".lock");
	try { mkdirSync(lock, { mode: 0o700 }); }
	catch (error) {
		if ((error as NodeJS.ErrnoException).code === "EEXIST") throw new Error(`Review already active or stale lock: ${lock}`);
		throw error;
	}
	try { return await operation(history(dir)); }
	finally { rmdirSync(lock); }
}

// Open sessions on v1 accept extra run fields but reject extra finding fields.
function storedRun(run: Run) {
	const advisoryIds: string[] = [];
	function encode({ disposition, ...item }: Run["findings"][number]) {
		if (disposition === "advisory") advisoryIds.push(item.id);
		return item;
	}
	const interruptedFindings = run.interruptedFindings?.map(encode);
	const findings = run.findings.map(encode);
	return { ...run, findings, interruptedFindings, advisoryIds: advisoryIds.length ? advisoryIds : undefined };
}

export function save(dir: string, runs: Run[]) {
	const data = { version: 1, runs };
	if (!Value.Check(historySchema, data)) throw new Error("Cannot persist invalid review data.");
	atomic(join(dir, "history.json"), JSON.stringify({ ...data, runs: runs.map(storedRun) }, null, 2) + "\n");
}

export function plain(str: string) {
	return str.replace(/[\p{Cc}\u202a-\u202e\u2066-\u2069]/gu, " ").trim();
}
function escape(str: string) {
	return plain(str).replace(/[&<>`*_{}\[\]()#!|~$@\\]/g, char => `&#${char.codePointAt(0)};`);
}
export function reviewAction(r: Omit<Result, "report">) {
	if (r.blocked) return r.rereview ? "Re-review after fixes and unblocking" : "Blocked · resolve before retrying";
	if (!r.rereview) return "";
	return r.outcome === "changes_required" && !r.limits.length ? "Re-review after fixes" : "Re-review required";
}
export function describe(run: Run) {
	const action = reviewAction(run);
	return `Round ${run.round} · ${run.scope} · ${run.head.slice(0, 10)} · ${run.status} · ${run.outcome} · ${findingCount(run.findings)}${action ? ` · ${action}` : ""}`;
}
export function render(runs: Run[]) {
	return runs.slice().reverse().map(run => {
		const lines = [`### ${escape(describe(run))}`, `${escape(run.model)} · ${escape(run.thinking)} · ${Math.round(run.durationMs / 1000)}s`,
			`Diff: ${escape(run.base)}…${escape(run.head)}`, escape(run.summary)];
		if (run.fallback) lines.push(`Fallback from ${escape(run.fallback.from)}: ${escape(run.fallback.reason)}`);
		for (const item of run.findings) {
			const location = item.file ? ` — ${escape(item.file)}${item.line ? `:${item.line}` : ""}` : "";
			lines.push(`**${escape(item.id)} · ${disposition(item)} · ${escape(item.severity)}** ${escape(item.title)}${location}`, escape(item.evidence));
			if (item.resolution) lines.push(`Resolution: ${escape(item.resolution)}`);
		}
		if (run.validation?.length) {
			lines.push("**Parent validation**", ...run.validation.map(v => `${escape(v.check)}: ${v.result} ${escape(v.details ?? "")}`));
		}
		for (const limit of run.limits) lines.push(`**Limit:** ${escape(limit)}`);
		return lines.join("\n\n");
	}).join("\n\n---\n\n") + "\n";
}
export function reportPath(dir: string) {
	return join(dir, "comment.md");
}
export function writeReport(dir: string, runs: Run[]) {
	const path = reportPath(dir);
	atomic(path, render(runs.filter(r => r.cycle === runs.at(-1)?.cycle)));
	return path;
}

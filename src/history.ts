import { randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, rmdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { disposition, findingCount, isBlocking } from "./findings.ts";
import { cardResult, legacyValidation, type Result, type Run } from "./schema.ts";

const { report: _report, diffSize: _diffSize, files: _files, cwd: _cwd, ...fields } = cardResult.properties;
const advisoryList = Type.Optional(Type.Array(Type.Object({
	...fields.findings.items.properties, disposition: Type.Literal("advisory"),
}, { additionalProperties: false })));
const historySchema = Type.Object({ version: Type.Literal(1), runs: Type.Array(Type.Object({
	reportFailed: Type.Optional(Type.Boolean()), scopeSummary: Type.Optional(Type.String()),
	advisories: advisoryList, interruptedAdvisories: advisoryList,
	...fields, interruptedFindings: Type.Optional(fields.findings), branch: Type.String(), target: Type.String(), tip: Type.String(), cycle: Type.Integer(),
	requirements: Type.String(), validation: Type.Optional(legacyValidation),
	mergeBase: Type.String(), partial: Type.Boolean(), durationMs: Type.Number(), thinking: Type.String(),
	focus: Type.Optional(Type.Array(Type.String())), // Legacy review hints, retained only in saved history.
	manualLimits: Type.Optional(Type.Array(Type.String())), // Legacy host exclusions, retained only in saved history.
})) });

function restoreFindings(findings: Run["findings"], advisories?: Run["findings"]) {
	for (const item of findings) item.disposition ??= "blocking";
	if (!advisories?.length) return findings;
	// IDs are assigned in logging order, including across a fallback.
	const sequence = (id: string) => Number(id.split("-F").at(-1));
	return findings.concat(advisories).sort((a, b) => sequence(a.id) - sequence(b.id));
}

export function history(dir: string): Run[] {
	const path = join(dir, "history.json");
	if (!existsSync(path)) return [];
	if (!lstatSync(path).isFile()) throw new Error("Expected a regular history file.");
	const data = JSON.parse(readFileSync(path, "utf8"));
	if (!Value.Check(historySchema, data)) throw new Error("Invalid pi-review history; refusing to overwrite it.");
	return data.runs.map(({ advisories, interruptedAdvisories, scopeSummary, ...run }) => {
		run.summary = scopeSummary ?? run.summary;
		run.findings = restoreFindings(run.findings, advisories);
		if (run.interruptedFindings || interruptedAdvisories) run.interruptedFindings = restoreFindings(run.interruptedFindings ?? [], interruptedAdvisories);
		return run;
	});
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

// Open v1 sessions reject extra finding fields and recheck every item in
// findings as a defect. Keep suggestions separate, with a readable fallback
// for old sessions regenerating comment.md from the shared history.
function storedRun(run: Run) {
	const defects = (items: Run["findings"]) => items.filter(isBlocking).map(({ disposition, ...item }) => item);
	const advice = (items: Run["findings"]) => items.filter(item => !isBlocking(item));
	const advisories = advice(run.findings);
	const interruptedAdvisories = run.interruptedFindings && advice(run.interruptedFindings);
	return {
		...run, findings: defects(run.findings), interruptedFindings: run.interruptedFindings && defects(run.interruptedFindings),
		...(interruptedAdvisories?.length && { interruptedAdvisories }),
		...(advisories.length && {
			advisories, scopeSummary: run.summary,
			summary: [run.summary, ...advisories.map(f => {
				const location = f.file ? ` — ${f.file}${f.line ? `:${f.line}` : ""}` : "";
				const resolution = f.resolution ? ` · Resolution: ${f.resolution}` : "";
				return `Advisory ${f.id} (${f.severity}): ${f.title}${location} · ${f.evidence}${resolution}`;
			})].join(" · "),
		}),
	};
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
		for (const warning of run.warnings ?? []) lines.push(`**Warning:** ${escape(warning)}`);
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

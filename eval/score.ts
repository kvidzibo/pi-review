import type { Issue, Result } from "../src/schema.ts";
import { isBlocking } from "../src/findings.ts";

type Severity = Issue["severity"];
/** One checked answer about a pinned commit. */
export interface Label {
	id: string;
	/** real: a defect the review should block on. false: not a defect. arguable: either answer is fine, so it isn't scored. */
	verdict: "real" | "false" | "arguable";
	/** The defect this case exists for. */
	target?: boolean;
	/** Severities the code supports. Required for real defects. */
	severity?: Severity[];
	/** Case-insensitive pattern for the finding's title or evidence. */
	match: string;
	/** Why the verdict holds, from the code rather than the agent's reply. */
	why: string;
}
export interface Case {
	id: string;
	/** Git URL or path containing every commit below. */
	repo: string;
	base: string;
	head: string;
	why: string;
	requirements?: string;
	/** List price in USD of the original review or a pilot, for the estimate before a run. */
	usd: number;
	/** The correct result is blocked. */
	blocked?: boolean;
	/** Earlier rounds, given to the reviewer as they were in the original session. */
	previous?: { head: string; findings: Issue[]; limits?: string[] }[];
	labels: Label[];
}
export interface Attempt {
	case: string;
	/** Fingerprint of what the reviewer was given. */
	inputs?: string;
	result?: Pick<Result, "status" | "outcome" | "findings" | "limits" | "blocked" | "summary" | "sessionId"> & Partial<Pick<Result, "scope">>;
	error?: string;
	usd?: number;
	durationMs?: number;
	toolCalls?: number;
	/** pi-context preset the reviewer ran with. */
	preset?: string;
}

/** Find mistakes in the answers before paying for reviews. */
export function checkCases(cases: Case[]) {
	const unique = (ids: string[], where: string) => {
		const repeated = ids.find((id, i) => ids.indexOf(id) !== i);
		if (repeated) throw new Error(`${where} has two entries named ${repeated}.`);
	};
	unique(cases.map(item => item.id), "The eval");
	for (const { id, labels } of cases) {
		unique(labels.map(label => label.id), id);
		for (const label of labels) {
			if (!label.match) throw new Error(`${id}: ${label.id} needs a match pattern.`); // An empty one matches everything.
			new RegExp(label.match, "is");
			if (label.verdict === "real" && !label.severity?.length) throw new Error(`${id}: ${label.id} needs a severity.`);
		}
	}
}

/** One label per finding, so a broad finding can't earn several defects. The title says what it is about; evidence often mentions others. */
export function matching({ title, evidence }: Pick<Issue, "title" | "evidence">, labels: Label[]) {
	const first = (text: string) => labels.find(label => new RegExp(label.match, "is").test(text));
	return first(title) ?? first(evidence);
}

export function scoreAttempt({ labels, blocked = false }: Case, { result }: Attempt) {
	const real = labels.filter(label => label.verdict === "real");
	const found = new Map<string, boolean>();
	const wrong: string[] = [], unlabelled: string[] = [];
	for (const finding of result?.findings.filter(isBlocking) ?? []) {
		const label = matching(finding, labels);
		if (!label) unlabelled.push(`${finding.severity}: ${finding.title}`);
		else if (label.verdict === "false") wrong.push(finding.title);
		// A repeated defect counts once, with its first severity.
		else if (label.verdict === "real" && !found.has(label.id)) found.set(label.id, label.severity!.includes(finding.severity));
	}
	return {
		completed: result?.status === "completed",
		found: [...found.keys()], real: real.length,
		targets: real.filter(label => label.target && found.has(label.id)).length, allTargets: real.filter(label => label.target).length,
		severity: [...found.values()].filter(Boolean).length,
		wrong, unlabelled, blocked: !!result?.blocked === blocked,
	};
}

export function score(cases: Case[], attempts: Attempt[]) {
	return cases.flatMap(item => {
		const own = attempts.filter(attempt => attempt.case === item.id);
		if (!own.length) return [];
		// A failed review says nothing about accuracy. Report it separately instead of scoring it as a miss.
		const scores = own.map(attempt => scoreAttempt(item, attempt)).filter(s => s.completed);
		const sum = (pick: (s: typeof scores[number]) => number) => scores.reduce((total, s) => total + pick(s), 0);
		return [{
			id: item.id, runs: scores.length, failed: own.length - scores.length,
			targets: sum(s => s.targets), allTargets: sum(s => s.allTargets),
			found: sum(s => s.found.length), real: sum(s => s.real), severity: sum(s => s.severity),
			wrong: sum(s => s.wrong.length), unlabelled: sum(s => s.unlabelled.length),
			blocked: sum(s => Number(s.blocked)),
			usd: own.reduce((total, a) => total + (a.usd ?? 0), 0), unpriced: own.filter(a => a.usd === undefined).length,
			seconds: own.reduce((total, a) => total + (a.durationMs ?? 0), 0) / 1000,
			unlabelledTitles: [...new Set(scores.flatMap(s => s.unlabelled))],
		}];
	});
}
export type Row = ReturnType<typeof score>[number];

export function table(rows: Row[]) {
	const keys = ["runs", "failed", "targets", "allTargets", "found", "real", "severity", "wrong", "unlabelled", "blocked", "usd", "unpriced", "seconds"] as const;
	const total = { ...rows[0], id: "TOTAL" };
	for (const key of keys) total[key] = rows.reduce((sum, row) => sum + row[key], 0);
	const of = (part: number, whole: number) => whole ? `${part}/${whole}` : "–";
	const cells = [["case", "runs", "failed", "target", "all real", "severity ok", "false blockers", "unlabelled", "blocked ok", "USD/run", "s/run"],
		...[...rows, total].map(r => {
			const runs = r.runs + r.failed, priced = runs - r.unpriced;
			return [r.id, `${r.runs}`, `${r.failed}`, of(r.targets, r.allTargets), of(r.found, r.real), of(r.severity, r.found),
				`${r.wrong}`, `${r.unlabelled}`, of(r.blocked, r.runs), priced ? (r.usd / priced).toFixed(2) : "?", (r.seconds / runs).toFixed(0)];
		})];
	const widths = cells[0].map((_, i) => Math.max(...cells.map(row => row[i].length)));
	return cells.map(row => row.map((cell, i) => i ? cell.padStart(widths[i]) : cell.padEnd(widths[i])).join("  ").trimEnd()).join("\n");
}

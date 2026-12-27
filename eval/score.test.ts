import test from "node:test";
import assert from "node:assert/strict";
import { matching, score, scoreAttempt, table, type Attempt, type Case, type Label } from "./score.ts";

const labels: Label[] = [
	{ id: "lock", verdict: "real", target: true, severity: ["low", "medium"], match: "lock", why: "" },
	{ id: "leak", verdict: "real", severity: ["medium"], match: "leak", why: "" },
	{ id: "design", verdict: "false", match: "background", why: "" },
	{ id: "slow", verdict: "arguable", match: "slow", why: "" },
];
const item: Case = { id: "a", repo: "", base: "", head: "", why: "", usd: 0, labels };
const finding = (title: string, severity = "medium", disposition = "blocking", evidence = "x") => ({ title, severity, disposition, evidence, id: "R1-F1" });
const attempt = (findings: object[], extra = {}) => ({ case: "a", usd: 1, durationMs: 2000,
	result: { status: "completed", outcome: "changes_required", findings, limits: [], summary: "", ...extra } }) as Attempt;

test("counts each real defect once and separates false, arguable and unlabelled blockers", () => {
	const s = scoreAttempt(item, attempt([finding("Stale LOCK", "high"), finding("Lock again"), finding("Skips in background"),
		finding("Slow scan"), finding("Something new"), finding("A leak", "medium", "advisory")]));
	assert.deepEqual(s, { completed: true, found: ["lock"], real: 2, targets: 1, allTargets: 1, severity: 0,
		wrong: ["Skips in background"], unlabelled: ["medium: Something new"], blocked: true });
});

test("prefers labels named in the title over ones mentioned in the evidence", () => {
	const ids = (title: string, evidence: string) => matching({ title, evidence }, labels).map(label => label.id);
	assert.deepEqual(ids("A leak", "while holding the lock"), ["leak"]);
	assert.deepEqual(ids("Lock leak", ""), ["lock", "leak"]);
	assert.deepEqual(ids("Bad state", "leak after lock"), ["lock"]);
	assert.deepEqual(ids("Bad state", ""), []);
});

test("scores the blocked result and keeps failed reviews out of accuracy", () => {
	assert.equal(scoreAttempt({ ...item, blocked: true }, attempt([])).blocked, false);
	assert.equal(scoreAttempt({ ...item, blocked: true }, attempt([], { blocked: true })).blocked, true);
	const rows = score([item, { ...item, id: "unused" }], [attempt([finding("Lock")]), { case: "a", error: "boom" }, attempt([], { status: "failed" })]);
	assert.equal(rows.length, 1);
	const { runs, failed, targets, allTargets, found, real, usd, unpriced } = rows[0];
	assert.deepEqual({ runs, failed, targets, allTargets, found, real, usd, unpriced },
		{ runs: 1, failed: 2, targets: 1, allTargets: 1, found: 1, real: 2, usd: 2, unpriced: 1 });
	assert.match(table(rows), /TOTAL +1 +2 +1\/1 +1\/2 +1\/1 +0 +0 +1\/1 +1\.00/);
});

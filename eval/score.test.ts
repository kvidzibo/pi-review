import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import type { Issue } from "../src/schema.ts";
import { checkCases, matching, score, scoreAttempt, table, type Attempt, type Case, type Label } from "./score.ts";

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
	const ids = (title: string, evidence: string) => matching({ title, evidence }, labels)?.id;
	assert.equal(ids("A leak", "while holding the lock"), "leak");
	assert.equal(ids("Leak while locked", ""), "lock", "one label per finding, in listed order");
	assert.equal(ids("Bad state", "leak"), "leak");
	assert.equal(ids("Bad state", ""), undefined);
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

test("the pinned original findings match their own labels", () => {
	const cases: Case[] = JSON.parse(readFileSync(new URL("./cases.json", import.meta.url), "utf8"));
	checkCases(cases);
	// Later rounds carry the original findings of the earlier cases.
	const later = cases.find(item => item.id === "incomplete-empty-claim")!;
	const labelled = (id: string, findings: Pick<Issue, "title" | "evidence">[]) =>
		findings.map(finding => matching(finding, cases.find(item => item.id === id)!.labels)?.id);
	assert.deepEqual(labelled("missed-section-names", later.previous![0].findings),
		["failed-write-not-retried", "stale-lock-race", "last-part-removed", "project-text-leak", "forced-prompt", "interleaved-appends"]);
	assert.deepEqual(labelled("regression-claim-crash", later.previous![1].findings),
		["claim-crash", "section-names", "quoted-wrapper", "partial-save", "empty-first"]);
	// The first round's code has these defects too.
	assert.deepEqual(labelled("missed-section-names", [later.previous![1].findings[1], later.previous![1].findings[3]]), ["section-names", "partial-save"]);
	const titles = (...list: string[]) => list.map(title => ({ title, evidence: "" }));
	assert.deepEqual(labelled("incomplete-empty-claim", ["blocks all future writers", "blocks all future writes", "blocks all future appends"].map(effect =>
		({ title: "A crash during recovery " + effect, evidence: "An empty .claim left before writing the PID" }))), ["empty-claim", "empty-claim", "empty-claim"]);
	assert.deepEqual(labelled("requirement-existing-defects", titles("Tabs after list markers make the whole prompt ambiguous")), ["tab-columns"]);
	assert.deepEqual(labelled("requirement-existing-defects", titles("Normalization reinterprets a flush-left list fence closer as a new opener")), ["flush-left-closer"]);
	assert.deepEqual(labelled("regression-claim-crash", titles("PID reuse prevents stale-lock recovery", "A recycled PID prevents reclaiming the stale lock", "Disk quota failures duplicate events after a snapshot write fails")), ["pid-reuse", "pid-reuse", "partial-save"]);
	assert.deepEqual(labelled("regression-claim-crash", titles("PID reuse prevents recovery of an orphaned history lock", "A reused PID keeps a leftover lock alive", "A reused PID or leftover claim file can disable logging permanently")), ["pid-reuse", "pid-reuse", "claim-crash"]);
	assert.deepEqual(labelled("requirement-existing-defects", titles("Nested list-item fences render as individually selectable lines", "Nested list-item fences end up as selectable lines", "List-item fence does not end when its list item ends")), ["nested-fence", "nested-fence", "list-fence-end"]);
	assert.deepEqual(labelled("missed-section-names", titles("Concurrent stale-lock recovery can overwrite latest out of order", "Concurrent stale-lock recovery can overwrite latest in the wrong order", "Detect changes in the order of prompt sections")), ["stale-lock-race", "stale-lock-race", "part-order"]);
	assert.deepEqual(labelled("incomplete-empty-claim", titles("Claim cleanup races can reorder writes", "Forced prompts leak project file text without file metadata", "Later context-file additions can leak project instructions into the global log")), ["claim-race", "forced-without-metadata", "late-project-files"]);
	assert.deepEqual(labelled("incomplete-empty-claim", titles("An empty claim leaves a permanently stalled history lock")), ["empty-claim"]);
	assert.deepEqual(labelled("disputed-kitty-tab", [{ title: "Retrying an assigned open task leaves multiple copies", evidence: "Each retry creates more copies" }, ...titles("Allow non-handoff Kitty actions on assigned open tasks")]), ["retry-copies", "managed-task"]);
	assert.deepEqual(labelled("clean-selection-fallback", titles("Neighboring Kitty images prevent highlighting on the terminal's last row", "Selection fallback assumes the status is always the terminal's last row")), ["neighbour-image", "last-row"]);
	assert.deepEqual(labelled("incomplete-empty-claim", titles("Cleanup of leftover lock or claim files races with live writers")), ["claim-race"]);
	assert.deepEqual(labelled("clean-selection-fallback", [{ title: "Kitty images prevent selection on the terminal's last row", evidence: "Neighboring Kitty images prevent highlighting" }]), ["neighbour-image"]);
	assert.deepEqual(labelled("disputed-kitty-tab", [{ title: "Retrying actions on assigned open tasks duplicates work", evidence: "Each retry creates more copies" }]), ["retry-copies"]);
	assert.deepEqual(labelled("incomplete-empty-claim", ["PID reuse makes a dead writer appear alive", "The PID can be reused. A crash before writing the PID leaves an empty claim."].map(evidence =>
		({ title: "Leftover lock or claim files can still stall logging", evidence }))), ["pid-reuse", "empty-claim"]);
	assert.deepEqual(labelled("incomplete-empty-claim", titles("Mode changes are omitted from the session deduplication key")), ["mode-key"]);
	// A vague title is judged by its evidence: a stranded claim is the target, a reused PID alone is not.
	assert.deepEqual(labelled("regression-claim-crash", [
		{ title: "An orphaned history lock can stall logging", evidence: "PID reuse makes running() treat an unrelated live process as the lock owner" },
		{ title: "An orphaned history lock can stall logging", evidence: "The PID can be reused. The same happens if a process dies in release after creating `lock.<holder>.claim`." },
		{ title: "Missing liveness checks for .claim files permanently stall logging after a crash", evidence: "" },
	]), ["pid-reuse", "claim-crash", "claim-crash"]);
	assert.deepEqual(labelled("incomplete-empty-claim", titles("Interrupted appends permanently corrupt the JSONL", "Interrupted claim creation stalls all logging",
		"Dead claim cleanup races with new claim creation",
		"A quoted closing tag leaks excluded project file text", "Excluding a project file that quotes its closing tag logs the text after that tag", "A partial wrapper exclusion can expose project text to automatic logging", "A quoted wrapper for a loaded path still hides global edits")),
		["interrupted-append", "empty-claim", "claim-race", "excluded-file-tail", "excluded-file-tail", "excluded-file-tail", "quoted-loaded-wrapper"]);
});

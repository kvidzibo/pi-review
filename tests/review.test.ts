import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { Value } from "typebox/value";
import { commit, defaultTarget, grep, readBlob } from "../src/git.ts";
import { history, locked } from "../src/history.ts";
import { review } from "../src/review.ts";
import { defaults, result, type Issue, type Input } from "../src/schema.ts";
import { done, fixture, issue } from "./review-helpers.ts";

test("review is pinned to commits, not working files, even during changes", async t => {
	const { run, base, head, cwd, change, git, tree } = await fixture(t);
	writeFileSync(join(cwd, "code"), "dirty");
	const r = await run(async ({ inspection, run }) => {
		const diff = await inspection.inspect({ operation: "diff" });
		assert.match(diff, /\+feature text/);
		assert.doesNotMatch(diff, /dirty/);
		assert.equal(run.base, base);
		assert.equal(run.head, head);
		change("moved");
		assert.match(await readBlob(cwd, head, "code", 1), /feature text/);
		assert.match(await grep(cwd, head, { pattern: "feature", literal: true }), /code:1:feature text/);
		assert.equal(await grep(cwd, head, { pattern: "moved", literal: true }), "No matches");
		await assert.rejects(readBlob(cwd, head, "../code", 1));
		return done;
	});
	assert.equal(r.outcome, "clean", r.summary);
	assert.equal(r.head, head);
	assert.equal(r.rereview, false);
	assert.deepEqual(r.limits, []);
	const moved = `HEAD moved from ${head.slice(0, 10)} to ${git("rev-parse", "HEAD").slice(0, 10)} during the review. The new HEAD was not reviewed.`;
	assert.deepEqual(r.warnings, ["Uncommitted changes to tracked files were not reviewed: code.", moved]);
	assert.deepEqual(history(tree.dir)[0].warnings, r.warnings);
	assert.match(readFileSync(r.report, "utf8"), /Warning:.*Uncommitted changes.*Warning:.*HEAD moved/s);
	assert.ok(Value.Check(result, r));
	assert.equal((await run(async () => done)).warnings, undefined);
});

test("only tracked changes present at the start warn, without affecting the verdict", async t => {
	const { run, cwd, git, change } = await fixture(t);
	const warnings = async (input: Input = {}) => {
		const r = await run(async () => done, input);
		assert.equal(r.outcome, "clean", r.summary);
		assert.equal(r.rereview, false);
		return r.warnings;
	};
	writeFileSync(join(cwd, "new"), "untracked\n");
	assert.equal(await warnings(), undefined);
	git("add", "new");
	writeFileSync(join(cwd, "code"), "dirty\n");
	assert.deepEqual(await warnings(), ["Uncommitted changes to tracked files were not reviewed: code, new."]);
	assert.equal(await warnings({ files: ["code"] }), undefined);
	change("clean");
	const late = await run(async () => { writeFileSync(join(cwd, "code"), "late\n"); return done; });
	assert.equal(late.warnings, undefined);
	git("checkout", "-q", "code");
	for (let i = 0; i < 12; i++) writeFileSync(join(cwd, `staged-${i}`), "");
	git("add", ".");
	assert.match((await warnings())![0], /staged-0, .* and 2 more\.$/);
	git("commit", "-qm", "staged");
	const deep = Array.from({ length: 15 }, () => "d".repeat(200)).join("/");
	mkdirSync(join(cwd, deep), { recursive: true });
	writeFileSync(join(cwd, deep, "end"), "");
	git("add", ".");
	const [long] = (await warnings())!;
	assert.ok(long.length < 300 && long.endsWith("/end."), long);
	// A failed check is reported, not mistaken for a clean worktree.
	writeFileSync(join(cwd, ".git", "index"), "corrupt");
	assert.deepEqual(await warnings(), ["Could not check for uncommitted changes."]);
});

test("clean reviews need no checks and do not inherit legacy validation", async t => {
	const { tree, run } = await fixture(t);
	const first = await run(async () => done);
	assert.equal(first.outcome, "clean");
	assert.deepEqual(first.limits, []);
	assert.doesNotMatch(readFileSync(first.report, "utf8"), /Parent validation/);

	const path = join(tree.dir, "history.json");
	const old = JSON.parse(readFileSync(path, "utf8"));
	const checks = [{ check: "npm test", result: "failed" }];
	Object.assign(old.runs[0], { validation: checks, outcome: "incomplete", limits: ["Parent validation failed."] });
	writeFileSync(path, JSON.stringify(old));
	const next = await run(async () => done);
	assert.equal(next.outcome, "clean");
	assert.deepEqual(next.limits, []);
	const runs = history(tree.dir);
	assert.deepEqual(runs[0].validation, checks);
	assert.equal(runs[0].outcome, "incomplete");
	assert.equal("validation" in runs[1], false);
	assert.match(readFileSync(next.report, "utf8"), /npm test: failed/);
});

test("only blocking findings affect approval and severity thresholds", async t => {
	const { run, tree } = await fixture(t);
	const advice: Issue = { ...issue, disposition: "advisory", title: "Redundant test" };
	const low: Issue = { ...issue, severity: "low" };
	const advisory = await run(async ({ log }) => { log(advice); return done; });
	assert.equal(advisory.outcome, "clean");
	assert.equal(advisory.rereview, false);
	assert.ok(Value.Check(result, advisory));
	assert.equal(advisory.findings[0].disposition, "advisory");
	assert.deepEqual(history(tree.dir)[0].findings, advisory.findings);
	assert.match(readFileSync(advisory.report, "utf8"), /clean · 1 advisory.*R1-F1 · advisory · high.*Redundant test/s);

	const mixed = await run(async ({ log, previous }) => {
		assert.deepEqual(previous, advisory.findings);
		log(advice);
		log(low);
		for (let i = 0; i < 3; i++) log({ ...advice, severity: "medium" });
		return done;
	});
	assert.equal(mixed.outcome, "changes_required");
	assert.equal(mixed.rereview, false);
	assert.match(readFileSync(mixed.report, "utf8"), /1 blocking · 4 advisories.*R2-F2 · blocking · low/s);
	const defect = await run(async ({ log }) => { log(low); return done; });
	assert.equal(defect.outcome, "changes_required");
	assert.equal(defect.rereview, false);
	const serious = await run(async ({ log }) => { log(advice); log(issue); return done; });
	assert.equal(serious.outcome, "changes_required");
	assert.equal(serious.rereview, true);
});

test("shared v1 history keeps strict finding records across fallback and legacy writes", async t => {
	const { run, tree } = await fixture(t);
	const advice: Issue = { ...issue, disposition: "advisory" };
	const result = await run(async ({ log, restart }) => {
		log(advice);
		restart("backup", "low", "unavailable");
		log(advice);
		log(issue);
		return done;
	});
	const path = join(tree.dir, "history.json");
	const saved = JSON.parse(readFileSync(path, "utf8"));
	const [first] = saved.runs;
	assert.deepEqual(first.findings.map((f: { id: string }) => f.id), ["R1-F3"]);
	assert.deepEqual(first.interruptedFindings, []);
	assert.match(first.summary, /Advisory R1-F2 \(high\): Broken .* — code:1 · trigger and impact/);
	assert.doesNotMatch(first.summary, /R1-F1/);
	for (const item of [...first.findings, ...first.interruptedFindings]) {
		assert.ok(!("disposition" in item));
	}
	// An older parent keeps unknown run fields and appends unclassified findings.
	const { advisories, interruptedAdvisories, scopeSummary, ...legacyRecord } = first;
	saved.runs.push(legacyRecord);
	writeFileSync(path, JSON.stringify(saved));
	const [current, legacy] = history(tree.dir);
	assert.equal(current.summary, done.summary);
	assert.deepEqual(current.findings, result.findings);
	assert.equal(current.interruptedFindings?.[0].disposition, "advisory");
	assert.equal(legacy.findings[0].disposition, "blocking");
});

test("advisories cannot mask inspection gaps or failed reviews", async t => {
	const { run } = await fixture(t);
	const advice: Issue = { ...issue, disposition: "advisory" };
	for (const blocked of [false, true]) {
		const partial = await run(async ({ log }) => {
			log(advice);
			return { ...done, limits: ["Missing source"], blocked };
		});
		assert.equal(partial.round, 1);
		assert.equal(partial.outcome, "incomplete");
		assert.equal(partial.rereview, !blocked);
		assert.equal(!!partial.blocked, blocked);
	}
	const failed = await run(async ({ log }) => { log(advice); throw new Error("Interrupted"); });
	assert.equal(failed.status, "failed");
	assert.equal(failed.outcome, "failed");
	assert.equal(failed.rereview, true);
	assert.equal(failed.findings[0].disposition, "advisory");
	assert.equal((await run(async () => done)).round, 1);
});

test("failed, cancelled and concurrent runs cannot report clean or drop logged findings", async t => {
	const { tree, run } = await fixture(t);
	const control = new AbortController();
	const errors: string[] = [];
	const r = await run(async ({ log, recordSession }) => {
		recordSession("test-session", message => errors.push(message));
		log(issue);
		await assert.rejects(locked(tree.dir, async () => {}), /already active/);
		assert.equal(history(tree.dir)[0].findings.length, 1);
		control.abort();
		return done;
	}, {}, control.signal);
	assert.equal(r.status, "cancelled", r.summary);
	assert.deepEqual(errors, [r.summary]); // Cancellation after the reviewer returned a valid report.
	assert.equal(r.findings.length, 1);
	assert.equal(r.rereview, true);
	const late = new AbortController();
	const stopped = await run(async () => { setImmediate(() => late.abort()); return done; }, {}, late.signal);
	assert.equal(stopped.status, "cancelled"); // Cancelled while checking HEAD.
	const failed = await run(async () => { throw new Error("offline"); });
	assert.equal(failed.status, "failed");
	assert.equal(failed.outcome, "failed");
	assert.equal(failed.rereview, true);
	assert.equal(failed.round, 1);
	assert.ok(!existsSync(join(tree.dir, ".lock")));
	writeFileSync(join(tree.dir, "history.json"), "{}");
	await assert.rejects(run(async () => done), /Invalid pi-review history/);
});

test("legacy exclusions stay in history without skipping their files in a fix-only pass", async t => {
	const { tree, change, base } = await fixture(t);
	const check = () => review(tree, {}, { ...defaults, fullRounds: 1 }, "fake/test", new AbortController().signal, async () => done);
	await check();
	const path = join(tree.dir, "history.json");
	const old = JSON.parse(readFileSync(path, "utf8"));
	const limits = ["Binary changes cannot be reviewed as text."];
	Object.assign(old.runs[0], { manualLimits: limits, outcome: "incomplete", limits, partial: false });
	writeFileSync(path, JSON.stringify(old));
	change("new code");
	const checked = await check();
	assert.equal(checked.base, base);
	assert.equal(checked.scope, "full");
	assert.equal(checked.outcome, "clean");
	assert.deepEqual(checked.limits, []);
	assert.deepEqual(history(tree.dir)[0].limits, limits);
	change("fix");
	assert.equal((await check()).scope, "fix");
});

test("blocked gaps need intervention immediately, without advancing rounds or suppressing serious findings", async t => {
	const { run, tree, change } = await fixture(t);
	const blocked = { ...done, limits: ["Dependency not committed"], blocked: true };
	const first = await run(async () => blocked);
	assert.equal(first.blocked, true);
	assert.equal(first.rereview, false);
	assert.equal(first.outcome, "incomplete");
	assert.equal(history(tree.dir)[0].blocked, true);
	assert.match(readFileSync(first.report, "utf8"), /Blocked · resolve before retrying/);
	change("new change");
	const significant = await run(async ({ log }) => { log(issue); return blocked; });
	assert.equal(significant.round, 1);
	assert.equal(significant.outcome, "changes_required");
	assert.equal(significant.rereview, true);
	assert.equal(significant.blocked, true);
	assert.match(readFileSync(first.report, "utf8"), /Re-review after fixes and unblocking/);
	change("unblocked");
	const complete = await run(async () => done);
	assert.equal(complete.round, 1);
	assert.equal(complete.outcome, "clean");
	assert.equal(complete.blocked, undefined);
});

test("ambiguous defaults and empty patches fail before calling reviewer", async t => {
	const { git, run, cwd } = await fixture(t);
	git("branch", "master", "main");
	await assert.rejects(defaultTarget(cwd), /unambiguous/);
	await assert.rejects(commit(cwd, "--help"));
	await assert.rejects(run(async () => done, { base: "HEAD" }), /No committed/);
});

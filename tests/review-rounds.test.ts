import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { Value } from "typebox/value";
import { commit } from "../src/git.ts";
import { history } from "../src/history.ts";
import { type Assignment, type Reviewer } from "../src/review.ts";
import { defaults, result, type Issue } from "../src/schema.ts";
import { done, fixture, issue } from "./review-helpers.ts";

test("returning to a branch restores its inputs but starts a fresh full review", async t => {
	const { git, cwd, run, base, head, tree } = await fixture(t, { fullRounds: 1 });
	git("branch", "staging", base);
	git("branch", "-f", "main", head);
	writeFileSync(join(cwd, "extra"), "extra");
	git("add", "extra");
	git("commit", "-qm", "Add extra");
	const flagged: Reviewer = async ({ log }) => { log(issue); return done; };
	await run(flagged, { base: "staging", requirements: "Check both files" });
	git("checkout", "-qb", "other");
	await run(flagged, { base: "main", requirements: "Only extra" });
	git("checkout", "-q", "feature");
	const resumed = await run(async ({ run, previous, inspection }) => {
		assert.equal(run.target, "staging");
		assert.equal(run.requirements, "Check both files");
		assert.deepEqual(previous, []);
		assert.equal(await inspection.inspect({ operation: "changes" }), "M\tcode\nA\textra\n");
		return done;
	});
	assert.equal(resumed.outcome, "clean", resumed.summary);
	assert.equal(resumed.base, base);
	assert.equal(resumed.round, 1);
	assert.equal(resumed.scope, "full");

	await run(async () => done, { base: "main" });
	await run(async () => done, { requirements: "Updated" });
	git("checkout", "-q", "other");
	await run(async () => done);
	git("checkout", "-q", "feature");
	await run(async () => done);
	assert.deepEqual(history(tree.dir).slice(-4).map(r => [r.target, r.requirements]), [
		["main", "Check both files"], ["main", "Updated"], ["main", "Only extra"], ["main", "Updated"],
	]);
});

test("a base relative to HEAD stays put after a fix, while a branch base still moves", async t => {
	const { git, cwd, run, change, base, head } = await fixture(t);
	const flagged: Reviewer = async ({ log }) => { log(issue); return done; };
	await run(flagged, { base: "HEAD~1" });
	for (const round of [2, 3]) {
		const fixed = change(`fix ${round}`);
		const r = await run(async ({ previous, run }) => {
			assert.equal(previous[0].title, issue.title);
			assert.equal(run.target, base);
			return done;
		});
		assert.deepEqual([r.round, r.base, r.head, r.outcome], [round, base, fixed, "clean"], r.summary);
	}

	await run(async () => done, { base: "main" });
	git("branch", "-f", "main", head);
	const moved = await run(async () => done);
	assert.deepEqual([moved.round, moved.base], [1, head]);

	// A tag takes precedence over a branch of the same name, and a file can share it too.
	writeFileSync(join(cwd, "main"), "file");
	git("add", "main");
	git("commit", "-qm", "Add file");
	git("tag", "main", base);
	const tagged = await run(async ({ run }) => { assert.equal(run.target, "main"); return done; });
	assert.deepEqual([tagged.outcome, tagged.base], ["clean", base], tagged.summary);
});

test("detached reviews retain inputs only for the same commit", async t => {
	const { git, run, tree, change, base, head } = await fixture(t);
	git("checkout", "-q", "--detach");
	await run(async () => done, { base, requirements: "First commit" });
	change("second commit");
	await run(async () => done);
	git("checkout", "-q", "--detach", head);
	await run(async () => done);
	assert.deepEqual(history(tree.dir).map(r => [r.target, r.requirements, r.round]), [
		[base, "First commit", 1], ["refs/heads/main", "", 1], [base, "First commit", 1],
	]);
});

test("re-review receives findings without resolution steps and retains legacy notes until cycle reset", async t => {
	const { tree, run, change, git } = await fixture(t);
	const r = await run(async ({ log }) => { log(issue); log({ ...issue, severity: "low" }); return done; }, { requirements: "Save records" });
	assert.equal(r.outcome, "changes_required", r.summary);
	assert.ok(Value.Check(result, r));
	assert.equal(r.rereview, true);
	assert.doesNotMatch(readFileSync(r.report, "utf8"), /<img>|@user|Resolution:|Unresolved/);
	const path = join(tree.dir, "history.json");
	const old = JSON.parse(readFileSync(path, "utf8"));
	old.runs[0].focus = ["timeouts"];
	assert.ok(old.runs[0].findings.every((item: Issue) => !("disposition" in item)));
	old.runs[0].findings[1].resolution = "Dismissed: Caller validates";
	writeFileSync(path, JSON.stringify(old));
	change("fixed");
	const second = await run(async ({ previous, run }) => {
		assert.deepEqual(previous[0], r.findings[0]);
		assert.equal(previous[1].disposition, "blocking");
		assert.equal(previous[1].resolution, "Dismissed: Caller validates");
		assert.equal(run.requirements, "Save records");
		assert.equal("focus" in run, false);
		return done;
	});
	assert.equal(second.round, 2);
	assert.match(readFileSync(second.report, "utf8"), /R1-F2 · blocking · low.*Dismissed: Caller validates/s);
	assert.equal(history(tree.dir)[0].findings[1].resolution, "Dismissed: Caller validates");
	assert.equal(second.outcome, "clean", second.summary);
	assert.equal(second.rereview, false);
	git("branch", "-f", "main", r.head);
	const reset = await run(async ({ previous }) => { assert.deepEqual(previous, []); return done; });
	assert.equal(reset.round, 1);
	assert.equal(reset.status, "completed", reset.summary);
	assert.doesNotMatch(readFileSync(reset.report, "utf8"), /Caller validates/);
	git("reset", "--hard", r.head);
	change("rebased");
	assert.equal((await run(async () => done)).round, 1);
});

for (const prune of [false, true]) test(`rewrite starts a fresh cycle with the old head ${prune ? "pruned" : "retained"}`, async t => {
	const { run, git, tree, base, head, change, cwd } = await fixture(t);
	const first = await run(async ({ log }) => { log(issue); return done; });
	assert.equal(first.outcome, "changes_required");
	git("reset", "--hard", base);
	const rewritten = change("rewritten");
	if (prune) {
		git("reflog", "expire", "--expire=now", "--all");
		git("prune", "--expire=now");
		await assert.rejects(commit(cwd, head));
	} else assert.equal(await commit(cwd, head), head);
	const next = await run(async ({ previous }) => { assert.deepEqual(previous, []); return done; });
	assert.equal(next.outcome, "clean", next.summary);
	assert.equal(next.head, rewritten);
	assert.equal(next.base, base);
	assert.equal(next.scope, "full");
	assert.equal(next.round, 1);
	assert.deepEqual(history(tree.dir).map(r => r.cycle), [1, 2]);
});

test("same-tree fix falls back to a full review in the same cycle and next round", async t => {
	const { tree, git, base, head, run } = await fixture(t, { fullRounds: 1 });
	await run(async () => done);
	git("commit", "--allow-empty", "-qm", "Metadata only");
	const next = await run(async ({ inspection }) => {
		assert.match(await inspection.inspect({ operation: "diff" }), /\+feature text/);
		return done;
	});
	assert.equal(next.outcome, "clean", next.summary);
	assert.notEqual(next.head, head);
	assert.equal(next.head, git("rev-parse", "HEAD"));
	assert.equal(next.scope, "full");
	assert.equal(next.base, base);
	assert.equal(next.round, 2);
	assert.deepEqual(history(tree.dir).map(r => r.cycle), [1, 1]);
});

test("same-tree fix with an empty full fallback fails before recording an attempt", async t => {
	const { tree, git, change, run } = await fixture(t, { fullRounds: 1 });
	await run(async () => done);
	change("base text");
	assert.equal((await run(async () => done)).scope, "fix");
	git("commit", "--allow-empty", "-qm", "Metadata only");
	await assert.rejects(run(async () => done), /No committed changes/);
	assert.equal(history(tree.dir).length, 2);
});

test("mediums stop triggering re-review from the configured round, but high findings always do", async t => {
	for (const highOnlyFrom of [defaults.highOnlyFrom, 1]) {
		const { run, change } = await fixture(t, { highOnlyFrom });
		const mediums = () => run(async ({ log }) => {
			for (let i = 0; i < 3; i++) log({ ...issue, severity: "medium" });
			return done;
		});
		for (let round = 1; round <= 4; round++) {
			const r = await mediums();
			assert.equal(r.round, round);
			assert.equal(r.rereview, round < highOnlyFrom);
			assert.equal(r.outcome, "changes_required");
			assert.equal(r.findings.length, 3);
			change(`fix ${round}`);
		}
		for (const severity of ["high", "critical"] as const) {
			assert.equal((await run(async ({ log }) => { log({ ...issue, severity }); return done; })).rereview, true);
			change(severity);
		}
	}
});

const mediums: Reviewer = async ({ log }) => {
	for (let i = 0; i < 3; i++) log({ ...issue, severity: "medium" });
	return done;
};

test("blocked reviews and moved bases count toward the high-only rule, not the fix-only baseline", async t => {
	const { run, change, git, base, head } = await fixture(t, { fullRounds: 1 });
	const blocked = (task: Assignment) => mediums(task).then(() => ({ ...done, limits: ["Unreadable"], blocked: true }));
	assert.deepEqual(await run(blocked).then(r => [r.round, r.rereview]), [1, true]);
	change("fix 1");
	// Failed reviews and gaps worth retrying are not another fix round.
	await run(async () => { throw new Error("offline"); });
	assert.equal((await run(async () => ({ ...done, limits: ["Read error"] }))).blocked, undefined);
	change("fix 2");
	assert.deepEqual(await run(blocked).then(r => [r.round, r.rereview]), [1, true]);
	change("fix 3");
	const third = await run(blocked);
	assert.deepEqual([third.round, third.rereview, third.scope, third.base], [1, false, "full", base]);
	// Agents pass the last reviewed head to narrow the range, and targets move.
	const moved = change("fix 4");
	const narrowed = await run(mediums, { base: third.head });
	assert.deepEqual([narrowed.round, narrowed.rereview, narrowed.scope, narrowed.base, narrowed.head], [1, false, "full", third.head, moved]);
	git("branch", "-f", "main", head);
	assert.deepEqual(await run(mediums, { base: "main" }).then(r => [r.round, r.rereview]), [1, false]);
	assert.equal((await run(async ({ log }) => { log(issue); return done; })).rereview, true);
	git("checkout", "-qb", "other");
	change("other work");
	assert.equal((await run(mediums)).rereview, true);
});

test("file reviews count only their own cycle toward the high-only rule", async t => {
	const { run, change } = await fixture(t);
	for (const rereview of [true, true, false]) assert.equal((await run(mediums, { files: ["code"] })).rereview, rereview);
	change("another task");
	assert.equal((await run(mediums, { files: ["code"] })).rereview, true);
});

test("severity thresholds and round 10 fix diff; partial reruns never skip changes", async t => {
	const { run, change, base } = await fixture(t, { highOnlyFrom: 10 });
	let last = "";
	for (let round = 1; round <= 9; round++) {
		const r = await run(async ({ log }) => {
			for (let i = 0; i < round; i++) log({ ...issue, severity: "medium" });
			log({ ...issue, severity: "low" });
			return done;
		});
		assert.equal(r.rereview, round > 2);
		assert.equal(r.scope, "full");
		assert.equal(r.base, base);
		last = r.head;
		change(`fix ${round}`);
	}
	const partial = await run(async () => ({ ...done, limits: ["Missing caller"] }));
	assert.equal(partial.scope, "fix");
	assert.equal(partial.round, 10);
	assert.equal(partial.base, last);
	assert.equal(partial.outcome, "incomplete");
	assert.equal(partial.rereview, true);
	change("more");
	assert.equal((await run(async () => done)).base, last);
});

test("repeated coverage gaps stop recommending retries and never advance the baseline", async t => {
	const { run } = await fixture(t);
	const gap = async () => ({ ...done, limits: ["Missing context"] });
	assert.equal((await run(gap)).rereview, true);
	const second = await run(gap);
	assert.equal(second.rereview, false);
	assert.equal(second.blocked, true);
	assert.equal(second.outcome, "incomplete");
	assert.equal((await run(async () => done)).round, 1);
});

test("moving the target leaves the pinned result intact and starts a new cycle next time", async t => {
	const { run, git, change, head, base } = await fixture(t);
	const next = change("new head");
	const reviewed = await run(async () => {
		git("branch", "-f", "main", head);
		return done;
	});
	assert.equal(reviewed.outcome, "clean");
	assert.equal(reviewed.base, base);
	assert.equal(reviewed.head, next);
	assert.equal(reviewed.rereview, false);
	const fresh = await run(async () => done);
	assert.equal(fresh.round, 1);
	assert.equal(fresh.base, head);
});

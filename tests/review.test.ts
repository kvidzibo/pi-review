import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { Value } from "typebox/value";
import { commit, defaultTarget, readBlob, search, worktree } from "../src/git.ts";
import { history, locked } from "../src/history.ts";
import { resolveFindings, review, type Reviewer } from "../src/review.ts";
import { defaults, result, type Issue, type Input } from "../src/schema.ts";

async function fixture(t: TestContext) {
	const cwd = mkdtempSync(join(tmpdir(), "pi-review-test-"));
	t.after(() => rmSync(cwd, { force: true, recursive: true }));
	const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.org", "-c", "commit.gpgSign=false", ...args], { cwd, encoding: "utf8" }).trim();
	function change(value: string) {
		writeFileSync(join(cwd, "code"), value + "\n");
		git("add", "code");
		git("commit", "-qm", "Change code");
		return git("rev-parse", "HEAD");
	}
	git("init", "-q", "-b", "main");
	const base = change("base text");
	git("checkout", "-qb", "feature");
	const head = change("feature text");
	const tree = await worktree(cwd);
	const run = (reviewer: Reviewer, input: Input = {}, signal = new AbortController().signal) => review(tree, input, defaults, "fake/test", signal, reviewer);
	return { cwd, git, tree, change, base, head, run };
}
const passed: Input = { validation: [{ check: "npm test", result: "passed" }] };
const done = { summary: "Assessed patch", limits: [] };
const issue: Issue = { severity: "high", title: "Broken <img> @user", evidence: "trigger and impact", file: "code", line: 1 };

test("review is pinned to commits, not working files, even during changes", async t => {
	const { run, base, head, cwd, change } = await fixture(t);
	writeFileSync(join(cwd, "code"), "dirty");
	const r = await run(async ({ diff, run }) => {
		assert.match(diff, /\+feature text/);
		assert.doesNotMatch(diff, /dirty/);
		assert.equal(run.base, base);
		assert.equal(run.head, head);
		change("moved");
		assert.match(await readBlob(cwd, head, "code", 1), /feature text/);
		assert.match(await search(cwd, head, "feature"), /code:1:feature text/);
		assert.equal(await search(cwd, head, "moved"), "No matches");
		await assert.rejects(readBlob(cwd, head, "../code", 1));
		return done;
	}, passed);
	assert.equal(r.outcome, "incomplete", r.summary);
	assert.equal(r.rereview, true);
	assert.match(r.limits.join(""), /changed/);
});

test("findings, atomic dispositions, persisted requirements, validation pin and cycle reset", async t => {
	const { tree, run, change, git, base } = await fixture(t);
	const r = await run(async ({ log }) => { log(issue); log({ ...issue, severity: "low" }); return done; }, { ...passed, requirements: "Save records", focus: ["timeouts"] });
	assert.equal(r.outcome, "changes_required", r.summary);
	assert.ok(Value.Check(result, r));
	assert.equal(r.rereview, true);
	assert.doesNotMatch(readFileSync(r.report, "utf8"), /<img>|@user/);
	const id = "R1-F1";
	await assert.rejects(resolveFindings(tree, [{ id, dismiss: "why" }, { id: "bad", dismiss: "oops" }]));
	await assert.rejects(resolveFindings(tree, [{ id, fix: base }]));
	await assert.rejects(resolveFindings(tree, [{ id, fix: base, dismiss: "oops" }]));
	assert.equal(history(tree.dir)[0].findings[0].resolution, undefined);
	const fix = change("fixed");
	await resolveFindings(tree, [{ id, fix: fix.slice(0, 9) }, { id: "R1-F2", dismiss: "Caller validates" }]);
	assert.match(readFileSync(r.report, "utf8"), /Caller validates/);
	const second = await run(async ({ previous, run }) => {
		assert.equal(previous[0].resolution, `Fixed in ${fix}`);
		assert.equal(run.requirements, "Save records");
		assert.deepEqual(run.focus, ["timeouts"]);
		return done;
	});
	assert.equal(second.round, 2);
	assert.equal(second.outcome, "incomplete", second.summary);
	assert.equal(second.rereview, false);
	assert.equal((await run(async () => done, passed)).outcome, "clean");
	assert.equal((await run(async () => done)).outcome, "clean");
	git("branch", "-f", "main", r.head);
	const reset = await run(async ({ previous }) => { assert.deepEqual(previous, []); return done; });
	assert.equal(reset.round, 1);
	assert.equal(reset.status, "completed", reset.summary);
	assert.doesNotMatch(readFileSync(reset.report, "utf8"), /Caller validates/);
	git("reset", "--hard", r.head);
	change("rebased");
	assert.equal((await run(async () => done)).round, 1);
});

test("severity thresholds and round 10 fix diff; partial reruns never skip changes", async t => {
	const { run, change, base } = await fixture(t);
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
	const partial = await run(async () => ({ ...done, limits: ["Missing caller"] }), passed);
	assert.equal(partial.scope, "fix");
	assert.equal(partial.round, 10);
	assert.equal(partial.base, last);
	assert.equal(partial.outcome, "incomplete");
	assert.equal(partial.rereview, true);
	change("more");
	assert.equal((await run(async () => done)).base, last);
});

test("failed, cancelled and concurrent runs cannot report clean or drop logged findings", async t => {
	const { tree, run } = await fixture(t);
	const control = new AbortController();
	const r = await run(async ({ log }) => {
		log(issue);
		await assert.rejects(locked(tree.dir, async () => {}), /already active/);
		assert.equal(history(tree.dir)[0].findings.length, 1);
		control.abort();
		return done;
	}, passed, control.signal);
	assert.equal(r.status, "cancelled", r.summary);
	assert.equal(r.findings.length, 1);
	assert.equal(r.rereview, true);
	const failed = await run(async () => { throw new Error("offline"); });
	assert.equal(failed.status, "failed");
	assert.equal(failed.outcome, "failed");
	assert.equal(failed.rereview, true);
	assert.equal(failed.round, 1);
	assert.ok(!existsSync(join(tree.dir, ".lock")));
	writeFileSync(join(tree.dir, "history.json"), "{}");
	await assert.rejects(run(async () => done), /Invalid pi-review history/);
});

test("ambiguous defaults, empty patches and oversized patches fail before calling reviewer", async t => {
	const { git, run, cwd, change } = await fixture(t);
	git("branch", "master", "main");
	await assert.rejects(defaultTarget(cwd), /unambiguous/);
	await assert.rejects(commit(cwd, "--help"));
	await assert.rejects(run(async () => done, { base: "HEAD" }), /No committed/);
	change("x".repeat(400000));
	await assert.rejects(run(async () => done, { base: "main" }), /384 KiB/);
});

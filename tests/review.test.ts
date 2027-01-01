import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { Value } from "typebox/value";
import { ancestor, commit, defaultTarget, diffSize, gitInspector, grep, inspectionLimit, listTree, pageLimit, readBlob, worktree } from "../src/git.ts";
import { history, locked } from "../src/history.ts";
import { review, type Assignment, type Reviewer } from "../src/review.ts";
import { defaults, result, type Issue, type Input } from "../src/schema.ts";

async function fixture(t: TestContext, settings: Partial<typeof defaults> = {}) {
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
	type Request = Parameters<Reviewer>[0] & { inspection: Awaited<ReturnType<typeof gitInspector>> };
	const run = (reviewer: (request: Request) => ReturnType<Reviewer>, input: Input = {}, signal = new AbortController().signal) =>
		review(tree, input, { ...defaults, ...settings }, "fake/test", signal, async task =>
			reviewer({ ...task, inspection: await gitInspector(task.cwd, task.run.base, task.run.head) }));
	return { cwd, git, tree, change, base, head, run };
}
const done = { summary: "Assessed patch", limits: [] };
const issue: Issue = { disposition: "blocking", severity: "high", title: "Broken <img> @user", evidence: "trigger and impact", file: "code", line: 1 };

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

test("named files are pinned whole against HEAD without changing the repository", async t => {
	const { run, cwd, git, head, tree } = await fixture(t);
	const outside = mkdtempSync(join(tmpdir(), "pi-review-outside-"));
	t.after(() => rmSync(outside, { force: true, recursive: true }));
	writeFileSync(join(outside, "plan.md"), "external plan\n");
	writeFileSync(join(cwd, ".gitignore"), "ignored.md\n");
	git("add", ".gitignore");
	writeFileSync(join(cwd, "ignored.md"), "ignored report\n");
	symlinkSync("ignored.md", join(cwd, "link.md"));
	mkdirSync(join(cwd, "nested"));
	git("init", "-q", "nested");
	writeFileSync(join(cwd, "nested", "notes.md"), "nested notes\n");
	// A tracked file under review shows all of its live content, not just its changes.
	writeFileSync(join(cwd, "code"), "feature text\nlive text\n");
	const state = () => [git("status", "--porcelain"), git("for-each-ref"), git("ls-files", "-s"), git("rev-parse", "HEAD")];
	const before = state();
	writeFileSync(join(cwd, ".git", "hooks", "post-index-change"), "#!/bin/sh\ntouch hook-ran\n", { mode: 0o755 });
	const external = `.pi-review${outside}/plan.md`, nested = `.pi-review${cwd}/nested/notes.md`;
	const files = ["ignored.md", "link.md", "code", "nested/notes.md", join(outside, "plan.md")];
	const r = await run(async ({ inspection, run }) => {
		assert.deepEqual([...inspection.remaining].sort(), [external, nested, "code", "ignored.md"].sort());
		writeFileSync(join(cwd, "ignored.md"), "edited\n");
		const diff = await inspection.inspect({ operation: "diff" });
		assert.match(diff, /\+feature text\n\+live text/);
		assert.match(diff, /\+ignored report/);
		assert.match(await readBlob(cwd, run.head, external, 1), /external plan/);
		assert.equal(run.tip, head);
		return done;
	}, { files });
	assert.equal(r.outcome, "clean", r.summary);
	assert.equal(existsSync(join(cwd, "hook-ran")), false);
	rmSync(join(cwd, ".git", "hooks", "post-index-change"));
	assert.deepEqual(state(), before);
	assert.deepEqual(readdirSync(tree.dir).sort(), ["comment.md", "history.json"]);
});

test("unusable review files are rejected before recording an attempt", async t => {
	const { run, cwd, tree } = await fixture(t);
	writeFileSync(join(cwd, "binary"), "a\0b");
	writeFileSync(join(cwd, "latin"), Buffer.from([0x63, 0xe9]));
	writeFileSync(join(cwd, "empty"), "\n");
	writeFileSync(join(cwd, "half"), "x".repeat(200 * 1024));
	writeFileSync(join(cwd, "other"), "y".repeat(200 * 1024));
	// Replacing a tracked file with a directory would drop it from the evidence.
	rmSync(join(cwd, "code"));
	mkdirSync(join(cwd, "code"));
	writeFileSync(join(cwd, "code", "report.md"), "report\n");
	mkdirSync(join(cwd, "void"));
	writeFileSync(join(cwd, "void", "empty"), "");
	mkdirSync(join(cwd, "big"));
	for (const name of ["half", "other"]) writeFileSync(join(cwd, "big", name), "x".repeat(200 * 1024));
	mkdirSync(join(cwd, "many"));
	for (let i = 0; i < 21; i++) writeFileSync(join(cwd, "many", `${i}`), `${i}\n`);
	const reviewer = t.mock.fn(async () => done);
	for (const [files, error] of [[["binary"], /UTF-8/], [["latin"], /UTF-8/], [["empty"], /Empty/], [["void"], /No text files.*void\/ \(no text files\), void\/empty \(empty\)/],
		[["missing"], /ENOENT/], [["half", "other"], /256 KiB/],
		[["code/report.md"], /file and as a directory|cannot add/], [["code"], /file and as a directory|cannot add/], [["big"], /256 KiB/], [["many"], /more than 20/], [["many/0", "many"], /more than 20/]] as const) {
		await assert.rejects(run(reviewer, { files: [...files] }), error);
	}
	assert.equal(reviewer.mock.callCount(), 0);
	assert.deepEqual(history(tree.dir), []);
	assert.deepEqual(readdirSync(tree.dir), []);
});

test("folders include their text files, honor ignore rules and list what they skip", { skip: process.platform === "win32" }, async t => {
	const { run, cwd, git, tree } = await fixture(t);
	const outside = mkdtempSync(join(tmpdir(), "pi-review-outside-"));
	t.after(() => rmSync(outside, { force: true, recursive: true }));
	const write = (root: string, files: Record<string, string>) => {
		for (const [name, content] of Object.entries(files)) {
			mkdirSync(join(root, name, ".."), { recursive: true });
			writeFileSync(join(root, name), content);
		}
	};
	const binary = "x".repeat(300 * 1024) + "\0"; // Too large to review, but not text anyway.
	write(cwd, {
		".gitignore": "/audit/\n*.env\nnode_modules/\n",
		"audit/report.md": "ignored report\n", "audit/deep/key.env": "named deliberately\n",
		"docs/plan.md": "plan\n", "docs/deep/notes.md": "notes\n", "docs/gone.md": "deleted\n", "docs/:(top)x.md": "odd name\n",
		"docs/logo.png": binary, "docs/empty.md": " ".repeat(300 * 1024), "docs/secret.env": "secret\n", "docs/node_modules/a.js": "dependency\n",
	});
	git("init", "-q", "audit/clone");
	write(cwd, { "audit/clone/.gitignore": "private\n", "audit/clone/private": "named deliberately\n" });
	write(cwd, Object.fromEntries(Array.from({ length: 25 }, (_, i) => [`images/${i}.png`, binary])));
	git("add", "docs/gone.md");
	git("commit", "-qm", "Add doc");
	rmSync(join(cwd, "docs", "gone.md"));
	symlinkSync("secret.env", join(cwd, "docs", "link.md"));
	git("init", "-q", "docs/nested");
	write(cwd, { "docs/nested/.gitignore": "private\n", "docs/nested/private": "private\n", "docs/nested/read.md": "nested\n" });
	write(outside, { ".gitignore": "node_modules/\n", "a.md": "outside\n", "node_modules/b.js": "dependency\n" });
	const check = async (folder: string, target: string, expected: string[], skipped?: string[]) => {
		const r = await run(async task => {
			assert.deepEqual([...task.inspection.remaining].sort(), expected.sort());
			assert.deepEqual(task.skipped, skipped);
			assert.equal(task.run.target, `HEAD · ${target}`);
			return done;
		}, { files: [folder] });
		assert.equal(r.outcome, "clean", r.summary);
		assert.equal(r.summary, done.summary + (skipped ? ` Skipped: ${skipped.join(", ")}.` : ""));
	};
	const docs = ["docs/plan.md", "docs/deep/notes.md", "docs/:(top)x.md", ...[".gitignore", "read.md"].map(name => `.pi-review${cwd}/docs/nested/${name}`)];
	const skipped = ["docs/empty.md (empty)", "docs/link.md (symlink)", "docs/logo.png (not UTF-8 text)"];
	const images = Array.from({ length: 25 }, (_, i) => `images/${i}.png (not UTF-8 text)`).sort();
	await run(async task => {
		assert.deepEqual([...task.inspection.remaining], ["code"]);
		assert.deepEqual(task.skipped, ["images/ (no text files)", ...images]);
		return done;
	}, { files: ["code", "images"] });
	await check("docs", "docs/", docs, skipped);
	await check(".", "./", [...docs, ".gitignore", "code"], [...skipped, ...images]);
	const failed = await run(async () => { throw new Error("Provider down."); }, { files: ["docs"] });
	assert.equal(failed.summary, `Review failed: Provider down. Skipped: ${skipped.join(", ")}.`);
	const audit = ["audit/report.md", "audit/deep/key.env", ...[".gitignore", "private"].map(name => `.pi-review${cwd}/audit/clone/${name}`)];
	await check("audit/", "audit/", audit);
	git("add", "-f", "audit/report.md"); // A tracked file doesn't change the folder's ignore rule.
	await check("audit", "audit/", audit);
	await check("audit/deep", "audit/deep/", ["audit/deep/key.env"]);
	write(cwd, { ":(top)/a.md": "odd folder\n" });
	await check(":(top)", ":(top)/", [":(top)/a.md"]);
	await check(outside, `.pi-review${outside}/`, [".gitignore", "a.md"].map(name => `.pi-review${outside}/${name}`));
	assert.deepEqual(readdirSync(tree.dir).sort(), ["comment.md", "history.json"]);
	if (process.getuid?.()) {
		for (const [name, error] of [["docs/deep", /could not open directory/], [".gitignore", /unable to access/]] as const) {
			chmodSync(join(cwd, name), 0);
			try { await assert.rejects(run(async () => done, { files: ["docs"] }), error); }
			finally { chmodSync(join(cwd, name), 0o700); }
		}
	}
});

test("submodules without a checkout are skipped only when empty, and scans can be cancelled", async t => {
	const { run, cwd, git, head } = await fixture(t);
	mkdirSync(join(cwd, "docs", "vendor"), { recursive: true });
	writeFileSync(join(cwd, "docs", "report.md"), "report\n");
	git("update-index", "--add", "--cacheinfo", `160000,${head},docs/vendor`);
	assert.match((await run(async () => done, { files: ["docs"] })).summary, /Skipped: docs\/vendor \(submodule not checked out\)/);
	writeFileSync(join(cwd, "docs", "vendor", "a.md"), "copied\n");
	for (const folder of ["docs", "docs/vendor"]) await assert.rejects(run(async () => done, { files: [folder] }), /not a repository/);

	writeFileSync(join(cwd, "log"), "x".repeat(64 * 1024 * 1024));
	const controller = new AbortController();
	const decode = t.mock.method(TextDecoder.prototype, "decode", () => { controller.abort(); return "x"; });
	await assert.rejects(run(async () => done, { files: ["log"] }, controller.signal), { name: "AbortError" });
	assert.ok(decode.mock.callCount() < 10);
});

test("a folder keeps its rounds when its files change", async t => {
	const { run, cwd, git, change } = await fixture(t, { fullRounds: 1 });
	mkdirSync(join(cwd, "audit"));
	writeFileSync(join(cwd, "audit", "first.md"), "first\n");
	git("add", "audit");
	change("with report");
	const review = (files: string[], round: number, previous: number, count: number) => run(async task => {
		assert.deepEqual([task.run.round, task.run.scope, task.previous.length, task.inspection.remaining.size], [round, "full", previous, count]);
		task.log(issue);
		return done;
	}, { files });
	await review(["audit"], 1, 0, 1);
	writeFileSync(join(cwd, "audit", "second.md"), "second\n");
	await review(["audit/first.md", "audit/second.md"], 1, 0, 2);
	await review(["audit/"], 2, 1, 2);
	rmSync(join(cwd, "audit", "first.md")); // Tracked, so the snapshot's base changes too.
	await review([join(cwd, "audit")], 3, 2, 1);
	change("moved HEAD");
	await review(["audit"], 1, 0, 1);
});

test("different files never share a snapshot path, and symlinks resolve before parents", { skip: process.platform === "win32" }, async t => {
	const { run, cwd, git, tree } = await fixture(t);
	const outside = mkdtempSync(join(tmpdir(), "pi-review-outside-"));
	t.after(() => rmSync(outside, { force: true, recursive: true }));
	mkdirSync(join(outside, "v2"));
	symlinkSync(join(outside, "v2"), join(cwd, "current"));
	const external = join(outside, "report.md"), copy = join(cwd, ".pi-review", external);
	mkdirSync(join(copy, ".."), { recursive: true });
	writeFileSync(external, "outside\n");
	writeFileSync(copy, "copy\n");
	writeFileSync(join(cwd, "report.md"), "root\n");
	const read = (files: string[], pattern: RegExp) => run(async ({ inspection, run }) => {
		assert.equal(run.round, 1);
		assert.equal(inspection.remaining.size, files.length);
		assert.match(await inspection.inspect({ operation: "diff" }), pattern);
		return done;
	}, { files });
	assert.equal((await read([external, copy], /\+(outside[^]*\+copy|copy[^]*\+outside)/)).outcome, "clean");
	assert.equal((await read(["current/../report.md"], /\+outside/)).outcome, "clean");
	assert.equal((await read([copy], /\+copy/)).outcome, "clean");
	git("add", "-f", ".pi-review");
	git("commit", "-qm", "Track reserved path");
	await assert.rejects(read([external], /outside/), /reserved/);
	assert.equal(history(tree.dir).length, 3);
});

test("file and code reviews keep separate rounds, findings and requirements", async t => {
	const { run, cwd, tree, change, base } = await fixture(t, { fullRounds: 1 });
	const code = await run(async ({ log }) => { log(issue); return done; }, { base, requirements: "code criteria" });
	writeFileSync(join(cwd, "report.md"), "first\n");
	const files = ["report.md"];
	await run(async ({ run, previous, log }) => {
		assert.deepEqual([run.round, run.requirements, previous.length], [1, "", 0]);
		log({ ...issue, title: "False claim", file: "report.md" });
		return done;
	}, { files, requirements: "report criteria" });
	writeFileSync(join(cwd, "report.md"), "second\n");
	writeFileSync(join(cwd, "other.md"), "other\n");
	await run(async ({ run, previous }) => {
		assert.deepEqual([run.round, run.requirements, previous.length], [1, "", 0]);
		return done;
	}, { files: ["other.md"] });
	await run(async ({ run, previous }) => {
		// Past fullRounds, a report is still reviewed in full.
		assert.deepEqual([run.round, run.scope, run.requirements], [2, "full", "report criteria"]);
		assert.deepEqual(previous.map(f => f.title), ["False claim"]);
		return done;
	}, { files });
	change("fixed");
	await run(async ({ run, previous }) => {
		assert.deepEqual([run.round, run.scope, run.base, run.requirements], [2, "fix", code.head, "code criteria"]);
		assert.deepEqual(previous.map(f => f.title), [issue.title]);
		return done;
	});
	const gap = async () => ({ summary: "Unverified", limits: ["Benchmark not supplied"] });
	assert.equal((await run(gap, { files })).blocked, undefined);
	assert.equal((await run(gap, { files })).blocked, true, "an unchanged snapshot has the same SHA");
	assert.equal(history(tree.dir).length, 7);
});

test("reviewer Git stays within the pinned range, including when HEAD moves", async t => {
	const { git, cwd, change } = await fixture(t);
	const base = change("first\nold\nlast");
	const updated = change("first\nnew\nlast");
	writeFileSync(join(cwd, "--stat"), "option-like name\n");
	git("add", "--", "--stat");
	git("commit", "-qm", "Add another file");
	const head = git("rev-parse", "HEAD");
	change("later commit");
	writeFileSync(join(cwd, "code"), "dirty\n");
	writeFileSync(join(cwd, ".gitattributes"), "code -diff\n");
	git("config", "blame.ignoreRevsFile", "missing");
	git("config", "blame.coloring", "highlightRecent");
	const { inspect, remaining } = await gitInspector(cwd, base, head);
	assert.equal(await inspect({ operation: "changes" }), "A\t--stat\nM\tcode\n");

	const diff = await inspect({ operation: "diff", path: "code", context: 0 });
	assert.match(diff, /-old\n\+new/);
	assert.doesNotMatch(diff, /\n first|\n last|later commit|dirty|option-like/);
	assert.match(await inspect({ operation: "diff", path: "code", context: 1 }), / first\n-old\n\+new\n last/);
	assert.match(await inspect({ operation: "diff", path: "--stat" }), /\+option-like name/);
	assert.equal(await inspect({ operation: "diff", path: ":(exclude)code" }), "No changes");
	assert.equal(remaining.size, 0);

	const log = await inspect({ operation: "log" });
	assert.match(log, /^[a-f0-9]+ Add another file\n[a-f0-9]+ Change code\n$/);
	assert.match(await inspect({ operation: "log", path: "code" }), /^[a-f0-9]+ Change code\n$/);
	assert.equal(await inspect({ operation: "log", path: "*" }), "No commits");
	const blame = await inspect({ operation: "blame", path: "code", start: 2 });
	assert.ok(blame.startsWith(updated.slice(0, 7)));
	assert.match(blame, /^[a-f0-9]+ +2\) new\n +3\) last\n$/);
	assert.match(await inspect({ operation: "blame", path: "--stat" }), /1\) option-like name/);
	for (const operation of ["changes", "diff", "log", "blame"] as const) {
		await assert.rejects(inspect({ operation, path: "../code" }));
		await assert.rejects(inspect({ operation, path: "/code" }));
	}
});

test("diff size counts pinned Git records, not coverage paths or working files", async t => {
	const { cwd, git, base, head } = await fixture(t);
	const { signal } = new AbortController();
	git("config", "diff.renames", "true");
	git("mv", "code", "new\tname\n1\t2\tfile");
	git("commit", "-qm", "Rename");
	const renamed = git("rev-parse", "HEAD");
	writeFileSync(join(cwd, "binary"), Buffer.from([0, 1, 2]));
	git("add", "binary");
	git("commit", "-qm", "Binary");
	const binary = git("rev-parse", "HEAD");
	writeFileSync(join(cwd, "other"), "one\ntwo\n");
	git("add", "other");
	git("commit", "-qm", "Add text");
	const tip = git("rev-parse", "HEAD");
	git("rm", "-q", "other");
	git("commit", "-qm", "Delete text");
	writeFileSync(join(cwd, "other"), "not committed");
	git("add", "other");
	assert.deepEqual(await diffSize(cwd, head, renamed, signal), { files: 1, added: 0, removed: 0 });
	assert.deepEqual(await diffSize(cwd, renamed, binary, signal), { files: 1, added: 0, removed: 0 });
	assert.deepEqual(await diffSize(cwd, head, tip, signal), { files: 3, added: 2, removed: 0 });
	assert.deepEqual(await diffSize(cwd, tip, git("rev-parse", "HEAD"), signal), { files: 1, added: 0, removed: 2 });
	assert.deepEqual(await diffSize(cwd, base, head, signal), { files: 1, added: 1, removed: 1 });
	assert.equal(await diffSize(cwd, "missing", head, signal), null);
	assert.equal(await diffSize(cwd, base, head, AbortSignal.abort()), null);
});

test("grep repairs patterns that lost their backslashes in script strings", async t => {
	const { cwd, git } = await fixture(t);
	writeFileSync(join(cwd, "calls"), "start(1)\nrestart(2)\nstarted\n\\bstart\n");
	git("add", "calls");
	git("commit", "-qm", "calls");
	const head = git("rev-parse", "HEAD");
	const search = (pattern: string) => grep(cwd, head, { pattern, path: "calls" });
	assert.equal(await search("\bstart\b"), "calls:1:start(1)\n");
	assert.equal(await search("\bstart("), `[Invalid regex "\\bstart(". Searched with literal parentheses instead: \\bstart\\(]\ncalls:1:start(1)\n`);
	assert.match(await search("(re|un)start("), /instead: \(re\|un\)start\\\(\]\ncalls:2:restart\(2\)\n$/);
	assert.match(await search("restart(\nend)"), /calls:2:restart\(2\)\n$/);
	// Existing escapes and bracket expressions keep their meaning.
	assert.match(await search("restart\\([(2]("), /instead: restart\\\(\[\(2\]\\\(\]\nNo matches$/);
	assert.equal(await grep(cwd, head, { pattern: "\bstart", path: "calls", literal: true }), "No matches");
	await assert.rejects(search("start(["), /Invalid regex "start\(\["/);
});

test("discovery and grep inspect only the requested committed tree", async t => {
	const { git, cwd, head: base } = await fixture(t);
	mkdirSync(join(cwd, "src", "nested"), { recursive: true });
	writeFileSync(join(cwd, "src", "one.ts"), "[API]\nexport const One = 1;\n");
	writeFileSync(join(cwd, "src", "nested", "two words.ts"), "export const Two = 2;\n");
	writeFileSync(join(cwd, "src", "binary"), "export const Binary\0");
	writeFileSync(join(cwd, "other.ts"), "export const Other = 3;\n[API]\n");
	git("add", ".");
	git("commit", "-qm", "add sources");
	const head = git("rev-parse", "HEAD");
	writeFileSync(join(cwd, "src", "one.ts"), "dirty");
	writeFileSync(join(cwd, "src", "untracked.ts"), "export const Untracked");
	git("rm", "-q", "src/nested/two words.ts");

	assert.equal(await listTree(cwd, base), "code");
	assert.equal(await listTree(cwd, head, "."), "code\nother.ts\nsrc/");
	assert.equal(await listTree(cwd, head, "src/"), "src/binary\nsrc/nested/\nsrc/one.ts");
	assert.equal(await listTree(cwd, head, "src", "*.ts"), "src/nested/two words.ts\nsrc/one.ts");
	assert.equal(await listTree(cwd, head, undefined, "src/**/*.ts"), "src/nested/two words.ts\nsrc/one.ts");
	assert.equal(await listTree(cwd, base, undefined, "*.ts"), "No matches");
	assert.equal(await grep(cwd, head, { pattern: "[api]", literal: true, ignoreCase: true, path: "src" }), "src/one.ts:1:[API]\n");
	assert.equal(await grep(cwd, head, { pattern: "^export const (One|Two|Other|Binary)", path: "src" }),
		"src/nested/two words.ts:1:export const Two = 2;\nsrc/one.ts:2:export const One = 1;\n");
	assert.equal(await grep(cwd, head, { pattern: "^EXPORT", path: "src/one.ts", ignoreCase: true }), "src/one.ts:2:export const One = 1;\n");
	assert.equal(await grep(cwd, head, { pattern: "^export", path: ":(exclude)other.ts" }), "No matches");
	await assert.rejects(grep(cwd, head, { pattern: "[" }));
	await assert.rejects(listTree(cwd, head, ".", "*.{ts,js}"), /simple glob/);
	for (const path of ["/src", "../src", "src/../src"]) {
		await assert.rejects(listTree(cwd, head, path));
		await assert.rejects(grep(cwd, head, { pattern: "export", path }));
	}
	await assert.rejects(listTree(cwd, head, "code"));
});

test("grep finds committed text whatever the attributes say, but never binaries", async t => {
	const { git, cwd } = await fixture(t);
	writeFileSync(join(cwd, "binary"), "feature\0");
	writeFileSync(join(cwd, ".gitattributes"), "code -diff\n");
	git("add", ".");
	git("commit", "-qm", "attributes");
	const head = git("rev-parse", "HEAD");
	const linked = join(cwd, "linked");
	git("worktree", "add", "-q", "--detach", linked);
	const check = async () => {
		for (const tree of [cwd, linked]) assert.equal(await grep(tree, head, { pattern: "feature" }), "code:1:feature text\n");
	};
	await check();
	writeFileSync(join(cwd, ".gitattributes"), "code binary\nbinary diff\n");
	await check();
	git("checkout", "-q", ".gitattributes");
	mkdirSync(join(cwd, ".git", "info"), { recursive: true });
	writeFileSync(join(cwd, ".git", "info", "attributes"), "code -diff\nbinary diff\n");
	await check();
	const global = join(cwd, "global");
	writeFileSync(global, "code -diff\nbinary diff\n");
	git("config", "core.attributesFile", global);
	rmSync(join(cwd, ".git", "info", "attributes"));
	await check();
});

test("grep prepares its helper repository once and again after a failure", async t => {
	const { git, cwd } = await fixture(t);
	const head = git("rev-parse", "HEAD");
	const empty = join((await worktree(cwd)).dir, "search.git");
	const search = () => grep(cwd, head, { pattern: "feature" });
	const files = () => ["HEAD", "config"].map(name => statSync(join(empty, name)).mtimeMs);
	await Promise.all([search(), search()]);
	const before = files();
	await search();
	await assert.rejects(grep(cwd, head, { pattern: "[" }));
	await search();
	assert.deepEqual(files(), before);
	rmSync(empty, { recursive: true });
	await assert.rejects(search());
	assert.equal(await search(), "code:1:feature text\n");
});

test("grep says when a partial clone lacks some of the files", async t => {
	const { git, cwd } = await fixture(t);
	mkdirSync(join(cwd, "app"));
	mkdirSync(join(cwd, "lib"));
	writeFileSync(join(cwd, "app", "main"), "present\n");
	writeFileSync(join(cwd, "lib", "caller"), "removed\n");
	git("add", "app", "lib");
	git("commit", "-qm", "Add caller");
	git("config", "uploadpack.allowFilter", "true");
	const clone = join(cwd, "clone");
	git("clone", "-q", "--filter=blob:none", "--sparse", `file://${cwd}`, clone);
	git("-C", clone, "sparse-checkout", "set", "app");
	const head = git("rev-parse", "HEAD");
	assert.match(await grep(clone, head, { pattern: "removed" }), /^\[.*some files could not be searched.*\]\nNo matches$/);
	assert.match(await grep(clone, head, { pattern: "present" }), /^\[.*some files could not be searched.*\]\napp\/main:1:present\n$/);
	assert.equal(await grep(clone, head, { pattern: "present", path: "app" }), "app/main:1:present\n");
	assert.equal(await grep(cwd, head, { pattern: "removed" }), "lib/caller:1:removed\n");

	// Too many missing files stop Git before it reaches the last one, which is available.
	const missing = Array.from({ length: 12000 }, (_, i) => `100644 blob ${"1".repeat(40)}\t${"a".repeat(200)}${i}`);
	const input = [...missing, `100644 blob ${git("rev-parse", "HEAD:app/main")}\tz`].join("\n") + "\n";
	const tree = execFileSync("git", ["mktree", "--missing"], { cwd, encoding: "utf8", input }).trim();
	const large = git("commit-tree", tree, "-m", "Many missing files");
	assert.match(await grep(cwd, large, { pattern: "present" }), /^\[.*stopped early.*narrower path.*\]\n/);
	assert.equal(await grep(cwd, large, { pattern: "present", path: "z" }), "z:1:present\n");
});

test("find streams past 4 MiB of unrelated paths and bounds broad results", async t => {
	const { cwd, git } = await fixture(t);
	const tree = (entries: string[]) => execFileSync("git", ["mktree"], { cwd, encoding: "utf8", input: entries.join("\n") + "\n" }).trim();
	const blob = git("rev-parse", "HEAD:code");
	// Reuse the same subtree to exercise a large listing without creating thousands of files.
	const subtree = tree(Array.from({ length: 200 }, (_, i) => `100644 blob ${blob}\t${"x".repeat(110)}${i}`));
	const root = tree([...Array.from({ length: 200 }, (_, i) => `040000 tree ${subtree}\tdir${i}`), `100644 blob ${blob}\tzzz.ts`]);
	const sha = git("commit-tree", root, "-m", "large tree");
	assert.equal(await listTree(cwd, sha, ".", "*.ts"), "zzz.ts");
	const broad = await listTree(cwd, sha, ".", "*");
	assert.ok(broad.length > inspectionLimit && broad.length < inspectionLimit + 150);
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

test("ancestry errors other than a missing old object propagate", async t => {
	const { cwd, git, head } = await fixture(t);
	const signal = new AbortController().signal;
	await assert.rejects(ancestor(cwd, git("rev-parse", "HEAD:code"), head, signal), /merge-base/);
	await assert.rejects(ancestor(cwd, head, "missing", signal), /merge-base/);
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

test("generated text stays compact without a binary limit, even alongside normal source changes", async t => {
	const { git, cwd, run } = await fixture(t);
	writeFileSync(join(cwd, ".gitattributes"), "*.profile linguist-generated=true -diff\n");
	writeFileSync(join(cwd, "old.profile"), "old output\n");
	writeFileSync(join(cwd, "checksum.profile"), "first\n");
	git("add", ".");
	git("commit", "-qm", "initial profiles");
	const base = git("rev-parse", "HEAD");
	git("rm", "old.profile");
	writeFileSync(join(cwd, "checksum.profile"), "second\n");
	writeFileSync(join(cwd, "new output.profile"), "generated output\n".repeat(30000));
	writeFileSync(join(cwd, "code"), "changed source\n");
	git("add", ".");
	git("commit", "-qm", "regenerate profiles");
	// The diff still uses the pinned attributes and content.
	writeFileSync(join(cwd, ".gitattributes"), "*.profile -diff\n");
	writeFileSync(join(cwd, "checksum.profile"), "dirty\0data");
	const result = await run(async ({ inspection }) => {
		const diff = await inspection.inspect({ operation: "diff" });
		assert.match(diff, /Binary files .*old\.profile/);
		assert.match(diff, /Binary files .*checksum\.profile/);
		assert.match(diff, /Binary files .*new output\.profile/);
		assert.doesNotMatch(diff, /generated output/);
		assert.match(diff, /\+changed source/);
		return done;
	}, { base });
	assert.equal(result.outcome, "clean", result.summary);
	assert.deepEqual(result.limits, []);
});

test("binary notices allow a clean review but actual inspection gaps still block it", async t => {
	const { git, cwd, run } = await fixture(t);
	writeFileSync(join(cwd, "icon"), Buffer.from([0, 1, 2, 255, 0]));
	git("add", "icon");
	git("commit", "-qm", "binary");
	const gap = await run(async ({ inspection }) => {
		assert.match(await inspection.inspect({ operation: "diff" }), /Binary files .*icon/);
		return { ...done, limits: ["Cannot decode icon"], blocked: true };
	});
	assert.equal(gap.outcome, "incomplete");
	assert.deepEqual(gap.limits, ["Cannot decode icon"]);
	assert.equal(gap.blocked, true);
	const checked = await run(async () => done);
	assert.equal(checked.outcome, "clean");
	assert.equal(checked.round, 1);
	assert.deepEqual(checked.limits, []);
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

test("snapshot reads cover each 200-line boundary", async t => {
	const { cwd, change } = await fixture(t);
	const sha = change(Array.from({ length: 401 }, (_, i) => "line" + (i + 1)).join("\n"));
	const first = await readBlob(cwd, sha, "code", 1);
	assert.match(first, /200: line200$/);
	assert.match(await readBlob(cwd, sha, "code", 201), /201: line201\n[\s\S]*400: line400$/);
});

test("ambiguous defaults and empty patches fail before calling reviewer", async t => {
	const { git, run, cwd } = await fixture(t);
	git("branch", "master", "main");
	await assert.rejects(defaultTarget(cwd), /unambiguous/);
	await assert.rejects(commit(cwd, "--help"));
	await assert.rejects(run(async () => done, { base: "HEAD" }), /No committed/);
});

test("SVG notices cover only the requested paths and preserve rename metadata and pinned reads", async t => {
	const { cwd, git, head } = await fixture(t);
	const icon = "old icon.SVG";
	writeFileSync(join(cwd, icon), "<svg>\n<path/>\n</svg>\n");
	git("add", icon);
	git("commit", "-qm", "Add icon");
	const base = git("rev-parse", "HEAD");
	const only = await gitInspector(cwd, head, base);
	assert.match(await only.inspect({ operation: "diff" }), /SVG diff omitted: \+3 -0/);
	assert.equal(only.remaining.size, 0);

	git("mv", icon, "new.xml");
	writeFileSync(join(cwd, "new.xml"), "<svg>\n<rect/>\n</svg>\n");
	writeFileSync(join(cwd, "a\tb.svg"), "hidden\n");
	writeFileSync(join(cwd, "icon.svg.ts"), "visible\n");
	git("add", ".");
	git("commit", "-qm", "Move icon and change source");
	const tip = git("rev-parse", "HEAD");
	const { inspect, remaining } = await gitInspector(cwd, base, tip);
	assert.match(await inspect({ operation: "changes" }), /old icon.SVG\tnew.xml/);
	assert.match(await inspect({ operation: "diff", path: icon }), /SVG diff omitted: \+0 -3/);
	assert.ok(!remaining.has(icon) && remaining.has("new.xml"));
	const diff = await inspect({ operation: "diff" });
	assert.match(diff, /rename from old icon.SVG\nrename to new.xml/);
	assert.equal(diff.match(/SVG diff omitted/g)?.length, 2);
	assert.doesNotMatch(diff, /hidden|<rect|<path/);
	assert.match(diff, /\+visible/);
	assert.match(await readBlob(cwd, tip, "a\tb.svg", 1), /hidden/);
	assert.equal(remaining.size, 0);

	git("mv", "a\tb.svg", "moved.svg");
	git("commit", "-qm", "Rename without changing content");
	const rename = await gitInspector(cwd, tip, git("rev-parse", "HEAD"));
	const metadata = await rename.inspect({ operation: "diff" });
	assert.match(metadata, /rename to moved\.svg/);
	assert.doesNotMatch(metadata, /omitted/);
	assert.equal(rename.remaining.size, 0);
});

test("line cutoff counts additions plus removals, not context, headers or hunk content resembling headers", async t => {
	const { cwd, change } = await fixture(t);
	const base = change("old\n".repeat(500));
	const tip = change("+++ new\n".repeat(499) + "diff --git a/foo.svg b/foo.svg\n");
	const large = await gitInspector(cwd, base, tip);
	assert.match(await large.inspect({ operation: "diff" }), /Large diff omitted: \+500 -500/);
	const below = await gitInspector(cwd, base, change("+++ new\n".repeat(498) + "diff --git a/foo.svg b/foo.svg\n"));
	assert.match(await below.inspect({ operation: "diff" }), /\+diff --git a\/foo.svg b\/foo.svg/);
});

test("character cutoff applies to the complete file patch before pagination", async t => {
	const { cwd, git, head, change } = await fixture(t);
	git("config", "core.abbrev", "40");
	const probe = change("x");
	const overhead = git("diff", head, probe).length; // trim removes the trailing newline, offsetting the one x.
	const atSize = (size: number) => gitInspector(cwd, head, change("x".repeat(size - overhead)));
	const below = await atSize(63999);
	assert.match(await below.inspect({ operation: "diff" }), /Continue with page 2/);
	const exact = await atSize(64000);
	assert.match(await exact.inspect({ operation: "diff", path: "code" }), /Large diff omitted: \+1 -1, 64000 characters/);
	assert.equal(exact.remaining.size, 0);
});

test("paged diffs reproduce the pinned patch even when Git order changes after page one", async t => {
	const { cwd, git, head } = await fixture(t);
	for (const name of ["first", "last"]) {
		writeFileSync(join(cwd, name), Array.from({ length: 900 }, (_, i) => `${name} distinct line ${i}\n`).join(""));
	}
	git("add", "first", "last");
	git("commit", "-qm", "Add two large files");
	const tip = git("rev-parse", "HEAD");
	const patch = () => git("diff", "--no-color", "--unified=3", head, tip, "--") + "\n";
	const expected = patch();
	writeFileSync(join(cwd, "order"), "last\n");
	for (const reorder of [false, true]) {
		const { inspect, remaining } = await gitInspector(cwd, head, tip);
		let assembled = "";
		for (let page = 1; ; page++) {
			const output = await inspect({ operation: "diff", page });
			assert.ok(output.length <= pageLimit);
			const notice = `\n[Continue with page ${page + 1} and the same arguments.]`;
			if (!output.endsWith(notice)) {
				assembled += output;
				break;
			}
			assembled += output.slice(0, -notice.length);
			assert.equal(remaining.size, 2);
			if (reorder && page === 1) {
				git("config", "diff.orderFile", "order");
				assert.notEqual(patch(), expected);
			}
		}
		assert.equal(assembled, expected);
		assert.equal(remaining.size, 0);
	}
});

test("a changed diff prefix requires restarting coverage for that scope", async t => {
	const { cwd, git, head, change } = await fixture(t);
	const tip = change("longer line for pagination, padded to fill one large page\n".repeat(800));
	const { inspect, remaining } = await gitInspector(cwd, head, tip);
	const diff = (page: number) => inspect({ operation: "diff", path: "code", page });
	git("config", "diff.noprefix", "false");
	assert.match(await diff(1), /Continue with page 2/);
	git("config", "diff.noprefix", "true");
	assert.match(await diff(2), /restart from page 1/i);
	assert.deepEqual([...remaining], ["code"]);
	await diff(1);
	await diff(2);
	assert.equal(remaining.size, 0);
});

test("large patches are requested in pages; skipping a page cannot complete a diff", async t => {
	const { run, cwd, git } = await fixture(t);
	for (let i = 0; i < 8; i++) writeFileSync(join(cwd, `part-${i}`), "x".repeat(50000) + "end\n");
	git("add", ".");
	git("commit", "-qm", "Large aggregate patch");
	const result = await run(async ({ inspection: { inspect, remaining } }) => {
		const diff = (page: number) => inspect({ operation: "diff", page });
		assert.match(await diff(1), /Continue with page 2/);
		assert.match(await diff(11), /end\n$/);
		assert.equal(remaining.size, 9);
		for (let page = 2; page <= 11; page++) await diff(page);
		assert.equal(remaining.size, 0);
		return done;
	});
	assert.equal(result.outcome, "clean");
});

test("on-demand diffs deliver both rename sides, submodules and suspect text without imposing limits", async t => {
	const { cwd, git, run, head } = await fixture(t);
	git("mv", "code", "renamed");
	writeFileSync(join(cwd, "odd"), Buffer.from([0xff, 10]));
	git("add", "odd");
	git("update-index", "--add", "--cacheinfo", `160000,${head},module`);
	git("commit", "-qm", "Move code and add module");
	const result = await run(async ({ inspection: { inspect, remaining } }) => {
		assert.match(await inspect({ operation: "changes" }), /R100\tcode\trenamed/);
		await inspect({ operation: "diff", path: "renamed" });
		assert.deepEqual([...remaining].sort(), ["code", "module", "odd"]);
		const diff = await inspect({ operation: "diff" });
		assert.match(diff, /Subproject commit/);
		assert.match(diff, /\uFFFD/);
		assert.equal(remaining.size, 0);
		return done;
	}, { base: head });
	assert.equal(result.outcome, "clean", result.summary);
	assert.deepEqual(result.limits, []);
});

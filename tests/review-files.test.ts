import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { readBlob } from "../src/git.ts";
import { history } from "../src/history.ts";
import { done, fixture, issue } from "./review-helpers.ts";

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

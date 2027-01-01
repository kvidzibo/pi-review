import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { ancestor, diffSize, gitInspector, grep, inspectionLimit, listTree, pageLimit, readBlob, worktree } from "../src/git.ts";
import { done, fixture } from "./review-helpers.ts";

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

test("ancestry errors other than a missing old object propagate", async t => {
	const { cwd, git, head } = await fixture(t);
	const signal = new AbortController().signal;
	await assert.rejects(ancestor(cwd, git("rev-parse", "HEAD:code"), head, signal), /merge-base/);
	await assert.rejects(ancestor(cwd, head, "missing", signal), /merge-base/);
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

test("snapshot reads cover each 200-line boundary", async t => {
	const { cwd, change } = await fixture(t);
	const sha = change(Array.from({ length: 401 }, (_, i) => "line" + (i + 1)).join("\n"));
	const first = await readBlob(cwd, sha, "code", 1);
	assert.match(first, /200: line200$/);
	assert.match(await readBlob(cwd, sha, "code", 201), /201: line201\n[\s\S]*400: line400$/);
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

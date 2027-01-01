import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { history, save } from "../src/history.ts";
import { defaults } from "../src/schema.ts";

test("cancelling range discovery stops Git and releases the lock without an attempt", { skip: process.platform === "win32" }, async t => {
	const cwd = mkdtempSync(join(tmpdir(), "pi-review-range-"));
	t.after(() => rmSync(cwd, { recursive: true, force: true }));
	const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.org",
		"-c", "commit.gpgSign=false", ...args], { cwd, encoding: "utf8" }).trim();
	git("init", "-q", "-b", "main");
	git("commit", "--allow-empty", "-qm", "initial");
	git("checkout", "-qb", "feature");
	writeFileSync(join(cwd, "code"), "change");
	git("add", "code");
	git("commit", "-qm", "change");
	git("remote", "add", "origin", ".");
	const base = git("rev-parse", "main"), missing = "f".repeat(base.length);

	// git.ts snapshots PATH at import. Only its subprocesses should use the shim.
	const path = process.env.PATH;
	process.env.PATH = `${cwd}:${path}`;
	const { review } = await import("../src/review.ts").finally(() => { process.env.PATH = path; });
	const shim = join(cwd, "git"), stalled = join(cwd, "stalled"), queries = join(cwd, "queries");
	const dir = join(cwd, ".git", "pi-review");
	const reviewer = t.mock.fn(async () => ({ summary: "Done", limits: [] }));
	const run = (signal = new AbortController().signal) => review({ cwd, dir }, {}, defaults, "fake/test", signal, reviewer);
	await run();
	const pruned = { ...history(dir)[0], head: missing };
	for (const query of ["symbolic-ref -q HEAD", "remote", "symbolic-ref -q refs/remotes/origin/HEAD", "for-each-ref",
		"refs/heads/main^{commit}", "HEAD^{commit}", `merge-base ${base}`, `rev-parse ${base}^{tree}`,
		`merge-base ${missing}`, "cat-file -e"]) {
		await t.test(query, async t => {
			const before = query.includes(missing) || query === "cat-file -e" ? [pruned] : [];
			save(dir, before);
			reviewer.mock.resetCalls();
			t.after(() => {
				rmSync(shim, { force: true });
				rmSync(stalled, { force: true });
			});
			writeFileSync(shim, `#!/bin/sh
echo "$*" >> queries
case "$*" in *"${query}"*) echo $$ > pid; mv pid stalled; exec sleep 5;; esac
export PATH=\${PATH#*:}
exec git "$@"
`, { mode: 0o755 });
			const controller = new AbortController();
			const pending = run(controller.signal);
			while (!existsSync(stalled)) await Promise.race([delay(10), pending.then(() => assert.fail("query never stalled"))]);
			const pid = Number(readFileSync(stalled, "utf8"));
			const calls = readFileSync(queries, "utf8");
			const start = performance.now();
			controller.abort();
			await assert.rejects(pending, { name: "AbortError" });
			assert.ok(performance.now() - start < 2000, "should not wait for stalled Git");
			assert.equal(readFileSync(queries, "utf8"), calls);
			assert.equal(reviewer.mock.callCount(), 0);
			assert.deepEqual(history(dir), before);
			rmSync(shim);
			assert.equal((await run()).status, "completed");
			assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
		});
	}
	await t.test("a checkout during setup is refused instead of saved under the wrong branch", async () => {
		git("branch", "other", "main");
		for (const [from, to] of [["feature", "other"], ["--detach", "feature"]]) {
			git("checkout", "-q", from);
			save(dir, []);
			writeFileSync(shim, `#!/bin/sh
export PATH=\${PATH#*:}
case "$*" in *"HEAD^{commit}"*) git checkout -q ${to};; esac
exec git "$@"
`, { mode: 0o755 });
			await assert.rejects(run(), /The branch changed while the review was starting/);
			assert.deepEqual(history(dir), []);
			rmSync(shim);
		}
	});
});

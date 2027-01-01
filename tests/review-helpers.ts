import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext } from "node:test";
import { gitInspector, worktree } from "../src/git.ts";
import { review, type Reviewer } from "../src/review.ts";
import { defaults, type Issue, type Input } from "../src/schema.ts";

export async function fixture(t: TestContext, settings: Partial<typeof defaults> = {}) {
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

export const done = { summary: "Assessed patch", limits: [] };
export const issue: Issue = { disposition: "blocking", severity: "high", title: "Broken <img> @user", evidence: "trigger and impact", file: "code", line: 1 };

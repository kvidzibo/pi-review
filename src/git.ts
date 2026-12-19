import { execFile } from "node:child_process";
import { join, resolve } from "node:path";
import { promisify } from "node:util";

const exec = promisify(execFile);
const env: NodeJS.ProcessEnv = { ...process.env, GIT_NO_LAZY_FETCH: "1", GIT_OPTIONAL_LOCKS: "0" };
for (const key of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR", "GIT_PREFIX"]) delete env[key];

export async function git(cwd: string, args: string[], allowOne = false) {
	try {
		const { stdout } = await exec("git", ["--no-pager", "--no-replace-objects", "-c", "core.fsmonitor=false", ...args],
			{ cwd, env, timeout: 15000, maxBuffer: 4 * 1024 * 1024, encoding: "utf8" });
		return stdout;
	} catch (error) {
		if (allowOne && (error as { code?: number }).code === 1) return "";
		throw error;
	}
}

export async function worktree(parent: string, path = ".") {
	// Pi groups sessions by the requested directory, which may be below the Git root.
	const sessionCwd = resolve(parent, path);
	const cwd = (await git(sessionCwd, ["rev-parse", "--show-toplevel"])).replace(/\n$/, "");
	const dir = join((await git(cwd, ["rev-parse", "--absolute-git-dir"])).replace(/\n$/, ""), "pi-review");
	return { cwd, dir, sessionCwd };
}
export async function commit(cwd: string, ref: string) {
	return (await git(cwd, ["rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`])).trim();
}
export async function branch(cwd: string) {
	return (await git(cwd, ["symbolic-ref", "-q", "HEAD"], true)).trim() || "detached";
}
export async function defaultTarget(cwd: string) {
	const remotes = (await git(cwd, ["remote"])).trim().split("\n").filter(Boolean);
	if (remotes.length === 1) {
		const target = (await git(cwd, ["symbolic-ref", "-q", `refs/remotes/${remotes[0]}/HEAD`], true)).trim();
		if (target) return target;
	}
	const names = (await git(cwd, ["for-each-ref", "--format=%(refname)", "refs/heads", "refs/remotes"]))
		.split("\n").filter(ref => /^refs\/(heads|remotes\/[^/]+)\/(main|master)$/.test(ref));
	if (names.length !== 1) throw new Error("No unambiguous default branch. Supply base explicitly.");
	return names[0];
}
export async function ancestor(cwd: string, old: string, head: string) {
	return (await git(cwd, ["merge-base", old, head], true)).trim() === old;
}

export async function patch(cwd: string, base: string, head: string) {
	const args = ["diff", "--no-ext-diff", "--no-textconv", "--no-color", "--ignore-submodules=none", "--submodule=short"];
	const diff = await git(cwd, [...args, "--patch", base, head, "--"]);
	if (!diff) throw new Error("No committed changes in the selected range.");
	if (Buffer.byteLength(diff) > 384 * 1024) throw new Error("Diff exceeds 384 KiB. No partial diff was sent.");
	const stats = await git(cwd, [...args, "--numstat", base, head, "--"]);
	const limits: string[] = [];
	if (/^-\t-\t/m.test(stats)) limits.push("Binary changes cannot be reviewed as text.");
	if (/^[+-]Subproject commit /m.test(diff)) limits.push("Submodule contents not inspected.");
	if (diff.includes("\uFFFD")) limits.push("Diff may contain non-UTF-8 data.");
	return { diff, limits };
}

// Do not consult the filesystem, follow symlinks, or expose arbitrary revisions.
export async function readBlob(cwd: string, sha: string, path: string, start: number) {
	if (path.split("/").some(part => !part || part === "." || part === "..")) throw new Error("Expected a repository-relative path.");
	const blob = await git(cwd, ["cat-file", "blob", `${sha}:${path}`]);
	if (blob.includes("\0")) throw new Error("Not a text file.");
	const lines = blob.replace(/\n$/, "").split("\n");
	return `${lines.length} lines. From line ${start}:\n` + lines.slice(start - 1, start + 199).map((line, i) => `${start + i}: ${line}`).join("\n");
}
export async function search(cwd: string, sha: string, query: string) {
	return (await git(cwd, ["grep", "--no-textconv", "-n", "-I", "-F", "-e", query, sha, "--"], true)).replaceAll(`${sha}:`, "") || "No matches";
}

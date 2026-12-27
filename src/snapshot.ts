import { mkdtempSync, rmSync } from "node:fs";
import { readFile, realpath, stat } from "node:fs/promises";
import { dirname, join, parse, relative, resolve, sep } from "node:path";
import { git } from "./git.ts";

// Every page must be read, so stay well within the reviewer's turn limit.
const maxBytes = 256 * 1024;

async function readDocument(path: string) {
	const info = await stat(path);
	if (!info.isFile()) throw new Error(`Not a regular file: ${path}`);
	if (info.size > maxBytes) throw new Error("Review files exceed 256 KiB in total.");
	const content = await readFile(path);
	let text: string | undefined;
	try { text = new TextDecoder("utf-8", { fatal: true }).decode(content); } catch { /* Report it below. */ }
	if (text === undefined || text.includes("\0")) throw new Error(`Not a UTF-8 text file: ${path}`);
	if (!text.trim()) throw new Error(`Empty file: ${path}`);
	return content;
}

// Files in this worktree keep their path. Others, including nested repositories, can't collide with it.
async function snapshotPath(cwd: string, path: string, signal: AbortSignal) {
	const root = await git(dirname(path), ["rev-parse", "--show-toplevel"], false, signal).catch(() => "");
	signal.throwIfAborted();
	const inside = root.replace(/\n$/, "") === cwd;
	const name = inside ? relative(await realpath(cwd), path) : join(".pi-review", path.slice(parse(path).root.length));
	return name.split(sep).join("/");
}

// Pin the named files on top of HEAD without touching the index, worktree or refs.
// The base is the same tree without them, so the diff is their entire content.
export async function snapshotFiles(cwd: string, dir: string, from: string, files: string[], commit: string, signal: AbortSignal) {
	const documents = new Map<string, { path: string; content: Buffer }>();
	let size = 0;
	for (const file of files) {
		const path = await realpath(resolve(from, file));
		const content = await readDocument(path);
		const name = await snapshotPath(cwd, path, signal);
		const known = documents.get(name);
		if (known?.path === path) continue;
		if (known) throw new Error(`Review these files separately; both map to ${name}: ${known.path}, ${path}`);
		if ((size += content.length) > maxBytes) throw new Error("Review files exceed 256 KiB in total.");
		documents.set(name, { path, content });
	}
	const paths = [...documents.keys()].sort();
	const temp = mkdtempSync(join(dir, "snapshot-"));
	const env = {
		GIT_INDEX_FILE: join(temp, "index"),
		// Fixed metadata gives an unchanged snapshot the same SHA, so repeated gaps are recognized.
		...Object.fromEntries(["AUTHOR", "COMMITTER"].flatMap(who => [
			[`GIT_${who}_NAME`, "pi-review"], [`GIT_${who}_EMAIL`, "pi-review@localhost"], [`GIT_${who}_DATE`, "@0 +0000"],
		])),
	};
	const run = async (args: string[], input?: Buffer) =>
		(await git(cwd, ["-c", "core.splitIndex=false", "-c", "core.hooksPath=/dev/null", ...args], false, signal, { env, input })).trim();
	// Partial clones can lack unrelated blobs.
	const commitTree = async (parent: string) =>
		run(["commit-tree", await run(["write-tree", "--missing-ok"]), "-p", parent, "-m", "Review files"]);
	try {
		await run(["read-tree", commit]);
		for (const [path, { content }] of documents) {
			const blob = await run(["hash-object", "-w", "--stdin"], content);
			// Without --replace, Git refuses a file/directory conflict instead of dropping evidence from HEAD.
			await run(["update-index", "--add", "--cacheinfo", `100644,${blob},${path}`]);
		}
		const tree = await run(["write-tree", "--missing-ok"]);
		await run(["update-index", "--force-remove", "--", ...paths]);
		const base = await commitTree(commit);
		const head = await run(["commit-tree", tree, "-p", base, "-m", "Review files"]);
		return { base, head, paths };
	} finally { rmSync(temp, { recursive: true, force: true }); }
}

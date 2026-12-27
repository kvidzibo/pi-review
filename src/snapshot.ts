import { mkdtempSync, rmSync } from "node:fs";
import { readFile, realpath, stat } from "node:fs/promises";
import { dirname, isAbsolute, join, parse, relative, sep } from "node:path";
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

// Files in this worktree keep their path. Others, including nested repositories, are named by absolute path.
// Files already under this directory are too, so different files never share a name.
const external = ".pi-review";
async function snapshotPath(cwd: string, path: string, signal: AbortSignal) {
	const root = await git(dirname(path), ["rev-parse", "--show-toplevel"], false, signal).catch(() => "");
	signal.throwIfAborted();
	const local = root.replace(/\n$/, "") === cwd ? relative(await realpath(cwd), path) : undefined;
	const name = local && local.split(sep)[0] !== external ? local : join(external, path.slice(parse(path).root.length));
	return name.split(sep).join("/");
}

// Pin the named files on top of HEAD without touching the index, worktree or refs.
// The base is the same tree without them, so the diff is their entire content.
export async function snapshotFiles(cwd: string, dir: string, from: string, files: string[], commit: string, signal: AbortSignal) {
	const documents = new Map<string, Buffer>();
	let size = 0;
	for (const file of files) {
		// Don't normalize first: ".." after a directory symlink starts from the link's target.
		const path = await realpath(isAbsolute(file) ? file : from + sep + file);
		const content = await readDocument(path);
		const name = await snapshotPath(cwd, path, signal);
		if (documents.has(name)) continue; // The same file through another path.
		if ((size += content.length) > maxBytes) throw new Error("Review files exceed 256 KiB in total.");
		documents.set(name, content);
	}
	const paths = [...documents.keys()].sort();
	if (paths.some(path => path.startsWith(external + "/")) && await git(cwd, ["ls-tree", commit, "--", external], false, signal)) {
		throw new Error(`HEAD tracks ${external}, which is reserved for review files from outside the worktree.`);
	}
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
		for (const [path, content] of documents) {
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

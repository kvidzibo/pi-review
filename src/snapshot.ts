import { createReadStream, existsSync, mkdtempSync, rmSync } from "node:fs";
import { lstat, realpath, stat } from "node:fs/promises";
import { dirname, isAbsolute, join, parse, relative, resolve, sep } from "node:path";
import { git } from "./git.ts";

// Every page must be read, so stay well within the reviewer's turn limit.
const maxBytes = 256 * 1024;
const maxFiles = 20;
const oversized = `Review files exceed ${maxBytes / 1024} KiB in total.`;

async function readDocument(path: string): Promise<Buffer | "not UTF-8 text" | "empty"> {
	const chunks: Buffer[] = [];
	for await (const chunk of createReadStream(path, { end: maxBytes })) chunks.push(chunk); // One byte past the limit.
	const content = Buffer.concat(chunks);
	const truncated = content.length > maxBytes;
	let text: string | undefined;
	try { text = new TextDecoder("utf-8", { fatal: true }).decode(content, { stream: truncated }); } catch { /* Report it below. */ }
	if (text === undefined || text.includes("\0")) return "not UTF-8 text";
	if (truncated) throw new Error(oversized);
	return text.trim() ? content : "empty";
}

interface Entry { path: string; skip?: string }

// Git applies the ignore rules. A folder that is itself ignored was named deliberately, so include everything in it.
async function* listFolder(dir: string, scratch: string, signal: AbortSignal): AsyncGenerator<Entry> {
	let env: Record<string, string> = { LC_ALL: "C" }; // Error messages are matched below and in git().
	const root = await git(dir, ["rev-parse", "--show-toplevel"], false, signal, { env }).catch(error => {
		if (!/not a git repository/.test(error.stderr)) throw error;
	});
	let ignored = false;
	if (root === undefined) {
		// Outside a repository, an empty one still applies .gitignore files.
		await git(dir, ["init", "-q", "--bare", "--template=", scratch], false, signal);
		env = { ...env, GIT_DIR: scratch, GIT_WORK_TREE: dir };
	} else {
		const top = root.replace(/\n$/, ""), path = relative(top, dir);
		// Without --no-index, a tracked file inside would hide the folder's own rule. A leading ./ keeps the name literal.
		ignored = !!path && !!await git(top, ["check-ignore", "--no-index", "--", "./" + path], true, signal);
	}
	const list = await git(dir, ["ls-files", "-z", "--cached", "--others", ...(ignored ? [] : ["--exclude-standard"])], false, signal, { env });
	for (const name of new Set(list.split("\0").filter(Boolean))) {
		const path = resolve(dir, name);
		const info = await lstat(path).catch(error => {
			if (!["ENOENT", "ENOTDIR"].includes(error.code)) throw error;
		});
		if (!info) {
			if (name.includes("\ufffd")) throw new Error(`File name is not UTF-8: ${path}`);
			continue; // Deleted but still tracked.
		}
		// Following links could include ignored files or ones outside the folder.
		if (info.isSymbolicLink() || await realpath(path) !== path) yield { path, skip: "symlink" };
		else if (info.isFile()) yield { path };
		else if (path !== dir && existsSync(join(path, ".git"))) yield* listFolder(path, scratch, signal); // Nested repository.
		else yield { path, skip: "submodule not checked out" };
	}
}

// Files in this worktree keep their path. Others, including nested repositories, are named by absolute path.
// Files already under this directory are too, so different files never share a name.
const external = ".pi-review";
async function snapshotPath(cwd: string, path: string, signal: AbortSignal, folder = false) {
	const root = await git(folder ? path : dirname(path), ["rev-parse", "--show-toplevel"], false, signal).catch(() => "");
	signal.throwIfAborted();
	const local = root.replace(/\n$/, "") === cwd ? relative(await realpath(cwd), path) : undefined;
	const name = local !== undefined && local.split(sep)[0] !== external ? local : join(external, path.slice(parse(path).root.length));
	return (folder ? `${name || "."}/` : name).split(sep).join("/");
}

// Pin the named files and folders on top of HEAD without touching the index, worktree or refs.
// The base is the same tree without them, so the diff is their entire content.
export async function snapshotFiles(cwd: string, dir: string, from: string, files: string[], commit: string, signal: AbortSignal) {
	const documents = new Map<string, Buffer>();
	const names = new Set<string>(); // What was named, so a folder keeps its identity when its contents change.
	const skipped = new Set<string>();
	let size = 0;
	const add = async (name: string, content: Buffer) => {
		if (documents.has(name)) return; // The same file through another path.
		if ((size += content.length) > maxBytes) throw new Error(oversized);
		documents.set(name, content);
		if (documents.size > maxFiles) throw new Error(`Review has more than ${maxFiles} text files. Name a smaller folder or specific files.`);
	};
	const temp = mkdtempSync(join(dir, "snapshot-"));
	try {
		for (const file of files) {
			// Don't normalize first: ".." after a directory symlink starts from the link's target.
			const path = await realpath(isAbsolute(file) ? file : from + sep + file);
			const info = await stat(path);
			const name = await snapshotPath(cwd, path, signal, info.isDirectory());
			names.add(name);
			if (info.isDirectory()) {
				let found = false;
				for await (const entry of listFolder(path, join(temp, "empty.git"), signal)) {
					signal.throwIfAborted();
					const content = entry.skip ?? await readDocument(entry.path);
					if (typeof content === "string") {
						skipped.add(`${name === "./" ? "" : name}${relative(path, entry.path).split(sep).join("/")} (${content})`);
						continue;
					}
					found = true;
					await add(await snapshotPath(cwd, entry.path, signal), content);
				}
				if (!found) throw new Error(`No text files to review in folder: ${path}. Name Git-ignored files directly.`);
				continue;
			}
			if (!info.isFile()) throw new Error(`Not a regular file or folder: ${path}`);
			const content = await readDocument(path);
			if (content === "empty") throw new Error(`Empty file: ${path}`);
			if (typeof content === "string") throw new Error(`Not a UTF-8 text file: ${path}`);
			await add(name, content);
		}
		return { ...await pin(cwd, temp, documents, commit, signal), names: [...names].sort(), skipped: [...skipped].sort() };
	} finally { rmSync(temp, { recursive: true, force: true }); }
}

async function pin(cwd: string, temp: string, documents: Map<string, Buffer>, commit: string, signal: AbortSignal) {
	const paths = [...documents.keys()].sort();
	if (paths.some(path => path.startsWith(external + "/")) && await git(cwd, ["ls-tree", commit, "--", external], false, signal)) {
		throw new Error(`HEAD tracks ${external}, which is reserved for review files from outside the worktree.`);
	}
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
	return { base, head };
}

import { createReadStream, existsSync, mkdtempSync, rmSync } from "node:fs";
import { lstat, readdir, realpath, stat } from "node:fs/promises";
import { dirname, isAbsolute, join, parse, relative, resolve, sep } from "node:path";
import { git } from "./git.ts";

// Every page must be read, so stay well within the reviewer's turn limit.
const maxBytes = 256 * 1024;
const maxFiles = 20;
const oversized = `Review files exceed ${maxBytes / 1024} KiB in total.`;

async function readDocument(path: string, signal: AbortSignal): Promise<Buffer | "not UTF-8 text" | "empty"> {
	const decoder = new TextDecoder("utf-8", { fatal: true });
	const chunks: Buffer[] = [];
	let size = 0, blank = true;
	// Check all of a large file. It only counts against the limit if it's text.
	const inspect = (text: string) => {
		if (text.includes("\0")) throw new TypeError("Binary file");
		blank &&= !text.trim();
	};
	try {
		for await (const chunk of createReadStream(path, { signal })) {
			inspect(decoder.decode(chunk, { stream: true }));
			if ((size += chunk.length) <= maxBytes) chunks.push(chunk);
		}
		inspect(decoder.decode());
	} catch (error) {
		if (error instanceof TypeError) return "not UTF-8 text";
		throw error;
	}
	if (blank) return "empty";
	if (size > maxBytes) throw new Error(oversized);
	return Buffer.concat(chunks);
}

interface Entry { path: string; skip?: string }

// Git applies the ignore rules. A folder that is itself ignored was named deliberately, so include everything in it.
async function* listFolder(dir: string, scratch: string, signal: AbortSignal, ignored = false): AsyncGenerator<Entry> {
	let env: Record<string, string> = { LC_ALL: "C" }; // Error messages are matched below and in git().
	const root = await git(dir, ["rev-parse", "--show-toplevel"], false, signal, { env }).catch(error => {
		if (!/not a git repository/.test(error.stderr)) throw error;
	});
	if (root === undefined) {
		// Outside a repository, an empty one still applies .gitignore files.
		await git(dir, ["init", "-q", "--bare", "--template=", scratch], false, signal);
		env = { ...env, GIT_DIR: scratch, GIT_WORK_TREE: dir };
	} else {
		const top = root.replace(/\n$/, ""), path = relative(top, dir);
		// Without --no-index, a tracked file inside would hide the folder's own rule. A leading ./ keeps the name literal.
		ignored ||= !!path && !!await git(top, ["check-ignore", "--no-index", "--", "./" + path], true, signal, { env, complete: true });
	}
	const list = await git(dir, ["ls-files", "-z", "--cached", "--others", ...(ignored ? [] : ["--exclude-standard"])], false, signal, { env, complete: true });
	for (const name of new Set(list.split("\0").filter(Boolean))) {
		if (name.includes("\ufffd")) throw new Error(`Unsupported characters in file name: ${resolve(dir, name)}`);
		const path = resolve(dir, name);
		const info = await lstat(path).catch(error => {
			if (!["ENOENT", "ENOTDIR"].includes(error.code)) throw error;
		});
		if (!info) continue; // Deleted but still tracked.
		// Following links could include ignored files or ones outside the folder.
		if (info.isSymbolicLink() || await realpath(path) !== path) yield { path, skip: "symlink" };
		else if (info.isFile()) yield { path };
		else if (path !== dir && existsSync(join(path, ".git"))) yield* listFolder(path, scratch, signal, ignored); // Nested repository.
		else if ((await readdir(path)).length) throw new Error(`Submodule has files but is not a repository: ${path}`);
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
	const { root: volume } = parse(path); // Windows drives must stay distinct, but a colon isn't allowed.
	const name = local !== undefined && local.split(sep)[0] !== external ? local : join(external, volume.replace(":", ""), path.slice(volume.length));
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
					const content = entry.skip ?? await readDocument(entry.path, signal);
					if (typeof content === "string") {
						skipped.add(`${name === "./" ? "" : name}${relative(path, entry.path).split(sep).join("/")} (${content})`);
						continue;
					}
					found = true;
					await add(await snapshotPath(cwd, entry.path, signal), content);
				}
				if (!found) skipped.add(`${name} (no text files)`);
				continue;
			}
			if (!info.isFile()) throw new Error(`Not a regular file or folder: ${path}`);
			const content = await readDocument(path, signal);
			if (content === "empty") throw new Error(`Empty file: ${path}`);
			if (typeof content === "string") throw new Error(`Not a UTF-8 text file: ${path}`);
			await add(name, content);
		}
		if (!documents.size) throw new Error(`No text files to review. Skipped: ${[...skipped].sort().join(", ")}. Name Git-ignored files directly.`);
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

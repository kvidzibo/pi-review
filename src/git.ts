import { execFile, spawn } from "node:child_process";
import { join, posix, resolve } from "node:path";
import { promisify } from "node:util";

const exec = promisify(execFile);
const gitOptions = ["--no-pager", "--no-replace-objects", "-c", "core.fsmonitor=false"];
export const inspectionLimit = 16000;
const env: NodeJS.ProcessEnv = { ...process.env, GIT_NO_LAZY_FETCH: "1", GIT_OPTIONAL_LOCKS: "0" };
for (const key of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR", "GIT_PREFIX"]) delete env[key];

export async function git(cwd: string, args: string[], allowOne = false) {
	try {
		const { stdout } = await exec("git", [...gitOptions, ...args],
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

// With -z, a rename/copy has an empty path followed by two separate path records.
function binaryPaths(records: string[], start: number) {
	const paths = new Set<string>();
	for (let i = start; i < records.length - 1; i++) {
		const stat = records[i];
		const path = stat.replace(/^[^\t]+\t[^\t]+\t/, "");
		const names = path ? [path] : records.slice(i + 1, i + 3);
		if (!path) i += 2;
		if (stat.startsWith("-\t-\t")) for (const name of names) paths.add(name);
	}
	return [...paths];
}

// Git reports -diff exactly like a binary. Only exempt explicitly generated text,
// checking both pinned trees so a replacement or deletion cannot hide binary data.
async function generatedText(cwd: string, base: string, head: string, paths: string[]) {
	if (paths.some(path => path.includes("\uFFFD"))) return false;
	const unchecked = new Set(paths);
	const blobs = new Set<string>();
	try {
		for (const sha of [base, head]) {
			const tree = await git(cwd, ["--literal-pathspecs", "ls-tree", "-z", sha, "--", ...paths]);
			const entries = tree.split("\0").filter(Boolean);
			if (!entries.length) continue;
			const names = entries.map(entry => entry.slice(entry.indexOf("\t") + 1));
			const attrs = await git(cwd, ["check-attr", "-z", `--source=${sha}`, "linguist-generated", "diff", "--", ...names]);
			if (attrs !== names.map(name => `${name}\0linguist-generated\0true\0${name}\0diff\0unset\0`).join("")) return false;
			for (const entry of entries) {
				const blob = /^100(?:644|755) blob ([0-9a-f]+)\t/.exec(entry);
				if (!blob) return false;
				blobs.add(blob[1]);
			}
			for (const name of names) unchecked.delete(name);
		}
		if (unchecked.size) return false;
		for (const blob of blobs) {
			const content = await git(cwd, ["cat-file", "blob", blob]);
			if (/[\0-\x08\x0b\x0e-\x1f\uFFFD]/.test(content)) return false;
		}
		return true;
	} catch {
		// Unsupported check-attr --source, oversized blobs or other inspection failures.
		return false;
	}
}

// Use the same committed attributes across discovery and later pages on Git versions with attr.tree.
function diffArgs(head: string) {
	return ["-c", `attr.tree=${head}`, "-c", "core.quotePath=false", "diff", "--no-ext-diff", "--no-textconv",
		"--no-color", "--ignore-submodules=none", "--submodule=short"];
}

// Collect paths and manual exclusions without building the patch. Raw records precede numstat.
async function changes(cwd: string, base: string, head: string) {
	const stats = await git(cwd, [...diffArgs(head), "--raw", "--numstat", "-z", base, head, "--"]);
	if (!stats) throw new Error("No committed changes in the selected range.");
	const records = stats.split("\0");
	const paths = new Set<string>();
	let submodule = false;
	let i = 0;
	while (records[i]?.startsWith(":")) {
		const meta = records[i++];
		if (/^:(?:160000 |\d+ 160000 )/.test(meta)) submodule = true;
		if (/ [RC]/.test(meta)) {
			// A path-scoped diff sees a rename as a deletion and an addition. Copy sources needn't change.
			if (/ R/.test(meta)) paths.add(records[i]);
			i++;
		}
		paths.add(records[i++]);
	}
	const binary = binaryPaths(records, i);
	const limits: string[] = [];
	if (binary.length && !await generatedText(cwd, base, head, binary)) limits.push("Binary changes cannot be reviewed as text.");
	if (submodule) limits.push("Submodule contents not inspected.");
	if (stats.includes("\uFFFD")) limits.push(encodingLimit);
	return { paths, limits };
}

const encodingLimit = "Diff may contain non-UTF-8 data.";

// Do not consult the filesystem, follow symlinks, or expose arbitrary revisions.
function relativePath(path: string) {
	if (path.split("/").some(part => !part || part === "." || part === "..")) throw new Error("Expected a repository-relative path.");
	return path;
}
function scope(path = ".") {
	return path === "." || path === "./" ? "" : relativePath(path.replace(/^\.\//, "").replace(/\/$/, ""));
}

// Only the host supplies revisions and flags. Paths stay literal even when they look like options or pathspecs.
export async function gitInspector(cwd: string, base: string, head: string, inherited: string[] = []) {
	const { paths: remaining, limits } = await changes(cwd, base, head);
	const manualLimits = [...new Set([...inherited, ...limits])];
	const nextPage = new Map<string, number>();
	async function inspect(query: {
		operation: "changes" | "diff" | "log" | "blame"; path?: string; context?: number; start?: number; page?: number;
	}) {
		const range = `${base}..${head}`;
		const path = query.path && relativePath(query.path);
		const filter = path ? [path] : [];
		switch (query.operation) {
			case "changes":
			case "diff": {
				const diff = query.operation === "diff";
				const context = query.context ?? 3;
				const format = diff ? ["--patch", `--unified=${context}`] : ["--name-status"];
				const page = query.page ?? 1;
				const args = [...diffArgs(head), ...format, base, head, "--", ...filter];
				const { text, more } = await gitPage(cwd, args, page);
				if (diff && text) {
					if (text.includes("\uFFFD") && !manualLimits.includes(encodingLimit)) manualLimits.push(encodingLimit);
					// Only consecutive pages of the same diff count as complete.
					const key = JSON.stringify([path, context]);
					if (page === (nextPage.get(key) ?? 1)) {
						if (more) nextPage.set(key, page + 1);
						else for (const name of remaining) {
							if (!path || name === path || name.startsWith(path + "/")) remaining.delete(name);
						}
					}
				}
				return more ? text + `\n[Continue with page ${page + 1} and the same arguments.]` : text || "No changes";
			}
			case "log":
				return await git(cwd, ["--literal-pathspecs", "log", "--no-patch", "--no-ext-diff", "--no-textconv", "--no-show-signature",
					"--no-notes", "--no-decorate", "--no-color", "--no-follow", "--format=%h %s", range, "--", ...filter]) || "No commits";
			case "blame": {
				if (!path) throw new Error("Blame requires a path.");
				// Hide authors and boundary hashes; don't let local ignore lists rewrite attribution.
				const output = await git(cwd, ["--literal-pathspecs", "-c", "blame.showRoot=false", "-c", "blame.coloring=none",
					"blame", "-s", "-b", "--no-textconv", "--no-ignore-revs-file", "-L", `${query.start ?? 1},+200`, range, "--", path]);
				if (output.includes("\0")) throw new Error("Not a text file.");
				return output;
			}
			default: throw new Error("Unknown Git operation.");
		}
	}
	return { inspect, remaining, manualLimits };
}

// Stream past earlier pages rather than buffering a potentially very large patch.
async function gitPage(cwd: string, args: string[], page: number) {
	let size = inspectionLimit - 80; // Reserve space for the continuation notice.
	let skip = (page - 1) * size;
	let text = "";
	for await (const chunk of gitChunks(cwd, args)) {
		// Move a split surrogate pair to the next page, keeping subsequent offsets fixed.
		if (skip > 0 && /[\uDC00-\uDFFF]/.test(chunk.charAt(skip))) { skip--; size++; }
		text += chunk.slice(skip);
		skip = Math.max(0, skip - chunk.length);
		if (text.length > size) {
			if (/[\uDC00-\uDFFF]/.test(text[size])) size--;
			return { text: text.slice(0, size), more: true };
		}
	}
	return { text, more: false };
}

export async function readBlob(cwd: string, sha: string, path: string, start: number) {
	relativePath(path);
	const blob = await git(cwd, ["cat-file", "blob", `${sha}:${path}`]);
	if (blob.includes("\0")) throw new Error("Not a text file.");
	const lines = blob.replace(/\n$/, "").split("\n");
	return `${lines.length} lines. From line ${start}:\n` + lines.slice(start - 1, start + 199).map((line, i) => `${start + i}: ${line}`).join("\n");
}
export async function grep(cwd: string, sha: string, query: { pattern: string; path?: string; literal?: boolean; ignoreCase?: boolean }) {
	const path = scope(query.path);
	const args = ["--literal-pathspecs", "grep", "--no-color", "--no-column", "--no-textconv", "--no-recurse-submodules", "-n", "-I"];
	if (query.ignoreCase) args.push("-i");
	args.push(query.literal ? "-F" : "-E", "-e", query.pattern, sha, "--");
	if (path) args.push(path);
	const output = await git(cwd, args, true);
	return output.replace(new RegExp(`^${sha}:`, "gm"), "") || "No matches";
}

async function* gitChunks(cwd: string, args: string[]): AsyncGenerator<string> {
	const child = spawn("git", [...gitOptions, "--literal-pathspecs", ...args],
		{ cwd, env, timeout: 15000, stdio: ["ignore", "pipe", "ignore"] });
	const completed = new Promise<boolean>(resolve => {
		child.once("error", () => resolve(false));
		child.once("close", code => resolve(code === 0));
	});
	try {
		yield* child.stdout.setEncoding("utf8");
		if (!await completed) throw new Error("Incomplete Git output.");
	} finally {
		// A broad query stops as soon as the reviewer has enough output.
		if (child.exitCode === null) child.kill();
	}
}

// Filter as records arrive: a narrow glob may match just one file in a multi-megabyte tree.
async function* treeRecords(cwd: string, args: string[]) {
	let pending = "";
	for await (const chunk of gitChunks(cwd, ["ls-tree", "-z", ...args])) {
		const records = (pending + chunk).split("\0");
		pending = records.pop()!;
		if (pending.length > 65536) throw new Error("Oversized tree record.");
		for (const record of records) yield record;
	}
	if (pending) throw new Error("Incomplete tree listing.");
}

// A trailing slash asks ls-tree for the directory's children, without resolving a gitlink as a revision.
export async function listTree(cwd: string, sha: string, path?: string, pattern?: string) {
	const dir = scope(path);
	const prefix = dir ? dir + "/" : "";
	const recursive = pattern !== undefined;
	// Matching runs on the host thread. Avoid brace expansion, extglobs and excessive backtracking.
	if (recursive && (/{|[?*+@!]\(/.test(pattern) || pattern.split("*").length > 5)) {
		throw new Error("Use a simple glob with at most four stars.");
	}
	const args = recursive ? ["-r", "--name-only"] : [];
	args.push(sha, "--");
	if (prefix) args.push(prefix);
	let seen = false;
	let output = "";
	for await (const record of treeRecords(cwd, args)) {
		seen = true;
		let name = record;
		if (recursive) {
			const target = pattern.includes("/") ? name.slice(prefix.length) : posix.basename(name);
			if (!posix.matchesGlob(target, pattern)) continue;
		} else {
			name = record.slice(record.indexOf("\t") + 1);
			if (record.startsWith("040000 ")) name += "/";
		}
		if (output) output += "\n";
		output += /[\x00-\x1f\x7f]/.test(name) ? JSON.stringify(name) : name;
		if (output.length > inspectionLimit) break;
	}
	if (!seen && dir) throw new Error("Directory not found.");
	return output || (recursive ? "No matches" : "Empty directory");
}

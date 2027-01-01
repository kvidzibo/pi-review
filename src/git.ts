import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync } from "node:fs";
import { join, posix, resolve } from "node:path";
import { promisify } from "node:util";
import { atomic } from "./history.ts";

const exec = promisify(execFile);
const gitOptions = ["--no-pager", "--no-replace-objects", "-c", "core.fsmonitor=false"];
export const inspectionLimit = 16000;
const env: NodeJS.ProcessEnv = { ...process.env, GIT_NO_LAZY_FETCH: "1", GIT_OPTIONAL_LOCKS: "0" };
for (const key of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR", "GIT_PREFIX", "GIT_ATTR_SOURCE"]) delete env[key];

export async function git(cwd: string, args: string[], allowOne = false, signal?: AbortSignal,
	extra: { env?: Record<string, string>; input?: Buffer; complete?: boolean; onStderr?: (text: string) => void } = {}) {
	signal?.throwIfAborted();
	try {
		const pending = exec("git", [...gitOptions, ...args],
			{ cwd, env: { ...env, ...extra.env }, signal, timeout: 15000, maxBuffer: 4 * 1024 * 1024, encoding: "utf8" });
		if (extra.input) pending.child.stdin!.on("error", () => {}).end(extra.input); // Git's exit reports the failure.
		const { stdout, stderr } = await pending;
		extra.onStderr?.(stderr);
		// Listing files skips unreadable directories and ignore rules but still exits 0.
		if (extra.complete && /^warning: (could not open directory|unable to access)/m.test(stderr)) throw new Error(stderr.trim());
		return stdout;
	} catch (error) {
		if (allowOne && (error as { code?: number }).code === 1) {
			extra.onStderr?.((error as { stderr: string }).stderr);
			return "";
		}
		throw error;
	}
}

export async function worktree(parent: string, path = ".", signal?: AbortSignal) {
	// Pi groups sessions by the requested directory, which may be below the Git root.
	const sessionCwd = resolve(parent, path);
	const cwd = (await git(sessionCwd, ["rev-parse", "--show-toplevel"], false, signal)).replace(/\n$/, "");
	const dir = join((await git(cwd, ["rev-parse", "--absolute-git-dir"], false, signal)).replace(/\n$/, ""), "pi-review");
	return { cwd, dir, sessionCwd };
}
export async function commit(cwd: string, ref: string, signal?: AbortSignal) {
	return (await git(cwd, ["rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`], false, signal)).trim();
}
// Tracked files whose changes a review of HEAD would miss, staged or not.
export async function uncommitted(cwd: string, signal?: AbortSignal) {
	const status = await git(cwd, ["status", "--porcelain", "-z", "--no-renames", "--untracked-files=no", "--ignore-submodules=untracked"], false, signal);
	return status.split("\0").filter(Boolean).map(entry => entry.slice(3));
}
// Branches, tags and remote refs. Not HEAD, SHAs or expressions such as HEAD~1.
export async function namedRef(cwd: string, target: string, signal?: AbortSignal) {
	// Resolve a name shared by a tag, branch or file to the same ref as commit() instead of failing.
	return (await git(cwd, ["-c", "core.warnAmbiguousRefs=false", "rev-parse", "--symbolic-full-name", target, "--"], false, signal)).startsWith("refs/");
}
// One Git process reads both, so a checkout can't slip in between two calls. A branch may itself be named HEAD.
export async function checkedOut(cwd: string, signal?: AbortSignal) {
	const [head, ref] = (await git(cwd, ["-c", "core.warnAmbiguousRefs=false", "rev-parse", "HEAD", "--symbolic-full-name", "HEAD"], false, signal)).trim().split("\n");
	return { head, branch: ref === "HEAD" ? "detached" : ref };
}
export async function defaultTarget(cwd: string, signal?: AbortSignal) {
	const remotes = (await git(cwd, ["remote"], false, signal)).trim().split("\n").filter(Boolean);
	if (remotes.length === 1) {
		const target = (await git(cwd, ["symbolic-ref", "-q", `refs/remotes/${remotes[0]}/HEAD`], true, signal)).trim();
		if (target) return target;
	}
	const names = (await git(cwd, ["for-each-ref", "--format=%(refname)", "refs/heads", "refs/remotes"], false, signal))
		.split("\n").filter(ref => /^refs\/(heads|remotes\/[^/]+)\/(main|master)$/.test(ref));
	if (names.length !== 1) throw new Error("No unambiguous default branch. Supply base explicitly.");
	return names[0];
}
export async function ancestor(cwd: string, old: string, head: string, signal?: AbortSignal) {
	try {
		return (await git(cwd, ["merge-base", old, head], true, signal)).trim() === old;
	} catch (error) {
		// A rewrite can leave only the saved SHA after Git prunes the old commit.
		if ((error as { code?: number }).code === 128) {
			try { await git(cwd, ["cat-file", "-e", old], false, signal); }
			catch (probe) {
				if (signal?.aborted) throw probe;
				if ((probe as { code?: number }).code === 1) return false;
			}
		}
		throw error;
	}
}

// Use the same committed attributes across discovery and later pages on Git versions with attr.tree.
function diffArgs(head: string) {
	return ["-c", `attr.tree=${head}`, "-c", "core.quotePath=false", "diff", "--no-ext-diff", "--no-textconv",
		"--no-color", "--ignore-submodules=none", "--submodule=short", "-O/dev/null"]; // Cancel diff.orderFile across pages.
}

// Without -z Git quotes embedded newlines, so each record counts one file, even for a rename.
// Binary records contribute a file but no text lines. This is not the worker's path coverage.
export async function diffSize(cwd: string, base: string, head: string, signal: AbortSignal) {
	const stats = await git(cwd, [...diffArgs(head), "--numstat", base, head, "--"], false, signal).catch(() => null);
	if (!stats?.endsWith("\n")) return null;
	const rows = stats.slice(0, -1).split("\n");
	let added = 0, removed = 0;
	for (const row of rows) {
		if (row.startsWith("-\t-\t")) continue;
		const counts = /^(\d+)\t(\d+)\t/.exec(row);
		if (!counts) return null;
		added += Number(counts[1]);
		removed += Number(counts[2]);
	}
	return { files: rows.length, added, removed };
}

// With -z, status and paths are separate records, including both sides of a rename.
async function changes(cwd: string, base: string, head: string) {
	const stats = await git(cwd, [...diffArgs(head), "--name-status", "-z", base, head, "--"]);
	if (!stats) throw new Error("No committed changes in the selected range.");
	const records = stats.split("\0");
	const paths = new Set<string>();
	for (let i = 0; i < records.length - 1;) {
		const status = records[i++];
		// A path-scoped diff sees a rename as a deletion and an addition. Copy sources needn't change.
		if (status.startsWith("R")) paths.add(records[i++]);
		else if (status.startsWith("C")) i++;
		paths.add(records[i++]);
	}
	return paths;
}

// Do not consult the filesystem, follow symlinks, or expose arbitrary revisions.
function relativePath(path: string) {
	if (path.split("/").some(part => !part || part === "." || part === "..")) throw new Error("Expected a repository-relative path.");
	return path;
}
function scope(path = ".") {
	return path === "." || path === "./" ? "" : relativePath(path.replace(/^\.\//, "").replace(/\/$/, ""));
}

// Only the host supplies revisions and flags. Paths stay literal even when they look like options or pathspecs.
// Named files must be read in full, even when large, SVG or marked -diff.
export async function gitInspector(cwd: string, base: string, head: string, whole = false) {
	const remaining = await changes(cwd, base, head);
	const nextPage = new Map<string, { page: number; prefix: string }>();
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
				const args = [...diffArgs(head), ...(whole ? ["--text"] : []), ...format, base, head, "--", ...filter];
				const chunks = gitChunks(cwd, args);
				const { text, more, prefix } = await gitPage(diff && !whole ? compactDiff(chunks) : chunks, page);
				if (diff) {
					const key = JSON.stringify([path, context]);
					const next = nextPage.get(key);
					if (page === 1 || page === next?.page) {
						nextPage.delete(key);
						// Each page runs Git again. Verify everything skipped was actually delivered.
						if (page !== 1 && (!text || prefix.copy().digest("hex") !== next?.prefix)) {
							return "Diff changed between pages. Restart from page 1 with the same arguments.";
						}
						if (more) nextPage.set(key, { page: page + 1, prefix: prefix.update(text).digest("hex") });
						else if (text) for (const name of remaining) {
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
	return { inspect, remaining };
}

// Compact before paging so continuation hashes and coverage describe exactly what the reviewer sees.
// Only Git headers start with "diff --git "; hunk lines always carry a prefix.
async function* compactDiff(chunks: AsyncIterable<string>) {
	const maxChars = 64000;
	let header = "", body = "", added = 0, removed = 0, chars = 0;
	let inHunk = false, svg = false;
	const omitted = () => svg || added + removed >= 1000 || chars >= maxChars;
	function render() {
		if (!inHunk || !omitted()) return header + body;
		return header + `[${svg ? "SVG" : "Large"} diff omitted: +${added} -${removed}, ${chars} characters]\n`;
	}

	// Even a single minified line can span many chunks. Keep only a bounded prefix.
	let line = "", length = 0;
	for await (const chunk of chunks) {
		let start = 0;
		while (start < chunk.length) {
			const newline = chunk.indexOf("\n", start);
			const end = newline === -1 ? chunk.length : newline + 1;
			if (length < maxChars) line += chunk.slice(start, Math.min(end, start + maxChars - length));
			length += end - start;
			start = end;
			if (newline === -1) break;

			if (line.startsWith("diff --git ")) {
				if (chars) yield render();
				header = body = "";
				added = removed = chars = 0;
				inHunk = svg = false;
			}
			chars += length;
			if (line.startsWith("@@ ")) inHunk = true;
			if (inHunk) {
				if (line[0] === "+") added++;
				if (line[0] === "-") removed++;
				if (!omitted()) body += line;
			} else {
				// The diff header ends in the destination path. Check the source of a rename or copy too.
				if (/^(?:diff --git |rename from |copy from ).*\.svg"?\n$/is.test(line)) svg = true;
				header += line;
			}
			line = "";
			length = 0;
		}
	}
	if (length) throw new Error("Incomplete Git patch.");
	if (chars) yield render();
}

// Stream past earlier pages rather than buffering a potentially very large patch.
async function gitPage(chunks: AsyncIterable<string>, page: number) {
	let size = inspectionLimit - 80; // Reserve space for the continuation notice.
	let skip = (page - 1) * size;
	const prefix = createHash("sha256");
	let text = "";
	for await (const chunk of chunks) {
		// Move a split surrogate pair to the next page, keeping subsequent offsets fixed.
		if (skip > 0 && /[\uDC00-\uDFFF]/.test(chunk.charAt(skip))) { skip--; size++; }
		if (skip) prefix.update(chunk.slice(0, skip));
		text += chunk.slice(skip);
		skip = Math.max(0, skip - chunk.length);
		if (text.length > size) {
			if (/[\uDC00-\uDFFF]/.test(text[size])) size--;
			return { text: text.slice(0, size), more: true, prefix };
		}
	}
	return { text, more: false, prefix };
}

export async function readBlob(cwd: string, sha: string, path: string, start: number) {
	relativePath(path);
	const blob = await git(cwd, ["cat-file", "blob", `${sha}:${path}`]);
	if (blob.includes("\0")) throw new Error("Not a text file.");
	const lines = blob.replace(/\n$/, "").split("\n");
	return `${lines.length} lines. From line ${start}:\n` + lines.slice(start - 1, start + 199).map((line, i) => `${start + i}: ${line}`).join("\n");
}
// Replacing a file can take seconds when the disk is busy, so leave it alone when nothing changes.
function keep(path: string, content: string) {
	try { if (readFileSync(path, "utf8") === content) return; } catch {} // Missing or unreadable: write it.
	atomic(path, content);
}
async function emptyRepository(cwd: string) {
	const { dir } = await worktree(cwd);
	const format = (await git(cwd, ["rev-parse", "--show-object-format"])).trim();
	const objects = (await git(cwd, ["rev-parse", "--git-path", "objects"])).replace(/\n$/, "");
	// Reuse one beside the history. A stopped review kills its worker before it could clean up a temporary one.
	const empty = join(dir, "search.git");
	mkdirSync(join(empty, "refs"), { recursive: true, mode: 0o700 });
	keep(join(empty, "HEAD"), "ref: refs/heads/none\n");
	keep(join(empty, "config"), `[core]\n\trepositoryFormatVersion = 1\n\tbare = true\n[extensions]\n\tobjectFormat = ${format}\n`);
	return { empty, objects: resolve(cwd, objects) };
}
// Concurrent and later searches share one preparation per worktree.
const prepared = new Map<string, ReturnType<typeof emptyRepository>>();
// Attributes can hide text from a search, and Git has no option to ignore .git/info/attributes.
// Search the same objects through an empty repository, so only file content decides what is binary.
async function withoutAttributes(cwd: string, args: string[], onStderr: (text: string) => void) {
	let ready = prepared.get(cwd);
	if (!ready) prepared.set(cwd, ready = emptyRepository(cwd));
	try {
		const { empty, objects } = await ready;
		return await git(empty, ["-c", "core.attributesFile=/dev/null", ...args], true, undefined,
			// Callers match Git's messages, so keep them in English without changing how text is matched.
			{ env: { GIT_DIR: empty, GIT_OBJECT_DIRECTORY: objects, GIT_ATTR_NOSYSTEM: "1", LANGUAGE: "C" }, onStderr });
	} catch (error) {
		prepared.delete(cwd); // The repository may have been removed or damaged. Prepare it again next time.
		throw error;
	}
}

// Safe to show the reviewer: it only contains its own pattern.
export class InvalidPattern extends Error {}

export async function grep(cwd: string, sha: string, query: { pattern: string; path?: string; literal?: boolean; ignoreCase?: boolean }) {
	const path = scope(query.path);
	const search = async (pattern: string) => {
		const args = ["--literal-pathspecs", "grep", "--no-color", "--no-column", "--no-textconv", "--no-recurse-submodules", "-n", "-I"];
		if (query.ignoreCase) args.push("-i");
		args.push(query.literal ? "-F" : "-E", "-e", pattern, sha, "--");
		if (path) args.push(path);
		// Partial clones can lack files outside the checkout. Git skips them and exits as if it had searched everything.
		let notice = "";
		const onStderr = (text: string, stopped = false) => {
			if (!/^error: '.*': unable to read /m.test(text)) return;
			notice = stopped
				? "[Incomplete search: stopped early because the content of too many files is not available locally. Even available files may have unlisted matches. Search a narrower path.]\n"
				: "[Incomplete search: some files could not be searched because their content is not available locally. They may contain matches.]\n";
		};
		const output = await withoutAttributes(cwd, args, onStderr).catch(error => {
			// Thousands of missing files overflow stderr and stop the search. Keep the complete lines found so far.
			if (error.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" && error.message.startsWith("stderr")) {
				onStderr(error.stderr, true);
				if (notice) return error.stdout.slice(0, error.stdout.lastIndexOf("\n") + 1) as string;
			}
			// Git reports regex errors against the option that supplied the pattern, after any trace output.
			if (!query.literal && error.code === 128 && /^fatal: -e option, /m.test(error.stderr)) {
				throw new InvalidPattern(`Invalid regex ${JSON.stringify(query.pattern)}. Use literal: true for plain text. In script strings, escape with two backslashes or String.raw.`);
			}
			throw error;
		});
		// The notice comes first because long results lose their end.
		return notice + (output.replace(new RegExp(`^${sha}:`, "gm"), "") || "No matches");
	};
	// Script strings turn \b into a backspace, and \( into an unescaped parenthesis.
	const pattern = query.literal ? query.pattern : query.pattern.replaceAll("\b", "\\b");
	try {
		return await search(pattern);
	} catch (error) {
		if (!(error instanceof InvalidPattern)) throw error;
		// Skip parentheses that are already escaped or inside a bracket expression.
		// Git reads each line as its own regex.
		const repaired = pattern.split("\n").map(line => {
			const parts = line.match(/\\.|\[\^?\]?(?:\[:\w+:\]|[^\]])*\]|[^]/g) ?? [];
			const open: number[] = [], unmatched: number[] = [];
			parts.forEach((part, i) => {
				if (part === "(") open.push(i);
				else if (part === ")" && open.pop() === undefined) unmatched.push(i);
			});
			for (const i of [...open, ...unmatched]) parts[i] = `\\${parts[i]}`;
			return parts.join("");
		}).join("\n");
		if (repaired === pattern) throw error;
		return `[Invalid regex ${JSON.stringify(query.pattern)}. Searched with literal parentheses instead: ${repaired}]\n${await search(repaired)}`;
	}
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

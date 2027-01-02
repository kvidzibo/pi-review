import { git } from "./git.ts";
import type { Since } from "./schema.ts";

/** What a worktree committed after the reviewed commit. */
export async function commitsSince(cwd: string, head: string, known?: Since): Promise<Since | undefined> {
	const signal = AbortSignal.timeout(2000);
	let latest: string | undefined;
	try {
		const [now, title] = (await git(cwd, ["log", "-1", "--format=%H%n%h %s"], false, signal)).split("\n");
		if (now === head) return undefined;
		latest = title;
		// Follow the branch itself: a commit and its parents per line, newest first.
		const commits = (await git(cwd, ["rev-list", "--first-parent", "--parents", `${head}..HEAD`], false, signal)).trim().split("\n").map(line => line.split(" "));
		// Another branch can contain the reviewed commit through a merge.
		if (commits.at(-1)![1] !== head) return { latest };
		// Merging main fixes nothing.
		const count = commits.filter(([, ...parents]) => parents.length === 1).length;
		return count ? { count, latest } : undefined;
	} catch {
		// The worktree may be gone, and what we knew is still true. If HEAD is readable, Git pruned the reviewed commit after a rewrite.
		return latest && !signal.aborted ? { latest } : known;
	}
}

export const sinceText = ({ count }: Since) => count ? `${count} commit${count === 1 ? "" : "s"}` : "branch changed";
export const sinceLabel = (since: Since) => `→ ${sinceText(since)}${since.count ? " since" : ""}`;

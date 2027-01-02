import { git } from "./git.ts";
import type { Since } from "./schema.ts";

/** What a worktree committed after the reviewed commit. */
export async function commitsSince(cwd: string, head: string, known?: Since): Promise<Since | undefined> {
	const signal = AbortSignal.timeout(2000);
	try {
		const [now, latest] = (await git(cwd, ["log", "-1", "--format=%H%n%h %s"], false, signal)).split("\n");
		if (now === head) return undefined;
		// Follow the branch itself: a commit and its parents per line, newest first.
		const commits = (await git(cwd, ["rev-list", "--first-parent", "--parents", `${head}..HEAD`], false, signal)).trim().split("\n").map(line => line.split(" "));
		// Another branch can contain the reviewed commit through a merge.
		if (commits.at(-1)![1] !== head) return { latest };
		// Merging main fixes nothing.
		const count = commits.filter(([, ...parents]) => parents.length === 1).length;
		return count ? { count, latest } : undefined;
	} catch { return known; } // The worktree may be gone. What we knew is still true.
}

export const sinceText = ({ count }: Since) => count ? `${count} commit${count === 1 ? "" : "s"}` : "branch changed";
export const sinceLabel = (since: Since) => `→ ${sinceText(since)}${since.count ? " since" : ""}`;

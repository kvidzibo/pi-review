import { ancestor, git } from "./git.ts";
import type { Since } from "./schema.ts";

/** What a worktree committed after the reviewed commit. */
export async function commitsSince(cwd: string, head: string, known?: Since): Promise<Since | undefined> {
	const signal = AbortSignal.timeout(2000);
	try {
		const [now, latest] = (await git(cwd, ["log", "-1", "--format=%H%n%h %s"], false, signal)).split("\n");
		if (now === head) return undefined;
		if (!await ancestor(cwd, head, "HEAD", signal)) return { latest };
		// Merging main fixes nothing, so count only the branch's own commits.
		const count = Number(await git(cwd, ["rev-list", "--count", "--first-parent", "--no-merges", `${head}..HEAD`], false, signal));
		return count ? { count, latest } : undefined;
	} catch { return known; } // The worktree may be gone. What we knew is still true.
}

export const sinceText = ({ count }: Since) => count ? `${count} commit${count === 1 ? "" : "s"}` : "branch changed";
export const sinceLabel = (since: Since) => `→ ${sinceText(since)}${since.count ? " since" : ""}`;

import { ancestor, branch, commit, defaultTarget, git, gitInspector } from "./git.ts";
import { locked, save, writeReport } from "./history.ts";
import type { Input, Issue, Result, Run, Settings } from "./schema.ts";

export interface Assignment {
	cwd: string;
	run: Run;
	inspection: Awaited<ReturnType<typeof gitInspector>>;
	previous: Run["findings"];
	signal: AbortSignal;
	recordSession: (id: string, onFailure: (message: string) => void) => void;
	log: (finding: Issue) => void;
}
export type Reviewer = (task: Assignment) => Promise<{ summary: string; limits: string[] }>;
export interface Worktree { cwd: string; dir: string }

function decide(run: Run, settings: Settings, repeatedGap: boolean) {
	const failed = run.status !== "completed";
	run.partial = run.limits.length > 0;
	run.rereview = failed || (run.partial && !repeatedGap) || run.findings.some(i => ["critical", "high"].includes(i.severity)) ||
		run.findings.filter(i => i.severity === "medium").length > settings.mediumLimit;
	if (repeatedGap) run.limits.push("Coverage is still incomplete on this HEAD. Resolve the blocker manually before another attempt.");
	// Static coverage exclusions cannot be fixed by retrying the same text review.
	run.limits.push(...(run.manualLimits ?? []));
	run.outcome = failed ? "failed" : run.findings.length ? "changes_required" : run.limits.length ? "incomplete" : "clean";
}

export async function review({ cwd, dir }: Worktree, input: Input, settings: Settings, model: string,
	signal: AbortSignal, reviewer: Reviewer, progress?: (run: Run) => void): Promise<Result> {
	return locked(dir, async runs => {
		const name = await branch(cwd);
		const last = runs.at(-1)?.branch === name ? runs.at(-1) : undefined;
		const target = input.base ?? last?.target ?? await defaultTarget(cwd);
		const tip = await commit(cwd, target);
		const head = await commit(cwd, "HEAD");
		const mergeBase = (await git(cwd, ["merge-base", tip, head])).trim();
		const continuing = last && last.tip === tip && last.mergeBase === mergeBase && await ancestor(cwd, last.head, head);
		const cycle = continuing ? last.cycle : runs.length + 1;
		const prior = runs.filter(r => r.cycle === cycle);
		const completed = prior.filter(r => r.status === "completed" && !r.partial);
		const round = completed.length + 1;
		const previous = completed.at(-1);
		const small = previous && round > settings.fullRounds && previous.head !== head;
		const base = small ? previous.head : mergeBase;
		const inspection = await gitInspector(cwd, base, head, small ? previous.manualLimits : undefined);
		signal.throwIfAborted();
		const run: Run = {
			branch: name, target, tip, mergeBase, base, head, round, cycle, scope: small ? "fix" : "full", model, thinking: settings.thinking ?? "off",
			requirements: input.requirements ?? last?.requirements ?? "", focus: input.focus ?? last?.focus ?? [],
			status: "failed", outcome: "failed", rereview: true, summary: "Review interrupted before completion.", durationMs: 0,
			findings: [], limits: [], manualLimits: inspection.manualLimits, partial: true,
		};
		const start = Date.now();
		runs.push(run);
		save(dir, runs);
		writeReport(dir, runs);
		progress?.(run);
		let rangeChanged = false;
		let recordFailure: ((message: string) => void) | undefined;
		try {
			const report = await reviewer({ cwd, run, inspection, signal, previous: prior.flatMap(r => r.findings),
				recordSession(id, onFailure) {
					recordFailure = onFailure;
					run.sessionId = id;
					save(dir, runs);
				},
				log(item) {
					run.findings.push({ ...item, id: `R${runs.length}-F${run.findings.length + 1}` });
					save(dir, runs);
					progress?.(run);
				},
			});
			signal.throwIfAborted();
			run.summary = report.summary;
			run.limits.push(...report.limits);
			rangeChanged = await commit(cwd, "HEAD") !== head || await branch(cwd) !== name || await commit(cwd, target) !== tip;
			if (rangeChanged) {
				run.limits.push("Target or HEAD changed during review. Review the new range.");
			}
			signal.throwIfAborted();
			run.status = "completed";
		} catch (error) {
			run.status = signal.aborted ? "cancelled" : "failed";
			run.summary = signal.aborted ? "Review cancelled." : `Review failed: ${error instanceof Error ? error.message : String(error)}`;
			try { recordFailure?.(run.summary); }
			catch { run.limits.push("Could not save the final error in the review session."); }
		}
		run.durationMs = Date.now() - start;
		const repeatedGap = Boolean(!rangeChanged && continuing && last.head === head && last.partial && last.status === "completed" &&
			run.status === "completed" && run.limits.length);
		decide(run, settings, repeatedGap);
		save(dir, runs);
		const report = writeReport(dir, runs);
		return { round, base, head, scope: run.scope, model, status: run.status, outcome: run.outcome, rereview: run.rereview,
			summary: run.summary, limits: run.limits, findings: run.findings, report, ...(run.sessionId && { sessionId: run.sessionId }) };
	});
}

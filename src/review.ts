import { ancestor, branch, commit, defaultTarget, git, patch } from "./git.ts";
import { locked, save, writeReport } from "./history.ts";
import type { Input, Issue, Resolution, Result, Run, Settings } from "./schema.ts";

export interface Assignment {
	cwd: string;
	run: Run;
	diff: string;
	previous: Run["findings"];
	signal: AbortSignal;
	log: (finding: Issue) => void;
}
export type Reviewer = (task: Assignment) => Promise<{ summary: string; limits: string[] }>;
export interface Worktree { cwd: string; dir: string }

function decide(run: Run, settings: Settings, repeatedGap: boolean) {
	const failed = run.status !== "completed";
	run.partial = run.limits.length > 0;
	const validated = run.validation.length > 0 && run.validation.every(v => v.result === "passed");
	run.rereview = failed || (run.partial && !repeatedGap) || run.findings.some(i => ["critical", "high"].includes(i.severity)) ||
		run.findings.filter(i => i.severity === "medium").length > settings.mediumLimit;
	if (repeatedGap) run.limits.push("Coverage is still incomplete on this HEAD. Resolve the blocker manually before another attempt.");
	// Static coverage exclusions cannot be fixed by retrying the same text review.
	run.limits.push(...(run.manualLimits ?? []));
	run.outcome = failed ? "failed" : run.findings.length ? "changes_required" : run.limits.length || !validated ? "incomplete" : "clean";
	if (!validated) run.limits.push("Parent validation is missing, failed or inconclusive.");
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
		const { diff, limits } = await patch(cwd, base, head);
		const manualLimits = [...new Set([...(small ? previous.manualLimits ?? [] : []), ...limits])];
		signal.throwIfAborted();
		const run: Run = {
			branch: name, target, tip, mergeBase, base, head, round, cycle, scope: small ? "fix" : "full", model, thinking: settings.thinking ?? "off",
			requirements: input.requirements ?? last?.requirements ?? "", focus: input.focus ?? last?.focus ?? [],
			validation: input.validation ?? (last?.head === head ? last.validation : []),
			status: "failed", outcome: "failed", rereview: true, summary: "Review interrupted before completion.", durationMs: 0,
			findings: [], limits: [], manualLimits, partial: true,
		};
		const start = Date.now();
		runs.push(run);
		save(dir, runs);
		writeReport(dir, runs);
		progress?.(run);
		let rangeChanged = false;
		try {
			const report = await reviewer({ cwd, run, diff, signal, previous: prior.flatMap(r => r.findings),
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
		}
		run.durationMs = Date.now() - start;
		const repeatedGap = Boolean(!rangeChanged && continuing && last.head === head && last.partial && last.status === "completed" &&
			run.status === "completed" && run.limits.length);
		decide(run, settings, repeatedGap);
		save(dir, runs);
		const report = writeReport(dir, runs);
		return { round, base, head, scope: run.scope, model, status: run.status, outcome: run.outcome, rereview: run.rereview,
			summary: run.summary, limits: run.limits, findings: run.findings, report };
	});
}

export async function resolveFindings({ cwd, dir }: Worktree, items: Resolution[]) {
	return locked(dir, async runs => {
		const last = runs.at(-1);
		const head = await commit(cwd, "HEAD");
		if (!last || last.branch !== await branch(cwd) || !await ancestor(cwd, last.head, head)) throw new Error("No review on this branch lineage.");
		const current = runs.filter(run => run.cycle === last.cycle);
		const seen = new Set<string>();
		for (const { id, fix, dismiss } of items) {
			const run = current.find(r => r.findings.some(i => i.id === id));
			const finding = run?.findings.find(i => i.id === id);
			if (!run || !finding || seen.has(id)) throw new Error(`Unknown or duplicate finding: ${id}`);
			seen.add(id);
			if ((fix === undefined) === (dismiss === undefined)) throw new Error("Provide exactly one of fix or dismiss.");
			if (fix !== undefined) {
				if (!/^[\da-f]{7,64}$/i.test(fix)) throw new Error("Expected a fix commit SHA (7+ hex digits).");
				const sha = await commit(cwd, fix);
				if (sha === run.head || !await ancestor(cwd, run.head, sha) || !await ancestor(cwd, sha, head)) throw new Error("Fix must be after the reviewed commit and reachable from HEAD.");
				finding.resolution = `Fixed in ${sha}`;
			} else {
				if (!dismiss?.trim() || dismiss.length > 4000) throw new Error("Provide a dismissal reason (1–4000 characters).");
				finding.resolution = `Dismissed: ${dismiss}`;
			}
		}
		save(dir, runs);
		return writeReport(dir, runs);
	});
}

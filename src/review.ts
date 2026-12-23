import { ancestor, branch, commit, defaultTarget, git, gitInspector } from "./git.ts";
import { locked, save, writeReport } from "./history.ts";
import type { Input, Issue, Result, Run, Settings } from "./schema.ts";

export interface Assignment {
	cwd: string;
	run: Run;
	inspection: Awaited<ReturnType<typeof gitInspector>>;
	previous: Run["findings"];
	signal: AbortSignal;
	restart: (model: string, thinking: string, reason: string) => Promise<Assignment["inspection"]>;
	recordSession: (id: string, onFailure: (message: string) => void) => void;
	log: (finding: Issue) => void;
}
export type Reviewer = (task: Assignment) => Promise<{ summary: string; limits: string[]; blocked?: boolean }>;
export interface Worktree { cwd: string; dir: string }

function decide(run: Run, settings: Settings) {
	const failed = run.status !== "completed";
	run.partial = run.limits.length > 0;
	run.rereview = failed || (run.partial && !run.blocked) || run.findings.some(i => ["critical", "high"].includes(i.severity)) ||
		run.findings.filter(i => i.severity === "medium").length > settings.mediumLimit;
	run.outcome = failed ? "failed" : run.findings.length ? "changes_required" : run.limits.length ? "incomplete" : "clean";
}

export async function review({ cwd, dir }: Worktree, input: Input, settings: Settings, model: string,
	signal: AbortSignal, reviewer: Reviewer, progress?: (run: Run, prior: Run[]) => void): Promise<Result> {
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
		// Older runs could record coverage limits without setting partial.
		const completed = prior.filter(r => r.status === "completed" && !r.partial && !r.limits.length);
		const round = completed.length + 1;
		const previous = completed.at(-1);
		const small = previous && round > settings.fullRounds && previous.head !== head;
		const base = small ? previous.head : mergeBase;
		const inspection = await gitInspector(cwd, base, head);
		signal.throwIfAborted();
		const run: Run = {
			branch: name, target, tip, mergeBase, base, head, round, cycle, scope: small ? "fix" : "full", model, thinking: settings.thinking ?? "off",
			requirements: input.requirements ?? last?.requirements ?? "",
			status: "failed", outcome: "failed", rereview: true, summary: "Review interrupted before completion.", durationMs: 0,
			findings: [], limits: [], partial: true,
		};
		const start = Date.now();
		runs.push(run);
		save(dir, runs);
		writeReport(dir, runs);
		progress?.(run, prior);
		let recordFailure: ((message: string) => void) | undefined;
		try {
			const report = await reviewer({ cwd, run, inspection, signal, previous: prior.flatMap(r => r.findings),
				async restart(model, thinking, reason) {
					// Keep the lock, range and policy round, but never inherit diff coverage or verdicts.
					const fresh = await gitInspector(cwd, base, head);
					signal.throwIfAborted();
					run.fallback = { from: run.model, reason, ...(run.sessionId && { sessionId: run.sessionId }) };
					delete run.sessionId;
					recordFailure = undefined;
					if (run.findings.length) run.interruptedFindings = run.findings;
					run.findings = [];
					run.model = model;
					run.thinking = thinking;
					save(dir, runs);
					writeReport(dir, runs);
					progress?.(run, prior);
					return fresh;
				},
				recordSession(id, onFailure) {
					recordFailure = onFailure;
					run.sessionId = id;
					save(dir, runs);
				},
				log(item) {
					const number = (run.interruptedFindings?.length ?? 0) + run.findings.length + 1;
					run.findings.push({ ...item, id: `R${runs.length}-F${number}` });
					save(dir, runs);
					progress?.(run, prior);
				},
			});
			signal.throwIfAborted();
			run.summary = report.summary;
			run.limits.push(...report.limits);
			if (run.limits.length && (report.blocked || (continuing && last.head === head && last.partial && last.status === "completed"))) {
				// A known blocker, or a second gap on this HEAD, needs intervention rather than a blind retry.
				run.blocked = true;
			}
			run.status = "completed";
		} catch (error) {
			run.status = signal.aborted ? "cancelled" : "failed";
			run.summary = signal.aborted ? "Review cancelled." : `Review failed: ${error instanceof Error ? error.message : String(error)}`;
			try { recordFailure?.(run.summary); }
			catch { run.limits.push("Could not save the final error in the review session."); }
		}
		run.durationMs = Date.now() - start;
		decide(run, settings);
		save(dir, runs);
		const report = writeReport(dir, runs);
		return { round, base, head, scope: run.scope, model: run.model, ...(run.fallback && { fallback: run.fallback }),
			status: run.status, outcome: run.outcome, rereview: run.rereview,
			summary: run.summary, limits: run.limits, findings: run.findings, report, ...(run.blocked && { blocked: true }), ...(run.sessionId && { sessionId: run.sessionId }) };
	});
}

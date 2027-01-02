import { isBlocking } from "./findings.ts";
import { ancestor, branch, commit, defaultTarget, git, namedRef, uncommitted } from "./git.ts";
import { locked, save, writeReport } from "./history.ts";
import { snapshotFiles } from "./snapshot.ts";
import type { Input, Issue, Result, Run, Settings } from "./schema.ts";

export interface Assignment {
	cwd: string;
	run: Run;
	previous: Run["findings"];
	skipped?: string[]; // Files in a reviewed folder that have no text to review.
	signal: AbortSignal;
	restart: (model: string, thinking: string, reason: string) => void;
	recordSession: (id: string, onFailure: (message: string) => void) => void;
	log: (finding: Issue) => void;
}
export type Reviewer = (task: Assignment) => Promise<{ summary: string; limits: string[]; blocked?: boolean }>;
export interface Worktree { cwd: string; dir: string; sessionCwd?: string }

// Keeps report rounds separate from every branch's code review rounds. Refs can't contain a colon.
const filePrefix = "files:";
export const reviewsFiles = (run: Run) => run.branch.startsWith(filePrefix);
export const reviewedFiles = (run: Run): string[] | undefined => reviewsFiles(run) ? JSON.parse(run.branch.slice(filePrefix.length)) : undefined;

// Warnings never affect the verdict or re-review. The parent decides whether the changes matter.
async function uncommittedWarnings(cwd: string, signal: AbortSignal) {
	const names = await uncommitted(cwd, signal).catch(() => undefined);
	if (!names) return ["Could not check for uncommitted changes."];
	// Warnings stay inline when a result is too large for the reply, so bound them.
	const shown = names.slice(0, 10).map(name => name.length > 200 ? "…" + name.slice(-200) : name).join(", ");
	const more = names.length > 10 ? ` and ${names.length - 10} more` : "";
	return names.length ? [`Uncommitted changes to tracked files were not reviewed: ${shown}${more}.`] : [];
}

async function headWarnings(cwd: string, pinned: string, signal: AbortSignal) {
	const now = await commit(cwd, "HEAD", signal).catch(() => undefined);
	if (now === pinned) return [];
	return [now ? `HEAD moved from ${pinned.slice(0, 10)} to ${now.slice(0, 10)} during the review. The new HEAD was not reviewed.`
		: "Could not check whether HEAD moved during the review."];
}

function decide(run: Run, settings: Settings, reviewed: number) {
	const failed = run.status !== "completed";
	run.partial = run.limits.length > 0;
	const blocking = run.findings.filter(isBlocking);
	run.rereview = failed || (run.partial && !run.blocked) || blocking.some(i => ["critical", "high"].includes(i.severity)) ||
		(reviewed < settings.highOnlyFrom - 1 && blocking.filter(i => i.severity === "medium").length > settings.mediumLimit);
	run.outcome = failed ? "failed" : blocking.length ? "changes_required" : run.limits.length ? "incomplete" : "clean";
}

export async function review({ cwd, dir, sessionCwd = cwd }: Worktree, input: Input, settings: Settings, model: string,
	signal: AbortSignal, reviewer: Reviewer, progress?: (run: Run, attempt: number) => void, pace?: Run["pace"]): Promise<Result> {
	return locked(dir, async runs => {
		// Check first. A commit that lands in between is then reviewed instead of missed.
		const warnings = input.files ? [] : await uncommittedWarnings(cwd, signal);
		const current = await branch(cwd, signal);
		const pinned = await commit(cwd, "HEAD", signal);
		// Otherwise the review would join another branch's rounds, with its target and requirements.
		if (!input.files && await branch(cwd, signal) !== current) throw new Error("The branch changed while the review was starting. Run the review again.");
		const files = input.files && await snapshotFiles(cwd, dir, sessionCwd, input.files, pinned, signal);
		const name = files ? filePrefix + JSON.stringify(files.names) : current;
		const head = files?.head ?? pinned;
		// Inputs survive branch switches, but only consecutive code reviews can share a cycle.
		const same = (r: Run) => r.branch === name && (name !== "detached" || r.head === head);
		const last = runs.findLast(same);
		let target = files ? `HEAD · ${files.names[0]}${files.names.length > 1 ? ` +${files.names.length - 1}` : ""}`
			: input.base ?? last?.target ?? await defaultTarget(cwd, signal);
		const tip = files ? pinned : await commit(cwd, target, signal);
		// HEAD~1 moves with every fix. Save its commit, or the next default review would skip the original changes.
		if (input.base && !await namedRef(cwd, target, signal)) target = tip;
		const mergeBase = files?.base ?? (await git(cwd, ["merge-base", tip, head], false, signal)).trim();
		const continuing = last && last.tip === tip
			// The files in a folder, and so their base, can change between rounds.
			&& (files || (last.mergeBase === mergeBase && last === runs.findLast(r => !reviewsFiles(r)) && await ancestor(cwd, last.head, head, signal)));
		const attempt = runs.length + 1;
		const cycle = continuing ? last.cycle : attempt;
		const prior = runs.filter(r => r.cycle === cycle);
		// Older runs could record coverage limits without setting partial.
		const completed = prior.filter(r => r.status === "completed" && !r.partial && !r.limits.length);
		const round = completed.length + 1;
		// Blocked reviews and moved bases keep the baseline, but must not extend medium-only re-reviews.
		// File names are reused for unrelated work, so files only count their own cycle.
		const reviewed = (files ? prior : runs.filter(same)).filter(r => r.status === "completed" && (r.blocked || !r.limits.length)).length;
		// Claims depend on each other, so always review files in full.
		const previous = !files && round > settings.fullRounds ? completed.at(-1) : undefined;
		// A new commit can still have the last reviewed tree. Only narrow a nonempty fix diff.
		const trees = [`${mergeBase}^{tree}`, `${head}^{tree}`];
		if (previous) trees.push(`${previous.head}^{tree}`);
		const [fullTree, headTree, previousTree] = (await git(cwd, ["rev-parse", ...trees], false, signal)).trim().split("\n");
		const small = previous && previousTree !== headTree;
		const base = small ? previous.head : mergeBase;
		if (!small && fullTree === headTree) throw new Error("No committed changes in the selected range.");
		signal.throwIfAborted();
		const run: Run = {
			branch: name, target, tip, mergeBase, base, head, round, cycle, scope: small ? "fix" : "full", model, thinking: settings.thinking ?? "off",
			requirements: input.requirements ?? last?.requirements ?? "",
			status: "failed", outcome: "failed", rereview: true, summary: "Review interrupted before completion.", durationMs: 0,
			findings: [], limits: [], ...(warnings.length && { warnings }), ...(pace && { pace }), partial: true,
		};
		const skipped = files?.skipped ?? [];
		const note = skipped.length ? ` Skipped: ${skipped.join(", ")}.` : "";
		const start = Date.now();
		runs.push(run);
		// Don't consume an attempt if we can't create its initial report.
		writeReport(dir, runs);
		save(dir, runs);
		progress?.(run, attempt);
		let recordFailure: ((message: string) => void) | undefined;
		const noteFailure = (message: string) => {
			try { recordFailure?.(message); }
			catch { run.limits.push("Could not save the final error in the review session."); }
		};
		try {
			const report = await reviewer({ cwd, run, signal, ...(skipped.length && { skipped }), previous: prior.flatMap(r => r.findings),
				restart(model, thinking, reason) {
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
					progress?.(run, attempt);
				},
				recordSession(id, onFailure) {
					recordFailure = onFailure;
					run.sessionId = id;
					save(dir, runs);
				},
				log(item) {
					const number = (run.interruptedFindings?.length ?? 0) + run.findings.length + 1;
					run.findings.push({ ...item, id: `R${attempt}-F${number}` });
					save(dir, runs);
					progress?.(run, attempt);
				},
			});
			warnings.push(...await headWarnings(cwd, pinned, signal));
			signal.throwIfAborted(); // Nothing below waits, so a completed review can't also be cancelled.
			if (warnings.length) run.warnings = warnings;
			run.summary = report.summary + note;
			run.limits.push(...report.limits);
			if (run.limits.length && (report.blocked || (continuing && last.head === head && last.partial && last.status === "completed"))) {
				// A known blocker, or a second gap on this HEAD, needs intervention rather than a blind retry.
				run.blocked = true;
			}
			run.status = "completed";
		} catch (error) {
			run.status = signal.aborted ? "cancelled" : "failed";
			run.summary = signal.aborted ? "Review cancelled." : `Review failed: ${error instanceof Error ? error.message : String(error)}`;
			noteFailure(run.summary);
			run.summary += note;
		}
		run.durationMs = Date.now() - start;
		decide(run, settings, reviewed);
		let report = "";
		try { report = writeReport(dir, runs); }
		catch (error) {
			run.reportFailed = true;
			if (run.status === "completed") run.status = "failed";
			const message = `Could not write review report: ${error instanceof Error ? error.message : String(error)}`;
			run.summary = `${message}\n${run.summary}`;
			noteFailure(message);
			decide(run, settings, reviewed);
		}
		save(dir, runs);
		return { round, base, head, scope: run.scope, model: run.model, ...(run.fallback && { fallback: run.fallback }),
			status: run.status, outcome: run.outcome, rereview: run.rereview,
			summary: run.summary, limits: run.limits, findings: run.findings, report, ...(run.warnings && { warnings: run.warnings }), ...(run.blocked && { blocked: true }), ...(run.sessionId && { sessionId: run.sessionId }) };
	});
}

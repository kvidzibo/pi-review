import type { Theme } from "@earendil-works/pi-coding-agent";
import { sliceByColumn, visibleWidth, wrapTextWithAnsi, type Component } from "@earendil-works/pi-tui";
import { duration, findingCount, findingRows, label, nextStep, panel, verdict, verdictLabel } from "./card.ts";
import { plain, reviewAction } from "./history.ts";
import type { Result, Run, Settings } from "./schema.ts";

// Pi's transient notifications accept text, not components, and reserve a column on each side.
// Don't persist a second copy of reviews in the parent session just to render them.
export function notice(card: Component) {
	return card.render(Math.max(1, (process.stdout.columns || 80) - 2)).join("\n");
}

// Plain-text /review for non-TUI clients. Only immediate results can safely link comment.md.
export function reviewNotice(r: Result, durationMs: number) {
	const action = reviewAction(r);
	const lines = [`Round ${r.round} · ${r.scope} · ${r.head.slice(0, 10)} · ${plain(r.model)} · ${duration(durationMs)}`,
		`${r.status} · ${r.outcome} · ${findingCount(r.findings.length)}${action ? ` · ${action}` : ""}`];
	for (const f of r.findings) {
		const location = f.file ? ` ${plain(f.file)}${f.line ? `:${f.line}` : ""}` : "";
		lines.push(`${f.id} ${f.severity.toUpperCase()}${location}  ${plain(f.title)}`);
		lines.push(plain(f.evidence));
	}
	lines.push(plain(r.summary));
	for (const limit of r.limits) lines.push(`Limit: ${plain(limit)}`);
	lines.push(plain(r.report));
	if (r.sessionId) lines.push(`pi --session ${r.sessionId}`);
	return lines.join("\n");
}

export interface ReviewGroup {
	cwd: string;
	target: string;
	rounds: { r: Result; durationMs: number; manualLimits?: string[] }[];
}

export function historyNotice(runs: Run[], theme: Theme) {
	return notice(panel(theme, "customMessageBg", 1, width => {
		const lines = [label(theme, "review history")];
		for (const r of runs) {
			lines.push("", verdict(r, theme) + theme.fg("muted", ` · Round ${r.round} · ${r.scope} · ${plain(r.head.slice(0, 10))} · ${findingCount(r.findings.length)}`));
			const action = reviewAction(r);
			if (action) lines.push(theme.fg("warning", action));
			lines.push(...findingRows(r.findings, theme, width));
			if (r.sessionId) lines.push(theme.fg("muted", `pi --session ${plain(r.sessionId)}`));
		}
		return lines;
	}));
}

// Clip plain text before styling. truncateToWidth inserts an ANSI reset that clears the panel background.
function preview(text: string, width: number) {
	const rows = wrapTextWithAnsi(plain(text), width);
	if (rows.length > 3) {
		rows.length = 3;
		rows[2] = sliceByColumn(rows[2], 0, width - 1, true).trimEnd() + "…";
	}
	return rows.join("\n");
}

function range(r: Result) {
	return `${plain(r.base.slice(0, 10))}…${plain(r.head.slice(0, 10))}`;
}

// A later review of another range or cycle says nothing about these gaps.
function earlierGaps(groups: ReviewGroup[]) {
	const { r: last, manualLimits: currentManual = [] } = groups.at(-1)!.rounds.at(-1)!;
	const rechecked = new Set<Result>();
	const unconfirmed = new Set<string>();
	for (const { rounds } of groups) {
		const covered = new Set<string>();
		for (const { r, manualLimits = [] } of rounds.toReversed()) {
			const key = `${r.base}:${r.head}`;
			// decide() appends static exclusions after reviewer limits. They don't prevent a complete text pass.
			const reviewerLimits = r.limits.slice(0, r.limits.length - manualLimits.length);
			if (r.status === "completed" && !reviewerLimits.length) covered.add(key);
			if (r === last) continue;
			// Fix-only rounds inherit these exclusions even when the pinned range changes.
			for (const limit of manualLimits) if (!currentManual.includes(limit)) unconfirmed.add(limit);
			if (!reviewerLimits.length) continue;
			if (covered.has(key)) {
				rechecked.add(r);
				continue;
			}
			// A repeated limit on this exact range is confirmed current, not an unknown earlier gap.
			for (const limit of reviewerLimits) {
				if (r.base !== last.base || r.head !== last.head || !last.limits.includes(limit)) unconfirmed.add(limit);
			}
		}
	}
	return { rechecked, limits: [...unconfirmed] };
}

function timeline({ rounds }: ReviewGroup, multipleCycles: boolean) {
	const { r: end } = rounds.at(-1)!;
	if (multipleCycles && rounds.every(({ r }) => r.round === end.round && r.head === end.head && r.base === end.base &&
		r.status === end.status && r.outcome === end.outcome && !r.findings.length)) {
		return `${range(end)}  ${verdictLabel(end)}${rounds.length > 1 ? ` (${rounds.length} attempts)` : ""}`;
	}
	return rounds.map(({ r }, i) => {
		const retry = rounds[i - 1]?.r.round === r.round ? " (retry)" : "";
		const status = r.outcome === "changes_required" ? findingCount(r.findings.length) : verdictLabel(r);
		return `${multipleCycles ? range(r) + "  " : ""}Round ${r.round}${retry}: ${status}`;
	}).join(multipleCycles ? "\n" : " → ");
}

function recap(groups: ReviewGroup[], { rechecked, limits }: ReturnType<typeof earlierGaps>, detailed: boolean, theme: Theme, width: number) {
	const { cwd, target, rounds } = groups.at(-1)!;
	const { r: last } = rounds.at(-1)!;
	const attempts = groups.flatMap(group => group.rounds);
	const muted = (s: string) => theme.fg("muted", s);
	const warning = (s: string) => theme.fg("warning", s);
	const title = label(theme, "review summary") + " " + verdict(last, theme);
	const path = muted(`${plain(cwd)} vs ${plain(target)}`);
	const total = attempts.reduce((sum, a) => sum + a.durationMs, 0);
	const stats = `${attempts.length} review${attempts.length === 1 ? "" : "s"} · ${duration(total)}`;
	// IDs are per attempt. A smaller count alone doesn't establish which issues disappeared.
	const earlier = last.outcome === "clean" && last.scope === "full" ? rounds.flatMap(({ r }) => r.findings) : [];
	if (detailed) {
		const accent = (s: string) => theme.style(s, { fg: "accent", bold: true });
		const gap = width - visibleWidth(title) - visibleWidth(stats);
		const lines = gap >= 2 ? [title + " ".repeat(gap) + muted(stats)] : [title, muted(stats)];
		lines.push(path);
		const action = reviewAction(last);
		if (action) lines.push("", accent("Next") + "  " + warning(action));
		for (const group of groups.toReversed()) {
			for (const [i, { r, durationMs }] of [...group.rounds.entries()].reverse()) {
				const retry = group.rounds[i - 1]?.r.round === r.round ? " (retry)" : "";
				const heading = accent(`${r === last ? "Latest" : "Earlier"} · Round ${r.round}${retry}`);
				const count = muted(findingCount(r.findings.length));
				const rule = width - visibleWidth(heading) - visibleWidth(count) - 2;
				lines.push("");
				if (rule >= 3) lines.push(heading + muted(` ${"─".repeat(rule)} `) + count);
				else lines.push(heading, count);
				if (r !== last) lines.push(verdict(r, theme));
				lines.push(muted(`${range(r)} · ${r.scope} · ${plain(r.model)} · ${duration(durationMs)}`), "", theme.fg("text", plain(r.summary)));
				for (const limit of r.limits) lines.push("", warning("Coverage limit"), warning(plain(limit)));
				if (r === last && earlier.length) lines.push(muted(`Not reported again: ${earlier.map(f => plain(f.id)).join(", ")}`));
				if (r.findings.length) lines.push("", ...findingRows(r.findings, theme, width, true));
				if (r === last && limits.length) lines.push("", warning("Earlier coverage gaps · resolution unconfirmed (see limits below)"));
			}
		}
		return lines;
	}

	const lines = [title + muted(` · ${plain(last.head.slice(0, 10))} · ${last.scope}`), path];
	if (attempts.length > 1) lines.push(muted(`${stats} · ${findingCount(last.findings.length)} on latest`));
	lines.push("", theme.fg("text", preview(last.summary, width)));
	if (last.findings.length) lines.push("", ...findingRows(last.findings.slice(0, 3), theme, width));
	if (last.findings.length > 3) lines.push(muted(`… ${last.findings.length - 3} more`));
	if (last.limits.length) lines.push(warning(preview(`Limit: ${last.limits[0]}`, width)));
	if (last.limits.length > 1) lines.push(muted(`… ${last.limits.length - 1} more coverage limits`));
	if (earlier.length) {
		const shown = earlier.slice(-3);
		lines.push("", muted("Not reported again"));
		for (const f of shown) lines.push(muted(plain(f.id)) + "  " + theme.fg("text", plain(f.title)));
		if (earlier.length > shown.length) lines.push(muted(`… ${earlier.length - shown.length} more`));
	}
	lines.push("");
	for (const group of groups) {
		const { r: end } = group.rounds.at(-1)!;
		lines.push(muted(timeline(group, groups.length > 1)) + (end === last ? nextStep(last, theme) : ""));
		if (end !== last && (end.findings.length || end.status !== "completed")) {
			lines.push(muted(preview(end.summary, width)), ...findingRows(end.findings.slice(0, 3), theme, width));
		}
	}
	for (const { r } of rounds.slice(0, -1)) {
		if (rechecked.has(r)) lines.push(muted(preview(`Earlier limit (Round ${r.round}): ${r.limits[0]}`, width)));
	}
	if (limits.length) {
		lines.push("", warning("Earlier coverage gaps · resolution unconfirmed"));
		for (const limit of limits.slice(0, 3)) lines.push(warning(preview(`• ${limit}`, width)));
		if (limits.length > 3) lines.push(muted(`… ${limits.length - 3} more coverage limits`));
	}
	return lines;
}

export function taskSummary(groups: ReviewGroup[], mode: Settings["taskSummary"], theme: Theme) {
	if (mode === "off") return "";
	const trees = new Map<string, ReviewGroup[]>();
	for (const group of groups) {
		const cycles = trees.get(group.cwd) ?? [];
		cycles.push(group);
		trees.set(group.cwd, cycles);
	}
	const cards = [];
	for (const cycles of trees.values()) {
		const gaps = earlierGaps(cycles);
		if (mode === "issues" && !gaps.limits.length && cycles.every(group => group.rounds.at(-1)!.r.outcome === "clean")) continue;
		cards.push(notice(panel(theme, "summary", 1, width => recap(cycles, gaps, mode === "detailed", theme, width))));
	}
	return cards.join("\n\n");
}

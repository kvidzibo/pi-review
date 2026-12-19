import type { Theme } from "@earendil-works/pi-coding-agent";
import { sliceByColumn, wrapTextWithAnsi, type Component } from "@earendil-works/pi-tui";
import { duration, findingCount, findingRows, label, nextStep, panel, verdict, verdictLabel } from "./card.ts";
import { plain } from "./history.ts";
import type { Result, Run, Settings } from "./schema.ts";

// Pi's transient notifications accept text, not components, and reserve a column on each side.
// Don't persist a second copy of reviews in the parent session just to render them.
export function notice(card: Component) {
	return card.render(Math.max(1, (process.stdout.columns || 80) - 2)).join("\n");
}

// Plain-text /review for non-TUI clients. Only immediate results can safely link comment.md.
export function reviewNotice(r: Result, durationMs: number) {
	const lines = [`Round ${r.round} · ${r.scope} · ${r.head.slice(0, 10)} · ${plain(r.model)} · ${duration(durationMs)}`,
		`${r.status} · ${r.outcome} · ${findingCount(r.findings.length)}${r.rereview ? " · re-review required" : ""}`];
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
	rounds: { r: Result; durationMs: number }[];
}

export function historyNotice(runs: Run[], theme: Theme) {
	return notice(panel(theme, "customMessageBg", 1, width => {
		const lines = [label(theme, "review history")];
		for (const r of runs) {
			lines.push("", verdict(r, theme) + theme.fg("muted", ` · Round ${r.round} · ${r.scope} · ${plain(r.head.slice(0, 10))} · ${findingCount(r.findings.length)}`));
			if (r.rereview) lines.push(theme.fg("warning", "Re-review required"));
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

function recap({ cwd, target, rounds }: ReviewGroup, detailed: boolean, theme: Theme, width: number) {
	const { r: last } = rounds.at(-1)!;
	const muted = (s: string) => theme.fg("muted", s);
	const lines = [label(theme, "review summary") + " " + verdict(last, theme) + muted(` · ${plain(last.head.slice(0, 10))} · ${last.scope}`),
		muted(`${plain(cwd)} vs ${plain(target)}`)];
	if (detailed) {
		for (const { r, durationMs } of rounds) {
			lines.push("", verdict(r, theme) + muted(` · Round ${r.round} · ${r.scope} · ${plain(r.head.slice(0, 10))} · ${plain(r.model)} · ${duration(durationMs)}`),
				theme.fg("text", plain(r.summary)), ...findingRows(r.findings, theme, width, true));
			for (const limit of r.limits) lines.push(theme.fg("warning", `Limit: ${plain(limit)}`));
			lines.push(muted(findingCount(r.findings.length)) + nextStep(r, theme));
		}
	} else {
		lines.push("", theme.fg("text", preview(last.summary, width)));
		if (last.findings.length) lines.push("", ...findingRows(last.findings.slice(0, 3), theme, width));
		if (last.findings.length > 3) lines.push(muted(`… ${last.findings.length - 3} more`));
		if (last.limits.length) lines.push(theme.fg("warning", preview(`Limit: ${last.limits[0]}`, width)));
		if (last.limits.length > 1) lines.push(muted(`… ${last.limits.length - 1} more coverage limits`));
	}
	// IDs are per attempt. A smaller count alone doesn't establish which issues disappeared.
	if (last.outcome === "clean" && last.scope === "full") {
		const earlier = rounds.flatMap(({ r }) => r.findings);
		if (earlier.length) {
			const shown = detailed ? earlier : earlier.slice(-3);
			lines.push("", muted("Not reported again"));
			for (const f of shown) lines.push(muted(plain(f.id)) + "  " + theme.fg("text", plain(f.title)));
			if (earlier.length > shown.length) lines.push(muted(`… ${earlier.length - shown.length} more`));
		}
	}
	if (!detailed) {
		const history = rounds.map(({ r }, i) => {
			const retry = rounds[i - 1]?.r.round === r.round ? " (retry)" : "";
			const status = r.outcome === "changes_required" ? findingCount(r.findings.length) : verdictLabel(r);
			return `Round ${r.round}${retry}: ${status}`;
		}).join(" → ");
		lines.push("", muted(history) + nextStep(last, theme));
		for (const { r } of rounds.slice(0, -1)) {
			if (r.outcome === "incomplete" && r.limits.length) {
				lines.push(muted(preview(`Earlier limit (Round ${r.round}): ${r.limits[0]}`, width)));
			}
		}
	}
	return lines;
}

export function taskSummary(groups: ReviewGroup[], mode: Settings["taskSummary"], theme: Theme) {
	if (mode === "off") return "";
	return groups
		.filter(group => mode !== "issues" || group.rounds.at(-1)!.r.outcome !== "clean")
		.map(group => notice(panel(theme, "summary", 1, width => recap(group, mode === "detailed", theme, width))))
		.join("\n\n");
}

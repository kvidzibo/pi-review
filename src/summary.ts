import { truncateToWidth } from "@earendil-works/pi-tui";
import { duration, findingCount, verdictLabel } from "./card.ts";
import { plain } from "./history.ts";
import type { Result, Settings } from "./schema.ts";

function roundNotice(r: Result, durationMs: number) {
	const lines = [`Round ${r.round} · ${r.scope} · ${r.head.slice(0, 10)} · ${plain(r.model)} · ${duration(durationMs)}`,
		`${r.status} · ${r.outcome} · ${findingCount(r.findings.length)}${r.rereview ? " · re-review required" : ""}`];
	for (const f of r.findings) {
		const location = f.file ? ` ${plain(f.file)}${f.line ? `:${f.line}` : ""}` : "";
		lines.push(`${f.id} ${f.severity.toUpperCase()}${location}  ${plain(f.title)}`);
		lines.push(plain(f.evidence));
	}
	lines.push(plain(r.summary));
	for (const limit of r.limits) lines.push(`Limit: ${plain(limit)}`);
	return lines.join("\n");
}

// Only link the immediate /review result. Another cycle can replace comment.md before settlement.
export function reviewNotice(r: Result, durationMs: number) {
	return roundNotice(r, durationMs) + "\n" + plain(r.report) + (r.sessionId ? `\npi --session ${r.sessionId}` : "");
}

export interface ReviewGroup {
	cwd: string;
	target: string;
	rounds: { r: Result; durationMs: number }[];
}

function recap({ cwd, target, rounds }: ReviewGroup, detailed: boolean) {
	const { r: last } = rounds.at(-1)!;
	const lines = [`Review summary · ${verdictLabel(last)} · ${plain(last.head.slice(0, 10))} · ${last.scope} · ${plain(cwd)} vs ${plain(target)}`];
	if (detailed) {
		for (const { r, durationMs } of rounds) lines.push("", roundNotice(r, durationMs));
	} else {
		lines.push(rounds.map(({ r }) => {
			const status = r.outcome === "changes_required" ? findingCount(r.findings.length) : verdictLabel(r);
			return `Round ${r.round}: ${status}`;
		}).join(" → ") + (last.rereview ? " · re-review required" : ""));
		lines.push(truncateToWidth(plain(last.summary), 160));
		for (const f of last.findings.slice(0, 3)) lines.push(`${f.id} ${f.severity.toUpperCase()}  ${plain(f.title)}`);
		if (last.findings.length > 3) lines.push(`… ${last.findings.length - 3} more`);
		if (last.limits.length) lines.push(`Limit: ${truncateToWidth(plain(last.limits[0]), 160)}`);
		if (last.limits.length > 1) lines.push(`… ${last.limits.length - 1} more coverage limits`);
	}
	// IDs are per attempt. A smaller count alone doesn't establish which issues disappeared.
	if (last.outcome === "clean" && last.scope === "full") {
		const earlier = rounds.flatMap(({ r }) => r.findings);
		if (earlier.length) {
			const shown = detailed ? earlier : earlier.slice(-3);
			const more = earlier.length - shown.length;
			lines.push("Not reported again: " + shown.map(f => `${f.id} ${plain(f.title)}`).join(" · ") + (more ? ` · +${more} more` : ""));
		}
	}
	return lines.join("\n");
}

export function taskSummary(groups: ReviewGroup[], mode: Settings["taskSummary"]) {
	if (mode === "off") return "";
	return groups
		.filter(group => mode !== "issues" || group.rounds.at(-1)!.r.outcome !== "clean")
		.map(group => recap(group, mode === "detailed")).join("\n\n");
}

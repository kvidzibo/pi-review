import { isAbsolute, join } from "node:path";
import { pathToFileURL } from "node:url";
import type { Theme, ThemeBg, ThemeColor } from "@earendil-works/pi-coding-agent";
import { getCapabilities, hyperlink, parseColor, Text, truncateToWidth, visibleWidth, wrapTextWithAnsi, type Component } from "@earendil-works/pi-tui";
import { disposition, findingCount, previewFindings } from "./findings.ts";
import { plain, reviewAction } from "./history.ts";
import type { CardResult, Issue, Progress, Result, Since } from "./schema.ts";
import { sinceLabel } from "./since.ts";

const severityColors: Record<Issue["severity"], ThemeColor> = {
	critical: "error", high: "error", medium: "warning", low: "accent",
};

type Outcome = Pick<Result, "status" | "outcome">;

export function verdictLabel(r: Outcome, symbols = true) {
	if (r.status === "cancelled") return symbols ? "× Cancelled" : "Cancelled";
	if (r.status === "failed" || r.outcome === "failed") return symbols ? "× Failed" : "Failed";
	if (r.outcome === "clean") return symbols ? "✓ Clean" : "Clean";
	return r.outcome === "incomplete" ? "Incomplete" : "Changes required";
}

export function verdictColor(r: Outcome): ThemeColor {
	return r.status !== "completed" || r.outcome === "failed" ? "error" : r.outcome === "clean" ? "success" : "warning";
}

// Commits after the review have answered its findings, unless another review is due.
export function answered(r: { rereview: boolean }, since?: Since) {
	return !!since && !r.rereview;
}

export function verdict(r: Outcome, theme: Theme, muted = false) {
	return theme.style(verdictLabel(r), { fg: muted ? "muted" : verdictColor(r), bold: true });
}

export function toolCallCount(n: number) {
	return `${n} tool call${n === 1 ? "" : "s"}`;
}

export function costAmount(cost: number) {
	return cost > 0 && cost < 0.01 ? "<$0.01" : `$${cost.toFixed(2)}`;
}

export function costLabel(theme: Theme, cost: number) {
	return theme.style(costAmount(cost), { fg: "mdLink", bold: true });
}

export function duration(ms: number, live = false) {
	if (!live && ms < 1000) return `${Math.round(ms)}ms`;
	const seconds = Math.floor(ms / 1000);
	const minutes = Math.floor(seconds / 60);
	const hours = Math.floor(minutes / 60);
	return (hours ? `${hours}h ` : "") + (minutes ? `${minutes % 60}m ` : "") + `${seconds % 60}s`;
}

export function actionLabel(r: Omit<Result, "report">, theme: Theme) {
	const action = reviewAction(r);
	return action && theme.fg("warning", (r.rereview ? "↻ " : "") + action);
}

export function rereviewStatus(r: Result, theme: Theme) {
	const action = actionLabel(r, theme);
	if (!action) return theme.fg("muted", "Re-review not required");
	return action + (r.rereview ? "" : theme.fg("muted", " · No re-review requested"));
}

const cobalt = {
	dark: { bg: parseColor("#162e56"), fg: parseColor("#b0ccfa") },
	light: { bg: parseColor("#e7effb"), fg: parseColor("#2457ad") },
};

export function label(theme: Theme, name = "review") {
	const fg = name === "review summary" ? cobalt[theme.appearance].fg : "customMessageLabel";
	return theme.style(`[${name}]`, { fg, bold: true });
}

export function sinceLine(since: Since, r: Result, theme: Theme) {
	return theme.fg(r.rereview ? "warning" : "text", sinceLabel(since)) + theme.fg("muted", ` · latest ${plain(since.latest)}`);
}

function fileLink(f: Result["findings"][number], root: string, theme: Theme) {
	const text = theme.fg("mdLink", plain(f.file!) + (f.line ? `:${f.line}` : ""));
	if (!getCapabilities().hyperlinks || !isAbsolute(root)) return text;
	return hyperlink(theme.style(text, { underline: true }), pathToFileURL(join(root, f.file!)).href + (f.line ? `#${f.line}` : ""));
}

// Reviewers write paragraphs and steps. Keep them, with every line under its finding.
function paragraphs(text: string, theme: Theme, width: number) {
	return text.trim().split("\n").flatMap(line => wrapTextWithAnsi(plain(line), Math.max(1, width - 2)))
		.map(line => line && theme.fg("muted", "  " + line));
}

// Keep a location with its finding when it fits, otherwise move it below the title. Files are relative to the worktree.
export function findingRows(findings: Result["findings"], root: string, theme: Theme, width: number, mode: "compact" | "evidence" | "overview" = "compact") {
	const evidence = mode === "evidence";
	const rows: string[] = [];
	const idWidth = findings.reduce((max, f) => Math.max(max, visibleWidth(plain(f.id))), 0);
	const severityWidth = findings.reduce((max, f) => Math.max(max, f.severity.length), 0);
	const titleWidth = findings.reduce((max, f) => Math.max(max, visibleWidth(plain(f.title))), 0);
	const titleColumn = idWidth + severityWidth + 8 + 6; // Both dispositions are eight columns.
	// Keep wrapped overview text under its title unless the prefix would crowd it out.
	const hang = mode === "overview" && width - titleColumn >= 20;
	const indent = " ".repeat(titleColumn);
	for (const f of findings) {
		if (evidence && rows.length) rows.push("");
		const id = plain(f.id);
		const prefix = theme.fg("muted", id) + " ".repeat(idWidth - visibleWidth(id) + 2)
			+ theme.fg("muted", disposition(f)) + "  " + theme.fg(severityColors[f.severity], f.severity);
		const title = plain(f.title);
		if (hang || titleColumn + visibleWidth(title) <= width) {
			const [first, ...rest] = hang ? wrapTextWithAnsi(title, width - titleColumn) : [title];
			rows.push(prefix + " ".repeat(severityWidth - f.severity.length + 2) + theme.fg("text", first));
			for (const line of rest) rows.push(indent + theme.fg("text", line));
		} else {
			rows.push(prefix, theme.fg("text", title));
		}
		if (f.file) {
			const location = fileLink(f, root, theme);
			const column = titleColumn + titleWidth + 2;
			if (column + visibleWidth(location) <= width) rows[rows.length - 1] += " ".repeat(titleWidth - visibleWidth(title) + 2) + location;
			else if (mode === "overview" && titleColumn + visibleWidth(title) + 2 + visibleWidth(location) <= width) {
				rows[rows.length - 1] += "  " + location;
			} else if (hang) {
				for (const line of wrapTextWithAnsi(location, width - titleColumn)) rows.push(indent + line);
			} else rows.push("  " + location);
		}
		if (evidence) rows.push(...paragraphs(f.evidence, theme, width));
		if (f.resolution) rows.push(...paragraphs("Resolution: " + f.resolution, theme, width));
	}
	return rows;
}

export function panel(theme: Theme, background: ThemeBg | "summary", pad: number, content: (inner: number) => string[]): Component {
	let cached: { width: number; lines: string[] } | undefined;
	return {
		invalidate() { cached = undefined; },
		render(width) {
			if (width < 1) return [];
			if (cached?.width !== width) {
				const margin = Math.min(pad, Math.floor((width - 1) / 2));
				const lines = content(width - margin * 2);
				const bg = background === "summary" ? cobalt[theme.appearance].bg : background;
				const text = new Text(lines.join("\n"), margin, 1, line => theme.style(line, { bg }));
				// A single double-width glyph may be wider than the entire viewport.
				cached = { width, lines: text.render(width).map(line => truncateToWidth(line, width)) };
			}
			return cached.lines;
		},
	};
}

interface CardOptions { expanded: boolean; outputPad: number; key: string; cwd?: string; durationMs?: number }

export type ReviewDisplay = CardResult | (Progress & { findings?: Result["findings"] });

export function diffLabel(size: Exclude<Progress["diffSize"], undefined>, theme: Theme) {
	if (size === null) return theme.fg("muted", "Diff size unavailable");
	return theme.fg("muted", "Diff: ") + theme.fg("text", `${size.files.toLocaleString("en-US")} file${size.files === 1 ? "" : "s"}`)
		+ theme.fg("toolDiffAdded", ` +${size.added.toLocaleString("en-US")}`)
		+ theme.fg("toolDiffRemoved", ` −${size.removed.toLocaleString("en-US")}`);
}

export function paceLine(pace: NonNullable<Progress["pace"]>, theme: Theme) {
	const usage = pace.usage ? theme.fg("text", plain(pace.usage)) + theme.fg("muted", " · ") : "";
	return usage + theme.fg(pace.saving ? "warning" : pace.usage ? "success" : "muted", plain(pace.reason));
}

// Break lines only between fields.
export function joinFields(parts: string[], dot: string, width: number) {
	const lines = [parts[0]];
	for (const part of parts.slice(1)) {
		const line = lines.at(-1)! + dot + part;
		if (visibleWidth(line) <= width) lines[lines.length - 1] = line;
		else lines.push(part);
	}
	return lines;
}

export function reviewCard(r: ReviewDisplay, theme: Theme, options: CardOptions): Component {
	const bg = r.status === "running" ? "toolPendingBg"
		: r.status !== "completed" || r.outcome === "failed" ? "toolErrorBg"
		: r.outcome === "clean" ? "toolSuccessBg" : "toolPendingBg";
	return panel(theme, bg, options.outputPad, width => {
		const { expanded, key, durationMs } = options;
		const cwd = r.cwd ?? options.cwd;
		const lines: string[] = [];
		const muted = (s: string) => theme.fg("muted", s);
		function row(left: string, right = "") {
			const gap = width - visibleWidth(left) - visibleWidth(right);
			if (!right) lines.push(left);
			else if (gap >= 2) lines.push(left + " ".repeat(gap) + right);
			else lines.push(left, right);
		}
		const dot = muted(" · ");
		function fields(parts: string[], right = "") {
			const rows = joinFields(parts, dot, width);
			lines.push(...rows.slice(0, -1));
			row(rows.at(-1)!, right);
		}
		const status = r.status === "running" ? theme.style("● Running", { fg: "accent", bold: true }) : verdict(r, theme);
		const title = label(theme) + " " + status;
		const round = `Round ${r.round} · ${r.scope}`;
		const cost = r.cost === undefined ? [] : [costLabel(theme, r.cost)];
		if (r.status === "running") {
			const stats = [muted(plain(r.elapsed)), ...cost, theme.fg("text", toolCallCount(r.toolCalls)),
				theme.fg(r.count > (r.advisoryCount ?? 0) ? "warning" : "muted", findingCount(r))];
			const progress = stats.join(dot);
			if (visibleWidth(progress) <= width) fields([title, muted(round), progress]);
			else {
				fields([title, muted(round)]);
				fields(stats);
			}
		} else {
			fields([title, muted(round + (durationMs === undefined ? "" : ` · ${duration(durationMs)}`)), ...cost]);
		}

		const metadata = [muted(plain(r.head.slice(0, 10))), muted(plain(r.model))];
		if (r.thinking) metadata.push(muted(`thinking: ${plain(r.thinking)}`));
		if (r.diffSize !== undefined) metadata.push(diffLabel(r.diffSize, theme));
		fields(metadata, r.status !== "running" && r.outcome === "clean" && !r.findings.length ? muted("No findings") : "");
		if (r.pace && (expanded || r.status === "running")) lines.push(paceLine(r.pace, theme));
		if (r.fallback) lines.push(theme.fg("warning", `Fallback from ${plain(r.fallback.from)}: ${plain(r.fallback.reason)}`));
		if (cwd) lines.push(muted(plain(cwd)) + (r.files ? dot + theme.fg("text", plain(r.files.join(", "))) : ""));
		if (r.status === "running") {
			if (expanded && r.findings?.length) lines.push("", ...findingRows(r.findings, cwd ?? "", theme, width, "evidence"));
			return lines;
		}

		if (expanded || r.status !== "completed") lines.push("", theme.fg("text", plain(r.summary)));
		if (r.findings.length) lines.push("", ...findingRows(expanded ? r.findings : previewFindings(r.findings, 4), cwd ?? "", theme, width, expanded ? "evidence" : "compact"));
		if (!expanded && r.findings.length > 4) lines.push(muted(`… ${r.findings.length - 4} more`));
		for (const limit of r.limits) lines.push(theme.fg("warning", `Limit: ${plain(limit)}`));
		for (const warning of r.warnings ?? []) lines.push(theme.fg("warning", `Warning: ${plain(warning)}`));
		if (r.outcome !== "clean" || r.findings.length) {
			lines.push("");
			const hint = key ? muted(`${key} ${expanded ? "collapse" : "details"}`) : "";
			const action = actionLabel(r, theme) || (r.outcome === "changes_required" ? muted("Re-review not required") : "");
			row(theme.fg("text", findingCount(r.findings)) + (action && dot + action), hint);
		}
		if (expanded) {
			if (r.report) lines.push("", muted("Report  ") + theme.fg("text", plain(r.report)));
			if (r.sessionId) lines.push(muted("Resume  ") + theme.fg("text", `pi --session ${plain(r.sessionId)}`));
		}
		return lines;
	});
}

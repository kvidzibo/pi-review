import type { Theme, ThemeColor } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth, wrapTextWithAnsi, type Component } from "@earendil-works/pi-tui";
import { plain } from "./history.ts";
import type { CardResult, Issue, Progress, Result } from "./schema.ts";

const severityColors: Record<Issue["severity"], ThemeColor> = {
	critical: "error", high: "error", medium: "warning", low: "accent",
};

export function verdictLabel(r: Result) {
	if (r.status === "cancelled") return "× Cancelled";
	if (r.status === "failed" || r.outcome === "failed") return "× Failed";
	if (r.outcome === "clean") return "✓ Clean";
	return r.outcome === "incomplete" ? "! Incomplete" : "! Changes required";
}

function verdict(r: Result, theme: Theme) {
	const fg = r.status !== "completed" || r.outcome === "failed" ? "error" : r.outcome === "clean" ? "success" : "warning";
	return theme.style(verdictLabel(r), { fg, bold: true });
}

export function findingCount(n: number) {
	return `${n} finding${n === 1 ? "" : "s"}`;
}

export function toolCallCount(n: number) {
	return `${n} tool call${n === 1 ? "" : "s"}`;
}

export function duration(ms: number, live = false) {
	if (!live && ms < 1000) return `${Math.round(ms)}ms`;
	const seconds = Math.floor(ms / 1000);
	const minutes = Math.floor(seconds / 60);
	const hours = Math.floor(minutes / 60);
	return (hours ? `${hours}h ` : "") + (minutes ? `${minutes % 60}m ` : "") + `${seconds % 60}s`;
}

interface CardOptions { expanded: boolean; outputPad: number; key: string; cwd?: string; durationMs?: number }

export function reviewCard(r: CardResult | Progress, theme: Theme, options: CardOptions): Component {
	let cached: { width: number; lines: string[] } | undefined;
	return {
		invalidate() { cached = undefined; },
		render(width) {
			if (cached?.width !== width) cached = { width, lines: layout(r, theme, options, width) };
			return cached.lines;
		},
	};
}

function layout(r: CardResult | Progress, theme: Theme, { expanded, outputPad, key, cwd, durationMs }: CardOptions, width: number) {
	if (width < 1) return [];
	const pad = " ".repeat(Math.min(outputPad, Math.floor((width - 1) / 2)));
	const available = width - pad.length * 2;
	const border = (s: string) => theme.fg("borderMuted", s);
	const dim = (s: string) => theme.fg("dim", s);
	const muted = (s: string) => theme.fg("muted", s);
	const status = r.status === "running"
		? theme.style("Running", { fg: "accent", bold: true }) + dim(" · ") + theme.fg("toolTitle", plain(r.elapsed))
			+ dim(" · ") + muted(toolCallCount(r.toolCalls))
		: verdict(r, theme);
	const title = theme.style("Review", { fg: "toolTitle", bold: true }) + dim(" · ") + status;
	const round = muted(`Round ${r.round} · ${r.scope}`);
	const rule = available - visibleWidth(title) - visibleWidth(round) - 8;
	// When the header no longer fits, use the full text width instead of clipping the verdict.
	const framed = rule >= 1;
	const inner = framed ? available - 6 : available;
	const lines: string[] = [];
	function row(left: string, right = "", indent = 0) {
		const gap = inner - visibleWidth(left) - visibleWidth(right);
		if (right && gap >= 2) left += " ".repeat(gap) + right;
		else if (right) {
			row(left);
			row((indent + visibleWidth(right) <= inner ? " ".repeat(indent) : "") + right);
			return;
		}
		for (const line of wrapTextWithAnsi(left, inner)) {
			const text = truncateToWidth(line, inner, "…", framed);
			lines.push(framed ? border("│  ") + text + border("  │") : text);
		}
	}

	function finish() {
		if (framed) lines.push(border(`╰${"─".repeat(available - 2)}╯`));
		return lines.map(line => pad + line + pad);
	}

	if (framed) lines.push(border("╭─ ") + title + border(` ${"─".repeat(rule)} `) + round + border(" ─╮"));
	else row(title, round);
	const metadata = [theme.fg("accent", plain(r.head.slice(0, 10))), muted(plain(r.model))];
	if (r.thinking) metadata.push(muted(`thinking: ${plain(r.thinking)}`));
	if (durationMs !== undefined) metadata.push(muted(duration(durationMs)));
	const count = r.status === "running" ? theme.fg(r.count ? "warning" : "muted", findingCount(r.count))
		: r.outcome === "clean" ? muted("No findings") : "";
	// Break between fields, not at the separator or inside the thinking label.
	let left = metadata[0];
	for (let i = 1; i < metadata.length; i++) {
		const joined = left + dim(" · ") + metadata[i];
		const reserve = count && i === metadata.length - 1 ? visibleWidth(count) + 2 : 0;
		if (visibleWidth(joined) + reserve <= inner) left = joined;
		else {
			row(left);
			left = metadata[i];
		}
	}
	row(left, count);
	if (cwd) row(muted(plain(cwd)));
	if (r.status === "running") return finish();
	if (expanded) row(muted(plain(r.summary)));
	if (r.findings.length) row("");
	for (const f of r.findings.slice(0, expanded ? undefined : 4)) {
		const label = f.severity.toUpperCase();
		const badge = label.padStart((8 + label.length) / 2).padEnd(8);
		const tag = theme.style(badge, { fg: severityColors[f.severity], bg: "toolPendingBg", bold: true });
		const prefix = `${tag}  ${dim(plain(f.id))}`;
		const title = plain(f.title);
		const location = f.file ? theme.fg("mdLink", plain(f.file) + (f.line ? `:${f.line}` : "")) : "";
		const indent = visibleWidth(prefix) + 2;
		if (indent + visibleWidth(title) <= inner) row(`${prefix}  ${title}`, location, indent);
		else {
			row(prefix);
			row(title);
			if (location) row(location);
		}
		if (expanded) row(muted(`  ${plain(f.evidence)}`));
	}
	if (!expanded && r.findings.length > 4) row(dim(`… ${r.findings.length - 4} more`));
	if (r.outcome !== "clean") {
		if (r.findings.length) row("");
		const count = findingCount(r.findings.length);
		const next = r.outcome === "changes_required" && !r.limits.length ? "Re-review after fixes" : "Re-review required";
		const hint = key ? dim(`${key} ${expanded ? "collapse" : "details"}`) : "";
		row(theme.style(count, { fg: "toolTitle", bold: true }) + (r.rereview ? dim(" · ") + muted(next) : ""), hint);
	}
	if (!expanded && r.status !== "completed") row(muted(plain(r.summary)));
	for (const limit of r.limits) row(theme.fg("warning", `Limit: ${plain(limit)}`));
	if (expanded) {
		row(dim(plain(r.report)));
		if (r.sessionId) row(dim(`pi --session ${r.sessionId}`));
	}
	return finish();
}

import type { Theme } from "@earendil-works/pi-coding-agent";
import { sliceByColumn, visibleWidth, wrapTextWithAnsi, type Component } from "@earendil-works/pi-tui";
import { answered, duration, findingRows, label, panel, rereviewStatus, sinceLine, verdict, verdictLabel } from "./card.ts";
import { disposition, findingCount, previewFindings } from "./findings.ts";
import { plain, reviewAction } from "./history.ts";
import type { Result, ReviewGroup, SessionRecap, SessionReview, Settings, Since } from "./schema.ts";

// Plain-text /review for non-TUI clients. Only immediate results can safely link comment.md.
export function reviewNotice(r: Result, durationMs: number) {
	const action = reviewAction(r);
	const lines = [`Round ${r.round} · ${r.scope} · ${r.head.slice(0, 10)} · ${plain(r.model)} · ${duration(durationMs)}`,
		`${r.status} · ${r.outcome} · ${findingCount(r.findings)}${action ? ` · ${action}` : ""}`];
	if (r.fallback) lines.push(`Fallback from ${plain(r.fallback.from)}: ${plain(r.fallback.reason)}`);
	for (const f of r.findings) {
		const location = f.file ? ` ${plain(f.file)}${f.line ? `:${f.line}` : ""}` : "";
		lines.push(`${plain(f.id)} ${disposition(f)} ${f.severity.toUpperCase()}${location}  ${plain(f.title)}`);
		lines.push(plain(f.evidence));
	}
	lines.push(plain(r.summary));
	for (const limit of r.limits) lines.push(`Limit: ${plain(limit)}`);
	for (const warning of r.warnings ?? []) lines.push(`Warning: ${plain(warning)}`);
	lines.push(plain(r.report));
	if (r.sessionId) lines.push(`pi --session ${r.sessionId}`);
	return lines.join("\n");
}

export function reviewGroups(reviews: SessionReview[]) {
	const groups = new Map<string, ReviewGroup>();
	for (const { cwd, task, result, durationMs } of reviews) {
		if (!task) continue;
		const key = `${cwd}:${task.cycle}`;
		const group = groups.get(key) ?? { cwd, target: task.target, rounds: [], ...(task.files && { files: task.files }) };
		group.rounds.push({ r: result, durationMs });
		groups.set(key, group);
	}
	return [...groups.values()];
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
	const { r: last } = groups.at(-1)!.rounds.at(-1)!;
	const rechecked = new Set<Result>();
	const unconfirmed = new Set<string>();
	for (const { rounds } of groups) {
		const covered = new Set<string>();
		for (const { r } of rounds.toReversed()) {
			const key = `${r.base}:${r.head}`;
			if (r.status === "completed" && !r.limits.length) covered.add(key);
			if (r === last || !r.limits.length) continue;
			if (covered.has(key)) {
				rechecked.add(r);
				continue;
			}
			// A repeated limit on this exact range is confirmed current, not an unknown earlier gap.
			for (const limit of r.limits) {
				if (r.base !== last.base || r.head !== last.head || !last.limits.includes(limit)) unconfirmed.add(limit);
			}
		}
	}
	return { rechecked, limits: [...unconfirmed] };
}

function headline(r: Result, since: Since | undefined, theme: Theme) {
	if (!since) return verdict(r, theme);
	return theme.style(`${since.count ? "Changes committed" : "Branch changed"} after round ${r.round}`, { fg: r.rereview ? "warning" : "text", bold: true });
}

function needsRetry(previous?: Result) {
	return previous && (previous.status !== "completed" || previous.limits.length > 0);
}

function roundStatus(r: Result, theme: Theme, color: "text" | "muted" = "muted") {
	if (!r.rereview && !r.blocked) return theme.fg(color, "Re-review not required");
	return r.rereview && !r.blocked ? theme.fg("warning", "↻ Re-review required") : rereviewStatus(r, theme);
}

function roundRows(groups: ReviewGroup[], theme: Theme, width: number) {
	const multipleCycles = groups.length > 1;
	const rows = groups.flatMap(({ rounds }) => {
		const { r: end } = rounds.at(-1)!;
		const start = rounds[0].r.round;
		// Manual reviews can leave gaps in the task's worktree attempt numbers.
		if (multipleCycles && rounds.length > 1 && rounds.every(({ r }, i) => r.round === start + i && (!i || needsRetry(rounds[i - 1].r)) &&
			r.head === end.head && r.base === end.base && r.status === end.status && r.outcome === end.outcome &&
			r.rereview === end.rereview && r.blocked === end.blocked && !r.findings.length)) {
			return [{ r: end, name: `Rounds ${start}–${end.round}` }];
		}
		return rounds.map(({ r }, i) => ({ r, name: `Round ${r.round}${needsRetry(rounds[i - 1]?.r) ? " (retry)" : ""}` }));
	}).map(({ r, name }) => ({
		r, name: name + (multipleCycles ? `  ${range(r)}` : ""),
		result: r.outcome === "changes_required" ? findingCount(r.findings)
			: verdictLabel(r) + (r.outcome === "clean" && r.findings.length ? ` · ${findingCount(r.findings)}` : ""),
	}));
	const widest = (values: string[]) => Math.max(...values.map(visibleWidth));
	const nameWidth = widest(rows.map(row => row.name));
	const resultWidth = widest(rows.map(row => row.result));
	const pad = (s: string, size: number) => s + " ".repeat(size - visibleWidth(s));
	const lines = rows.map(({ r, name, result }, i) => {
		const latest = i === rows.length - 1;
		const color = latest ? "text" : "muted";
		// Leave the icon column empty when no re-review is required.
		const answer = (r.rereview ? "" : "  ") + roundStatus(r, theme, color);
		const start = (columns: boolean) => theme.style(columns ? pad(name, nameWidth) : name, { fg: color, bold: latest })
			+ "  " + theme.fg(color, columns ? pad(result, resultWidth) : result);
		return { start, answer };
	});
	const inline = lines.every(({ start, answer }) => visibleWidth(start(true)) + 2 + visibleWidth(answer) <= width);
	const shown = lines.flatMap(({ start, answer }) => inline ? [`${start(true)}  ${answer}`] : [start(false), `  ${answer}`]);
	const { since } = groups.at(-1)!;
	if (since) {
		const indent = inline ? nameWidth + 2 : 2;
		shown.push(...wrapTextWithAnsi(sinceLine(since, rows.at(-1)!.r, theme), Math.max(1, width - indent)).map(line => " ".repeat(indent) + line));
	}
	return shown;
}

function recap(groups: ReviewGroup[], { rechecked, limits }: ReturnType<typeof earlierGaps>, mode: Settings["taskSummary"] | "overview", theme: Theme, width: number) {
	const { cwd, target, files, rounds, since } = groups.at(-1)!;
	const { r: last } = rounds.at(-1)!;
	const attempts = groups.flatMap(group => group.rounds);
	const muted = (s: string) => theme.fg("muted", s);
	const warning = (s: string) => theme.fg("warning", s);
	const title = label(theme, "review summary");
	const path = muted(`${plain(cwd)} vs ${plain(target)}`);
	const total = attempts.reduce((sum, a) => sum + a.durationMs, 0);
	const stats = `${attempts.length} review${attempts.length === 1 ? "" : "s"} · ${duration(total)}`;
	if (mode === "overview") {
		const dir = plain(files ? `${cwd} vs ${target}` : cwd);
		const gap = width - visibleWidth(title) - visibleWidth(dir) - visibleWidth(stats) - 2;
		const header = gap >= 2 ? [title + muted("  " + dir + " ".repeat(gap) + stats)] : [title + muted("  " + stats), muted(dir)];
		const lines = [...header, "",
			headline(last, since, theme) + muted(`  ${range(last)} · Round ${last.round} · ${last.scope} · ${findingCount(last.findings)}`),
			...(since ? [sinceLine(since, last, theme)] : []), theme.fg("text", preview(last.summary, width))];
		const firstOf = (notes: string[]) => (notes.length > 1 ? `1 of ${notes.length}: ` : "") + notes[0];
		if (last.limits.length) lines.push(warning(preview(`Limit: ${firstOf(last.limits)}`, width)));
		for (const text of last.warnings ?? []) lines.push(warning(preview(`Warning: ${text}`, width)));
		for (const group of groups.slice(0, -1)) {
			const { r } = group.rounds.at(-1)!;
			if (r.status !== "completed" || r.findings.length) {
				const style = r.outcome === "clean" ? muted : warning;
				lines.push(style(`Earlier cycle · Round ${r.round} · ${verdictLabel(r)} · ${range(r)}`));
			}
		}
		if (limits.length) {
			lines.push("", warning("Earlier coverage gaps · resolution unconfirmed"), muted(preview(firstOf(limits), width)));
		}
		const findings = last.findings.length ? last.findings : attempts.slice(0, -1).flatMap(({ r }) => r.findings);
		if (findings.length) {
			lines.push("", muted(last.findings.length ? "Findings" : "Earlier findings · see rounds for status"));
			for (const f of previewFindings(findings, 3)) {
				const prefix = `${plain(f.id)}  ${disposition(f)}  ${f.severity}  `;
				const title = plain(f.title);
				const room = Math.max(1, width - visibleWidth(prefix));
				const shown = visibleWidth(title) <= room ? title : sliceByColumn(title, 0, room - 1, true) + "…";
				lines.push(muted(prefix) + theme.fg("text", shown));
			}
			if (findings.length > 3) lines.push(muted(`… ${findings.length - 3} more`));
		}
		lines.push("", rereviewStatus(last, theme));
		lines.push("", theme.fg("mdLink", "/review recap") + muted("  Every review, with reasons"));
		return lines;
	}
	if (mode === "detailed") {
		const accent = (s: string) => theme.style(s, { fg: "accent", bold: true });
		const heading = title + (since ? " " + headline(last, since, theme) : "");
		const gap = width - visibleWidth(heading) - visibleWidth(stats);
		const lines = gap >= 2 ? [heading + " ".repeat(gap) + muted(stats)] : [heading, muted(stats)];
		lines.push(groups.length > 1 ? muted(plain(cwd)) : path);
		for (const [cycle, group] of groups.entries()) {
			if (groups.length > 1) lines.push("", accent(`Cycle ${cycle + 1}`) + muted(` · vs ${plain(group.target)}`));
			for (const [i, { r, durationMs }] of group.rounds.entries()) {
				const retry = needsRetry(group.rounds[i - 1]?.r) ? " (retry)" : "";
				const heading = accent(`Round ${r.round}${retry}`) + muted(" · ") + verdict(r, theme, r === last && answered(r, since));
				const count = muted(findingCount(r.findings));
				const rule = width - visibleWidth(heading) - visibleWidth(count) - 2;
				if (groups.length === 1 || i > 0) lines.push("");
				if (rule >= 3) lines.push(heading + muted(` ${"─".repeat(rule)} `) + count);
				else lines.push(heading, count);
				lines.push(muted(`${range(r)} · ${r.scope} · ${plain(r.model)} · ${duration(durationMs)}`), ...(r !== last ? [roundStatus(r, theme)] : since ? [sinceLine(since, r, theme)] : []), "", theme.fg("text", plain(r.summary)));
				for (const limit of r.limits) lines.push("", warning("Coverage limit"), warning(plain(limit)));
				if (r.warnings) lines.push("", ...r.warnings.map(text => warning(`Warning: ${plain(text)}`)));
				if (r.findings.length) lines.push("", ...findingRows(r.findings, cwd, theme, width, "evidence"));
			}
		}
		if (limits.length) lines.push("", warning("Earlier coverage gaps · resolution unconfirmed (see limits above)"));
		lines.push("", (last.rereview || last.blocked ? accent("Next") + "  " : "") + rereviewStatus(last, theme));
		return lines;
	}

	const heading = title + " " + headline(last, since, theme);
	const gap = width - visibleWidth(heading) - visibleWidth(stats);
	const lines = gap >= 2 ? [heading + " ".repeat(gap) + muted(stats)] : [heading, muted(stats)];
	lines.push(path, "", ...roundRows(groups, theme, width), "", theme.fg("text", preview(last.summary, width)));
	if (last.findings.length) lines.push("", ...findingRows(previewFindings(last.findings, 3), cwd, theme, width));
	if (last.findings.length > 3) lines.push(muted(`… ${last.findings.length - 3} more`));
	if (last.limits.length) lines.push(warning(preview(`Limit: ${last.limits[0]}`, width)));
	if (last.limits.length > 1) lines.push(muted(`… ${last.limits.length - 1} more coverage limits`));
	for (const text of last.warnings ?? []) lines.push(warning(preview(`Warning: ${text}`, width)));
	for (const group of groups.slice(0, -1)) {
		const { r: end } = group.rounds.at(-1)!;
		if (end.findings.length || end.status !== "completed") {
			lines.push("", muted(preview(`Earlier cycle · Round ${end.round}: ${end.summary}`, width)), ...findingRows(previewFindings(end.findings, 3), cwd, theme, width));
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

/** One card per worktree or set of files, or nothing when the mode hides them all. */
export function recapCard({ groups, mode, short }: SessionRecap, theme: Theme): Component | undefined {
	if (mode === "off") return;
	const trees = new Map<string, ReviewGroup[]>();
	for (const group of groups) {
		const key = JSON.stringify([group.cwd, group.files]);
		const cycles = trees.get(key) ?? [];
		cycles.push(group);
		trees.set(key, cycles);
	}
	const cards: Component[] = [];
	for (const cycles of trees.values()) {
		const gaps = earlierGaps(cycles);
		if (mode === "issues" && !gaps.limits.length && cycles.every(group => {
			const { r } = group.rounds.at(-1)!;
			return r.outcome === "clean" && !r.findings.length;
		})) continue;
		const multiple = cycles.length > 1 || cycles[0].rounds.length > 1;
		cards.push(panel(theme, "summary", 1, width => recap(cycles, gaps, short && multiple ? "overview" : mode, theme, width)));
	}
	if (!cards.length) return;
	return {
		invalidate() { for (const card of cards) card.invalidate(); },
		render: width => cards.flatMap((card, i) => [...(i ? [""] : []), ...card.render(width)]),
	};
}

/** The recap to save. Leave room for Pi's editor and footer, so that a long one doesn't push the answer out of view. */
export function sessionRecap(groups: ReviewGroup[], mode: Settings["taskSummary"], theme: Theme, width = 80, rows = Infinity): SessionRecap | undefined {
	const recap = { groups, mode, short: false };
	const card = recapCard(recap, theme);
	return card && { ...recap, short: card.render(width).length > rows - 8 };
}

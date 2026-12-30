import type { ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import { sliceByColumn, truncateToWidth, visibleWidth, wrapTextWithAnsi, type Component } from "@earendil-works/pi-tui";
import { actionLabel, duration, findingRows, label, paceLine, panel, rereviewStatus, verdict, verdictLabel } from "./card.ts";
import { disposition, findingCount, previewFindings } from "./findings.ts";
import { plain, reviewAction } from "./history.ts";
import type { Result, Run, SessionReview, Settings } from "./schema.ts";

// Pi's transient notifications accept text, not components, and reserve a column on each side.
// Don't persist a second copy of reviews in the parent session just to render them.
export function notice(card: Component) {
	return card.render(Math.max(1, (process.stdout.columns || 80) - 2)).join("\n");
}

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

export interface ReviewGroup {
	cwd: string;
	target: string;
	files?: string; // Identifies the reviewed file set. Its verdict says nothing about code or other files.
	rounds: { r: Result; durationMs: number }[];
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

export function historyNotice(runs: Run[], theme: Theme) {
	return notice(panel(theme, "customMessageBg", 1, width => {
		const lines = [label(theme, "review history")];
		for (const [i, r] of runs.entries()) {
			lines.push("", verdict(r, theme) + theme.fg("muted", ` · Round ${runs.length - i} · ${r.scope} · ${plain(r.head.slice(0, 10))} · ${findingCount(r.findings)}`));
			const action = actionLabel(r, theme);
			if (action) lines.push(action);
			if (r.pace) lines.push(paceLine(r.pace, theme));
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
	return lines.flatMap(({ start, answer }) => inline ? [`${start(true)}  ${answer}`] : [start(false), `  ${answer}`]);
}

function recap(groups: ReviewGroup[], { rechecked, limits }: ReturnType<typeof earlierGaps>, mode: Settings["taskSummary"] | "overview", theme: Theme, width: number) {
	const { cwd, target, files, rounds } = groups.at(-1)!;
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
			verdict(last, theme) + muted(`  ${range(last)} · Round ${last.round} · ${last.scope} · ${findingCount(last.findings)}`),
			theme.fg("text", preview(last.summary, width))];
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
		lines.push("", theme.fg("mdLink", "/review recap") + muted("  All rounds, findings and reviewer notes"));
		return lines;
	}
	if (mode === "detailed") {
		const accent = (s: string) => theme.style(s, { fg: "accent", bold: true });
		const gap = width - visibleWidth(title) - visibleWidth(stats);
		const lines = gap >= 2 ? [title + " ".repeat(gap) + muted(stats)] : [title, muted(stats)];
		lines.push(groups.length > 1 ? muted(plain(cwd)) : path);
		for (const [cycle, group] of groups.entries()) {
			if (groups.length > 1) lines.push("", accent(`Cycle ${cycle + 1}`) + muted(` · vs ${plain(group.target)}`));
			for (const [i, { r, durationMs }] of group.rounds.entries()) {
				const retry = needsRetry(group.rounds[i - 1]?.r) ? " (retry)" : "";
				const heading = accent(`Round ${r.round}${retry}`) + muted(" · ") + verdict(r, theme);
				const count = muted(findingCount(r.findings));
				const rule = width - visibleWidth(heading) - visibleWidth(count) - 2;
				if (groups.length === 1 || i > 0) lines.push("");
				if (rule >= 3) lines.push(heading + muted(` ${"─".repeat(rule)} `) + count);
				else lines.push(heading, count);
				lines.push(muted(`${range(r)} · ${r.scope} · ${plain(r.model)} · ${duration(durationMs)}`), ...(r === last ? [] : [roundStatus(r, theme)]), "", theme.fg("text", plain(r.summary)));
				for (const limit of r.limits) lines.push("", warning("Coverage limit"), warning(plain(limit)));
				if (r.warnings) lines.push("", ...r.warnings.map(text => warning(`Warning: ${plain(text)}`)));
				if (r.findings.length) lines.push("", ...findingRows(r.findings, theme, width, "evidence"));
			}
		}
		if (limits.length) lines.push("", warning("Earlier coverage gaps · resolution unconfirmed (see limits above)"));
		lines.push("", (last.rereview || last.blocked ? accent("Next") + "  " : "") + rereviewStatus(last, theme));
		return lines;
	}

	const heading = title + " " + verdict(last, theme);
	const gap = width - visibleWidth(heading) - visibleWidth(stats);
	const lines = gap >= 2 ? [heading + " ".repeat(gap) + muted(stats)] : [heading, muted(stats)];
	lines.push(path, "", ...roundRows(groups, theme, width), "", theme.fg("text", preview(last.summary, width)));
	if (last.findings.length) lines.push("", ...findingRows(previewFindings(last.findings, 3), theme, width));
	if (last.findings.length > 3) lines.push(muted(`… ${last.findings.length - 3} more`));
	if (last.limits.length) lines.push(warning(preview(`Limit: ${last.limits[0]}`, width)));
	if (last.limits.length > 1) lines.push(muted(`… ${last.limits.length - 1} more coverage limits`));
	for (const text of last.warnings ?? []) lines.push(warning(preview(`Warning: ${text}`, width)));
	for (const group of groups.slice(0, -1)) {
		const { r: end } = group.rounds.at(-1)!;
		if (end.findings.length || end.status !== "completed") {
			lines.push("", muted(preview(`Earlier cycle · Round ${end.round}: ${end.summary}`, width)), ...findingRows(previewFindings(end.findings, 3), theme, width));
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

export function taskSummary(groups: ReviewGroup[], mode: Settings["taskSummary"], theme: Theme, rows?: number) {
	if (mode === "off") return "";
	const trees = new Map<string, ReviewGroup[]>();
	for (const group of groups) {
		const key = JSON.stringify([group.cwd, group.files]);
		const cycles = trees.get(key) ?? [];
		cycles.push(group);
		trees.set(key, cycles);
	}
	const cards = [];
	for (const cycles of trees.values()) {
		const gaps = earlierGaps(cycles);
		if (mode === "issues" && !gaps.limits.length && cycles.every(group => {
			const { r } = group.rounds.at(-1)!;
			return r.outcome === "clean" && !r.findings.length;
		})) continue;
		const render = (style: typeof mode | "overview") => notice(panel(theme, "summary", 1, width => recap(cycles, gaps, style, theme, width)));
		const multiple = cycles.length > 1 || cycles[0].rounds.length > 1;
		cards.push({ full: render(mode), overview: multiple ? () => render("overview") : undefined });
	}
	// Pi sends a single notification for all worktrees. Leave room for its editor and footer.
	const full = cards.map(card => card.full).join("\n\n");
	if (!rows || full.split("\n").length <= rows - 8) return full;
	return cards.map(card => card.overview?.() ?? card.full).join("\n\n");
}

// The parent session may be outside the reviewed worktree. Use the settled task snapshot,
// never the current worktree's history or a comment.md that may since have been replaced.
export async function showRecap(ctx: ExtensionContext, groups: ReviewGroup[]) {
	const entries = groups.flatMap(({ cwd, target, rounds }) => rounds.map(a => ({ ...a, cwd, target })));
	const multipleTrees = groups.some(group => group.cwd !== groups[0].cwd);
	await ctx.ui.custom<void>((tui, theme, keys, done) => {
		let selected = 0, top = 0;
		let card: Component | undefined;
		const count = () => Math.min(entries.length, Math.max(1, Math.floor(tui.terminal.rows / 4)));
		const page = () => Math.max(1, tui.terminal.rows - count() - 9);
		const muted = (s: string) => theme.fg("muted", s);
		return {
			capturesViewportInput: true,
			invalidate() { card = undefined; },
			render(width) {
				const { r, durationMs, cwd, target } = entries[selected];
				const start = Math.max(0, selected - count() + 1);
				const index = entries.slice(start, start + count()).map(({ r, durationMs, cwd: tree }, i) => {
					const name = `Round ${r.round}  ${range(r)}  `;
					const prefix = start + i === selected ? theme.fg("accent", "› " + name) : muted("  " + name);
					const time = duration(durationMs).padStart(7);
					const notes = r.limits.length ? `  ${r.limits.length} note${r.limits.length > 1 ? "s" : ""}` : "";
					const pad = " ".repeat(Math.max(1, 18 - visibleWidth(verdictLabel(r))));
					return truncateToWidth(prefix + verdict(r, theme) + muted(pad + time + notes + (multipleTrees ? "  " + plain(tree) : "")), width);
				});
				card ??= panel(theme, "summary", 1, inner => {
					const lines = [label(theme, "review details") + muted(`  ${plain(cwd)} vs ${plain(target)}`),
						muted(`Round ${r.round} · ${r.scope} · ${range(r)} · ${plain(r.model)} · ${duration(durationMs)}`),
						rereviewStatus(r, theme), "", theme.fg("text", plain(r.summary))];
					if (r.findings.length) lines.push("", ...findingRows(r.findings, theme, inner, "evidence"));
					if (r.limits.length) lines.push("", theme.fg("warning", "Coverage limits"), ...r.limits.map(s => "• " + plain(s)));
					if (r.warnings) lines.push("", ...r.warnings.map(s => theme.fg("warning", `Warning: ${plain(s)}`)));
					return lines;
				});
				const lines = card.render(width);
				const height = page();
				top = Math.max(0, Math.min(top, lines.length - height));
				const hint = `← → round · ↑ ↓ scroll · Esc back  ${top + 1}–${Math.min(top + height, lines.length)}/${lines.length}`;
				return [...index, ...lines.slice(top, top + height), truncateToWidth(muted(hint), width)];
			},
			handleInput(data) {
				if (keys.matches(data, "tui.select.cancel") || keys.matches(data, "tui.select.confirm")) return done();
				if (keys.matches(data, "tui.select.up")) top--;
				else if (keys.matches(data, "tui.select.down")) top++;
				else if (keys.matches(data, "tui.select.pageUp")) top -= page();
				else if (keys.matches(data, "tui.select.pageDown")) top += page();
				else if (keys.matches(data, "tui.editor.cursorLeft") || keys.matches(data, "tui.editor.cursorRight")) {
					const step = keys.matches(data, "tui.editor.cursorLeft") ? -1 : 1;
					selected = (selected + step + entries.length) % entries.length;
					card = undefined;
					top = 0;
				} else return;
				tui.requestRender();
			},
		};
	}, { overlay: true, overlayOptions: { width: "100%", anchor: "top-left" } });
}

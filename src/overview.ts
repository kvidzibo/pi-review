import type { ExtensionContext, ExtensionUIContext, Theme } from "@earendil-works/pi-coding-agent";
import { type Component, Container, isKeyRelease, matchesKey, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { answered, costLabel, diffLabel, duration, findingRows, paceLine, reviewCard, type ReviewDisplay, toolCallCount, verdict } from "./card.ts";
import { findingCount } from "./findings.ts";
import { plain } from "./history.ts";
import type { CardResult, Progress, SessionReview, Since } from "./schema.ts";
import { sinceLabel } from "./since.ts";

export interface Entry {
	cwd: string;
	result: ReviewDisplay;
	attempt?: number;
	durationMs?: number;
	diffSize?: Progress["diffSize"];
	task?: SessionReview["task"];
	since?: Since;
}
export type Finished = Entry & { result: CardResult };

// One terminal per process, so one list can be open.
let listed = false;

/** Hide the card of a running review while the Reviews list shows the same. */
export function unlessListed(card: Component): Component {
	return { invalidate: () => card.invalidate(), render: width => listed ? [] : card.render(width) };
}

export function showLive(ctx: ExtensionContext, key: string, progress: Progress) {
	ctx.ui.setWidget(key, (_, theme) => unlessListed(reviewCard(progress, theme, { expanded: false, outputPad: 1, key: "" })));
}

/** The terminal round. Older sessions saved a task-local one; only a finding can recover its worktree ID. */
export function roundId({ attempt, result }: Finished) {
	return attempt ? "R" + attempt : result.findings[0]?.id.match(/^R\d+(?=-F\d+$)/)?.[0] ?? "—";
}

function row(entry: Entry, theme: Theme) {
	const { result: r } = entry;
	const cost = r.cost === undefined ? "" : costLabel(theme, r.cost);
	if (r.status === "running") {
		return { entry, cost, id: "R" + r.round, status: theme.style("● Running", { fg: "accent", bold: true }), time: plain(r.elapsed) };
	}
	return { entry, cost, id: roundId(entry as Finished), status: verdict(r, theme, answered(r, entry.since)), time: duration(entry.durationMs ?? 0) };
}

type Row = ReturnType<typeof row>;

function layout(entries: readonly Finished[], live: Row[], theme: Theme, width: number) {
	const finished = [...entries].reverse().map(entry => row(entry, theme));
	let idWidth = 0, statusWidth = 0, timeWidth = 0, costWidth = 0;
	for (const { id, status, time, cost } of [...live, ...finished]) {
		idWidth = Math.max(idWidth, id.length);
		statusWidth = Math.max(statusWidth, visibleWidth(status));
		timeWidth = Math.max(timeWidth, time.length);
		costWidth = Math.max(costWidth, visibleWidth(cost));
	}
	const fits = ({ id, status, time, cost }: Row) =>
		id.length <= idWidth && visibleWidth(status) <= statusWidth && time.length <= timeWidth && visibleWidth(cost) <= costWidth;
	const muted = (text: string) => theme.fg("muted", text);
	const divider = theme.fg("dim", "─".repeat(width));
	const dot = muted("  ·  ");
	function render(rows: Row[]) {
		const lines: string[] = [];
		const owners: Entry[] = []; // The review that a click on each line opens.
		const wrap = (text: string) => lines.push(...wrapTextWithAnsi(text, width));
		for (const { entry, id, status, time, cost } of rows) {
			const { cwd, result: r, diffSize, since } = entry;
			if (lines.length) lines.push(divider);
			const title = muted(id.padEnd(idWidth)) + "  " + status;
			const count = r.status === "running" ? r.count : r.findings.length;
			const findings = findingCount(r.status === "running" ? r : r.findings);
			// A failed review found nothing because it didn't look.
			const stats = count ? [findings] : r.status === "running" || r.status === "completed" ? [muted(findings)] : [];
			if (since) stats.push(theme.fg(r.status !== "running" && r.rereview ? "warning" : "text", sinceLabel(since)));
			if (costWidth) {
				const value = cost || muted("—");
				stats.unshift(" ".repeat(costWidth - visibleWidth(value)) + value);
			}
			if (r.status !== "running" && r.blocked) stats.push(theme.fg("warning", "Blocked"));
			if (r.status === "running") stats.push(muted(toolCallCount(r.toolCalls)));
			else if (r.rereview) stats.push(theme.fg("warning", "↻ Re-review"));
			const line = title + " ".repeat(statusWidth - visibleWidth(status)) + dot + muted(time.padStart(timeWidth)) + dot + stats.join(dot);
			if (visibleWidth(line) <= width) lines.push(line);
			else {
				wrap(title);
				wrap([muted(time), ...stats].join("  "));
			}

			if (diffSize !== undefined) {
				const diff = diffLabel(diffSize, theme);
				const last = lines.length - 1;
				if (visibleWidth(lines[last] + dot + diff) <= width) lines[last] += dot + diff;
				else wrap(diff);
			}

			const path = theme.bold(plain(cwd));
			const meta = [...(r.files ? [plain(r.files.join(", "))] : []), plain(r.head.slice(0, 10)), r.scope, plain(r.model)];
			if (r.thinking) meta.push("thinking: " + plain(r.thinking));
			const info = path + muted(" · " + meta.join(" · "));
			if (visibleWidth(info) <= width) lines.push(info);
			else {
				wrap(path);
				wrap(muted(meta.join(" · ")));
			}
			if (r.pace) wrap(paceLine(r.pace, theme));
			if (r.fallback) wrap(theme.fg("warning", "Fallback from " + plain(r.fallback.from) + ": " + plain(r.fallback.reason)));
			if (r.status === "failed") wrap(theme.fg("text", plain(r.summary)));
			if (r.status !== "running") for (const limit of r.limits) wrap(theme.fg("warning", "Limit: " + plain(limit)));
			for (const finding of findingRows(r.findings ?? [], cwd, theme, width, "overview")) wrap(finding);
			while (owners.length < lines.length) owners.push(entry);
		}
		return { lines, owners };
	}
	return { entries, count: entries.length, width, fits, divider, render, ...render(finished) };
}

function heading(theme: Theme, width: number, running: number, finished: number, scroll: boolean, hint: string) {
	const close = theme.fg("muted", hint + "Esc  close");
	const space = width - visibleWidth(close) - 1;
	if (space < 1) return truncateToWidth(close, width, "");
	const title = theme.bold("Reviews") + theme.fg("accent", "  " + (running + finished));
	const counts = theme.fg("muted", "   " + (running ? running + " running · " + finished + " finished" : "finished"));
	const more = scroll ? theme.fg("accent", "  ↕") : "";
	const left = visibleWidth(title + counts + more) <= space ? title + counts : title;
	return truncateToWidth(left + more, space, "…", true) + " " + close;
}

// Adapted from pi-child (see LICENSE-pi-child.txt). Keep the prompt usable and leave Escape to dialogs and autocomplete first.
export function overview(ui: ExtensionUIContext, active: ReadonlySet<Entry>, getFinished: () => readonly Finished[], read?: (entry: Finished) => void) {
	const key = "pi-review-overview";
	let open = false;
	const close = () => {
		if (open) ui.setWidget(key, undefined);
		open = listed = false;
	};
	return {
		close,
		toggle() {
			if (open) return close();
			open = listed = true;
			ui.setWidget(key, tui => {
				let offset = 0, maxOffset = 0;
				let history: ReturnType<typeof layout> | undefined;
				let owners: (Entry | undefined)[] = [];
				const unsubscribe = ui.onTerminalInput(data => {
					if (isKeyRelease(data) || !matchesKey(data, "escape") || tui.hasOverlay()) return;
					const slot = tui.children.at(-3);
					const prompt = slot instanceof Container && slot.children[0];
					if (!prompt || !("getText" in prompt) || !("onSubmit" in prompt) || typeof prompt.onSubmit !== "function") return;
					if ("isShowingAutocomplete" in prompt && typeof prompt.isShowingAutocomplete === "function"
						&& prompt.isShowingAutocomplete()) return;
					close();
					return { consume: true };
				});
				return {
					invalidate() { history = undefined; },
					dispose: unsubscribe,
					handleMouse(event) {
						if (event.type === "click" && event.button === "left") {
							const entry = owners[event.y];
							if (!read || !entry || entry.result.status === "running") return;
							close();
							read(entry as Finished);
							return { handled: true };
						}
						if (event.type !== "wheel" || !event.wheelDelta || !maxOffset) return;
						offset = Math.max(0, Math.min(maxOffset, offset + Math.sign(event.wheelDelta)));
						return { handled: true };
					},
					render(width) {
						if (width < 1) return [];
						const { theme } = ui;
						const inset = width >= 4 ? " " : "";
						const contentWidth = Math.min(140, Math.max(2, width - 2 * inset.length));
						const finished = getFinished();
						const running = [...active].reverse().map(entry => row(entry, theme));
						// Only rewrap immutable history if the list, available width or aligned columns change.
						if (!history || history.entries !== finished || history.count !== finished.length
							|| history.width !== contentWidth || !running.every(history.fits)) {
							history = layout(finished, running, theme, contentWidth);
						}
						const { lines: live, owners: liveOwners } = history.render(running);
						if (live.length && finished.length) liveOwners.push(liveOwners[live.push(history.divider) - 2]);
						const size = Math.max(1, Math.floor(tui.terminal.rows / 2) - 3);
						// Pin live progress when there's room; otherwise let the whole list scroll.
						const pin = live.length + 2 <= size;
						const available = size - (pin ? live.length : 0);
						maxOffset = Math.max(0, history.lines.length + (pin ? 0 : live.length) - available);
						offset = Math.min(offset, maxOffset);
						const hint = read && finished.length && contentWidth > 90 ? "Click a review to read it   " : "";
						const header = heading(theme, contentWidth, active.size, finished.length, maxOffset > 0, hint);
						const visible = <T>(pinned: T[], past: T[]) => pin ? [...pinned, ...past.slice(offset, offset + available)]
							: pinned.concat(past).slice(offset, offset + available);
						const body = visible(live, history.lines);
						owners = [undefined, undefined, undefined, ...visible<Entry>(liveOwners, history.owners)];
						return [theme.fg("dim", "─".repeat(width)), truncateToWidth(inset + header, width), "",
							...body.map(line => inset + truncateToWidth(line, Math.min(width, contentWidth)))];
					},
				};
			});
		},
	};
}

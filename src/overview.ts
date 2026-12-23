import type { ExtensionUIContext, Theme } from "@earendil-works/pi-coding-agent";
import { Container, isKeyRelease, matchesKey, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { duration, findingCount, findingRows, label, paceLine, type ReviewDisplay, toolCallCount, verdict } from "./card.ts";
import { plain } from "./history.ts";

export interface Entry {
	cwd: string;
	result: ReviewDisplay;
	attempt?: number;
	durationMs?: number;
}

function details({ cwd, result: r, durationMs, attempt }: Entry, theme: Theme, width: number) {
	const muted = (text: string) => theme.fg("muted", text);
	const wrap = (text: string, indent = 1) => {
		const pad = " ".repeat(Math.min(indent, Math.max(0, width - 2)));
		return wrapTextWithAnsi(text, Math.max(2, width - pad.length)).map(line => pad + line);
	};
	const lines: string[] = [];
	const meta = [plain(r.head.slice(0, 10)), plain(r.model)];
	if (r.thinking) meta.push("thinking: " + plain(r.thinking));
	let indent = 1;
	if (r.status === "running") {
		const title = label(theme) + " " + theme.style("● Running", { fg: "accent", bold: true });
		const dot = muted(" · ");
		const round = title + dot + muted("Round " + r.round + " · " + r.scope);
		const stats = [plain(r.elapsed), toolCallCount(r.toolCalls), findingCount(r.count)].join(dot);
		const line = round + dot + stats;
		if (visibleWidth(line) < width) lines.push(" " + line);
		else lines.push(...wrap(round), ...wrap(stats));
	} else {
		const time = duration(durationMs ?? 0);
		// Older sessions saved a task-local round. Only a finding can recover its worktree ID.
		const id = attempt ? "R" + attempt : r.findings[0]?.id.match(/^R\d+(?=-F\d+$)/)?.[0] ?? "—";
		indent = id.length + 3;
		const title = theme.fg("accent", id) + "  " + plain(cwd)
			+ " · " + verdict(r, theme) + " · " + findingCount(r.findings.length);
		const gap = width - visibleWidth(title) - time.length - 2;
		if (gap > 0) lines.push(" " + title + " ".repeat(gap) + muted(time));
		else lines.push(...wrap(title + " · " + muted(time)));
		meta.splice(1, 0, r.scope);
	}
	lines.push(...wrap(muted(meta.join(" · ")), indent));
	if (r.status === "running" && r.pace) lines.push(...wrap(paceLine(r.pace, theme)));
	if (r.fallback) lines.push(...wrap(theme.fg("warning", "Fallback from " + plain(r.fallback.from) + ": " + plain(r.fallback.reason)), indent));
	if (r.status === "running") lines.push(...wrap(muted(plain(cwd))));
	for (const row of findingRows(r.findings ?? [], theme, width - indent)) lines.push(...wrap(row, indent));
	return lines;
}

// Adapted from pi-child (see LICENSE-pi-child.txt). Keep the prompt usable and leave Escape to dialogs and autocomplete first.
export function overview(ui: ExtensionUIContext, active: ReadonlySet<Entry>, getFinished: () => readonly Entry[]) {
	const key = "pi-review-overview";
	let open = false;
	const close = () => {
		if (open) ui.setWidget(key, undefined);
		open = false;
	};
	return {
		close,
		toggle() {
			if (open) return close();
			open = true;
			ui.setWidget(key, tui => {
				let offset = 0, maxOffset = 0;
				let history: { width: number; entries: readonly Entry[]; count: number; lines: string[] } | undefined;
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
						if (event.type !== "wheel" || !event.wheelDelta || !maxOffset) return;
						offset = Math.max(0, Math.min(maxOffset, offset + Math.sign(event.wheelDelta)));
						return { handled: true };
					},
					render(width) {
						const { theme } = ui;
						// Completed entries are immutable. Don't rewrap the entire session on every timer tick.
						const finished = getFinished();
						const render = (entry: Entry) => details(entry, theme, width);
						if (!history || history.width !== width || history.count !== finished.length || history.entries !== finished) {
							history = { width, entries: finished, count: finished.length, lines: [...finished].reverse().flatMap(render) };
						}
						const live = [...active].reverse().flatMap(render);
						const size = Math.max(1, Math.floor(tui.terminal.rows / 2) - 2);
						const heading = (title: string, count: number) => theme.bold(" " + title) + theme.fg("accent", "  " + count);
						const done = heading("Finished reviews", finished.length);
						const title = active.size ? heading("Running reviews", active.size) : done;
						const pinned: string[] = [];
						let lines = history.lines;
						if (live.length) {
							if (finished.length) live.push(done);
							// Pin live progress when there's room; otherwise let the whole list scroll.
							if (live.length + 2 <= size) pinned.push(...live);
							else lines = live.concat(lines);
						}
						const available = size - pinned.length;
						maxOffset = Math.max(0, lines.length - available);
						offset = Math.min(offset, maxOffset);
						const left = title + (maxOffset ? theme.fg("accent", "  ↕") : "");
						const header = left + " ".repeat(Math.max(1, width - visibleWidth(left) - 11)) + theme.fg("muted", "Esc  close");
						return [theme.fg("dim", "─".repeat(width)), header, ...pinned,
							...lines.slice(offset, offset + available)].map(line => truncateToWidth(line, width));
					},
				};
			});
		},
	};
}

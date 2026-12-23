import type { ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import { Container, isKeyRelease, matchesKey, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { duration, findingCount, toolCallCount, verdictLabel } from "./card.ts";
import { plain } from "./history.ts";
import type { Progress, Result } from "./schema.ts";

export interface Entry {
	cwd: string;
	result: Progress | Omit<Result, "report">;
	durationMs?: number;
}

// Adapted from pi-child (see LICENSE-pi-child.txt). Keep the prompt usable and leave Escape to dialogs and autocomplete first.
export function overview(ui: ExtensionUIContext, entries: () => Entry[]) {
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
					invalidate() {},
					dispose: unsubscribe,
					handleMouse(event) {
						if (event.type !== "wheel" || !event.wheelDelta || !maxOffset) return;
						offset = Math.max(0, Math.min(maxOffset, offset + Math.sign(event.wheelDelta)));
						return { handled: true };
					},
					render(width) {
						const { theme } = ui;
						const items = entries();
						const title = items[0]?.result.status === "running" ? " Running reviews" : " Finished reviews";
						const row = (left: string, right: string) => {
							const space = width - visibleWidth(right) - 2;
							if (space < 1) return truncateToWidth(right, width);
							return truncateToWidth(left, space, "…", true) + " " + theme.fg("muted", right);
						};
						const lines = items.flatMap(({ cwd, result: r, durationMs }) => {
							const running = r.status === "running";
							const time = running ? r.elapsed : duration(durationMs ?? 0);
							const state = running ? toolCallCount(r.toolCalls) : verdictLabel(r);
							const count = findingCount(running ? r.count : r.findings.length);
							const label = theme.fg("accent", ` #${r.round}  `);
							const detail = `${plain(cwd)} · ${state} · ${count}`;
							const indent = visibleWidth(label);
							const available = width - indent - visibleWidth(time) - 2;
							if (available < 2) return [row(label, time), ...wrapTextWithAnsi(detail, Math.max(2, width))];
							const [first, ...rest] = wrapTextWithAnsi(detail, available);
							return [row(label + first, time), ...rest.map(line => " ".repeat(indent) + line)];
						});
						const size = Math.max(1, Math.floor(tui.terminal.rows / 2) - 3);
						maxOffset = Math.max(0, lines.length - size);
						offset = Math.min(offset, maxOffset);
						const count = theme.fg("accent", `  ${items.length}${maxOffset ? "  ↕" : ""}`);
						return [theme.fg("dim", "─".repeat(width)), row(theme.bold(title) + count, "Esc  close"), "",
							...lines.slice(offset, offset + size)].map(line => truncateToWidth(line, width));
					},
				};
			});
		},
	};
}

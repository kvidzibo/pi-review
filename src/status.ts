import { FooterComponent, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Container, stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import { statusLine, type BarSettings } from "./bottom-bar.ts";
import type { ReviewDisplay } from "./card.ts";
import { footerIcons } from "./footer-icon.ts";
import { plain } from "./history.ts";
import { showReview } from "./settings.ts";

interface Attempt {
	cwd: string;
	result: ReviewDisplay;
	durationMs?: number;
	runs: number;
	priorMs: number;
}

// Keep one row across worktrees. A click follows the displayed attempt through completion,
// even if another worktree starts a review while the details are open.
export class ReviewStatus {
	private active = new Set<Attempt>();
	private latest?: Attempt;
	private mounted = false;
	private current?: Attempt;
	private text = "";
	private settings: BarSettings = {};
	private icons?: ReturnType<typeof footerIcons>;

	clear() {
		this.icons?.clear();
		this.icons = undefined;
	}

	configure(ctx: ExtensionContext, settings: BarSettings) {
		this.settings = settings;
		this.publish(ctx);
	}

	// Manual /review uses a separate placeholder until Git setup provides a round.
	starting(line: string) {
		const bar = this.settings.bottomBar;
		if (bar?.elapsed !== false) return line;
		return bar.round === false && bar.findings === false ? undefined : "Starting review";
	}

	start(ctx: ExtensionContext, cwd: string, prior: { durationMs: number }[]) {
		const runs = prior.length + 1;
		const priorMs = prior.reduce((sum, r) => sum + r.durationMs, 0);
		let item: Attempt;
		return (result: ReviewDisplay, durationMs?: number) => {
			item ??= { cwd, runs, priorMs, result };
			item.result = result;
			item.durationMs = durationMs;
			if (result.status === "running") this.active.add(item);
			else {
				this.active.delete(item);
				this.latest = item;
			}
			this.current = [...this.active].at(-1) ?? this.latest;
			this.publish(ctx);
		};
	}

	private publish(ctx: ExtensionContext) {
		if (!this.current) return;
		const { result, runs, priorMs, durationMs } = this.current;
		this.text = statusLine(ctx.ui.theme, this.settings, result.status === "running" ? result : {
			status: result.status, outcome: result.outcome, count: result.findings.length, runs, total: priorMs + (durationMs ?? 0),
		}, ctx.mode !== "tui" ? undefined : (color, glyph) => (this.icons ??= footerIcons(ctx.ui)).render(ctx.ui.theme, color, glyph));
		ctx.ui.setStatus("pi-review", this.text || undefined);
		if (this.text && !this.mounted) this.mount(ctx);
	}

	private mount(ctx: ExtensionContext) {
		this.mounted = true;
		// setStatus owns placement. Pi exposes the TUI through component factories, but
		// clears the footer before calling setFooter's factory. Capture only Pi's own
		// footer first; leave custom footers and unknown layouts completely alone.
		ctx.ui.setWidget("pi-review", tui => {
			const dock = tui.children.at(-1);
			const footer = dock instanceof Container && dock.children.length === 1 ? dock.children[0] : undefined;
			if (footer instanceof FooterComponent) this.enableClicks(ctx, footer);
			return new Container();
		}, { placement: "belowEditor" });
		ctx.ui.setWidget("pi-review", undefined);
	}

	private enableClicks(ctx: ExtensionContext, footer: FooterComponent) {
		let shown: Attempt | undefined;
		let row = -1, line = "", text = "", open = false;
		ctx.ui.setFooter((_tui, _theme, data) => ({
			invalidate: () => {
				footer.invalidate();
				this.publish(ctx);
			},
			render: width => {
				// Measure the full label even when the previous frame was compact.
				text = this.text;
				shown = text ? this.current : undefined;
				if (shown?.result.status === "running") {
					const statuses = data.getExtensionStatuses();
					let needed = visibleWidth(text);
					for (const [key, value] of statuses) {
						// Match Pi's single-line status normalization and one-column separator.
						if (key !== "pi-review") needed += 1 + visibleWidth(value.replace(/[ \r\n\t]+/g, " ").trim());
					}
					if (needed > width) text = text.replace("Round ", "R");
					if (statuses.get("pi-review") !== text) ctx.ui.setStatus("pi-review", text);
				}
				const lines = footer.render(width);
				// Hit-test the displayed frame, not a pending timer update or fixed columns.
				row = lines.length - 1;
				line = lines[row] ?? "";
				return lines;
			},
			handleMouse(event) {
				if (event.type !== "click" || event.button !== "left" || event.y !== row || !shown || open) return;
				const visible = stripTerminalSequences(line).replace(/\.\.\.$/, "");
				const status = stripTerminalSequences(text);
				// The footer may have truncated our status. Only the visible portion is clickable.
				const full = visible.indexOf(status);
				const start = full >= 0 ? full : visible.lastIndexOf(status.split(" ", 1)[0]);
				if (start < 0) return;
				const part = visible.slice(start, start + status.length);
				const left = visibleWidth(visible.slice(0, start));
				if (!status.startsWith(part) || event.x < left || event.x >= left + visibleWidth(part)) return;
				open = true;
				void showReview(ctx, shown, true).catch(error => ctx.ui.notify(plain(String(error)), "error"))
					.finally(() => { open = false; });
				return { handled: true };
			},
		}));
	}
}

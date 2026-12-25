import { FooterComponent, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { type Component, Container, stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import { statusLine, type BarSettings } from "./bottom-bar.ts";
import { findingStats } from "./findings.ts";
import { footerIcons } from "./footer-icon.ts";
import { overview, type Entry } from "./overview.ts";

// Keep one shared footer across all worktrees in this session.
export class ReviewStatus {
	private active = new Set<Entry>();
	private finished: Entry[] = [];
	private total = 0;
	private mounted = false;
	private current?: Entry;
	private text = "";
	private panel?: ReturnType<typeof overview>;
	private settings: BarSettings = {};
	private icons?: ReturnType<typeof footerIcons>;

	clear() {
		this.panel?.close();
		this.icons?.clear();
		this.icons = undefined;
	}

	configure(ctx: ExtensionContext, settings: BarSettings) {
		const wasVisible = !!this.text;
		this.settings = settings;
		this.publish(ctx);
		// Only an explicit settings change should dismiss the panel, not a hidden phase.
		if (wasVisible && !this.text) this.panel?.close();
	}

	// Manual /review uses a separate placeholder until Git setup provides a round.
	starting(line: string) {
		const bar = this.settings.bottomBar;
		if (bar?.elapsed !== false) return line.replace(" · ", " ");
		return bar.round === false && bar.findings === false ? undefined : "Starting review";
	}

	restore(ctx: ExtensionContext, finished: Entry[], settings: BarSettings) {
		this.finished = finished;
		this.total = finished.reduce((sum, item) => sum + (item.durationMs ?? 0), 0);
		this.current = finished.at(-1);
		this.configure(ctx, settings);
	}

	start(ctx: ExtensionContext, cwd: string) {
		let item: Entry;
		return (result: Entry["result"], durationMs?: number, diffSize?: Entry["diffSize"]) => {
			item ??= { cwd, result, attempt: result.round };
			item.result = result;
			item.durationMs = durationMs;
			item.diffSize = result.status === "running" ? result.diffSize : diffSize;
			if (result.status === "running") this.active.add(item);
			else {
				this.active.delete(item);
				this.finished.push(item);
				this.total += durationMs ?? 0;
			}
			this.current = [...this.active].at(-1) ?? this.finished.at(-1);
			this.publish(ctx);
		};
	}

	private publish(ctx: ExtensionContext) {
		if (!this.current) return;
		const { result } = this.current;
		this.text = statusLine(ctx.ui.theme, this.settings, result.status === "running" ? result : {
			status: result.status, outcome: result.outcome, ...findingStats(result.findings), runs: this.finished.length, total: this.total,
		}, ctx.mode !== "tui" ? undefined : () => (this.icons ??= footerIcons(ctx.ui)).render(ctx.ui.theme));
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
		const panel = overview(ctx.ui, this.active, () => this.finished);
		this.panel = panel;
		let row = -1, left = 0, right = 0;
		// Preserve FooterComponent identity checks used by pi-child's dock listener.
		ctx.ui.setFooter((_tui, _theme, data) => Object.assign(Object.create(footer), {
			invalidate: () => {
				footer.invalidate();
				this.publish(ctx);
			},
			render: width => {
				// Measure the full label even when the previous frame was compact.
				let text = this.text;
				const statuses = data.getExtensionStatuses();
				left = 0;
				let needed = visibleWidth(text);
				// Pi sorts statuses by key, normalizes whitespace and inserts one space between them.
				// Measure preceding siblings rather than searching for a possibly clipped or repeated label.
				for (const [key, value] of statuses) {
					if (key === "pi-review") continue;
					const size = 1 + visibleWidth(value.replace(/[ \r\n\t]+/g, " ").trim());
					if (key.localeCompare("pi-review") < 0) left += size;
					needed += size;
				}
				if (text && this.current?.result.status === "running") {
					if (needed > width) text = text.replace("Round ", "R");
					if (statuses.get("pi-review") !== text) ctx.ui.setStatus("pi-review", text);
				}
				const lines = footer.render(width);
				// Keep hit bounds from the rendered frame, excluding Pi's truncation marker.
				row = lines.length - 1;
				const visible = stripTerminalSequences(lines[row] ?? "").replace(/\.\.\.$/, "");
				right = Math.min(left + visibleWidth(text), visibleWidth(visible));
				return lines;
			},
			handleMouse(event) {
				if ((event.type !== "click" && event.type !== "press") || event.button !== "left" || event.y !== row || event.x < left || event.x >= right) return;
				// Claim the press too, so a quick second click doesn't start text selection.
				if (event.type === "click") panel.toggle();
				return { handled: true };
			},
		} satisfies Component));
	}
}

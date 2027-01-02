import { FooterComponent, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { isDeepStrictEqual } from "node:util";
import { type Component, Container, stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import { statusLine, type BarSettings } from "./bottom-bar.ts";
import { findingStats } from "./findings.ts";
import { footerIcons } from "./footer-icon.ts";
import { overview, type Entry, type Finished } from "./overview.ts";
import { showReviews } from "./reviews.ts";
import { commitsSince } from "./since.ts";

// Delimit the review's styled fields with zero-column style resets. This lets us
// find our span even when a neighbor renders identical text or changes its width.
const boundary = "\x1b[m\x1b[m";

// Keep one shared footer across all worktrees in this session.
export class ReviewStatus {
	private active = new Set<Entry>();
	private finished: Finished[] = [];
	private changed = new Set<Finished>();
	private total = 0;
	private cost?: number;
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

	/** Compare the last reviewed commit of each worktree with its HEAD. */
	async checkCommits(ctx: ExtensionContext, lifetime: AbortSignal) {
		const latest = new Map<string, Finished>();
		// The snapshot of a file review isn't on the branch.
		for (const item of this.finished) if (!item.task?.files && !item.result.files) latest.set(item.cwd, item);
		let changed = false;
		await Promise.all([...latest.values()].filter(item => item.result.outcome === "changes_required").map(async item => {
			const since = await commitsSince(item.cwd, item.result.head, item.since);
			if (isDeepStrictEqual(since, item.since)) return;
			item.since = since;
			this.changed.add(item);
			changed = true;
		}));
		// Pi rejects any use of the context once its session is replaced.
		if (!changed || lifetime.aborted) return;
		this.finished = [...this.finished]; // The Reviews list caches the layout of this array.
		this.publish(ctx);
	}

	/** The reviews whose later commits changed since the last call. */
	takeChanged() {
		const changed = [...this.changed];
		this.changed.clear();
		return changed;
	}

	since(cwd: string, head: string) {
		return this.finished.findLast(item => item.cwd === cwd && item.result.head === head)?.since;
	}

	read(ctx: ExtensionContext, entry?: Finished) {
		return showReviews(ctx, this.finished, entry);
	}

	private addTotals(item: Entry) {
		this.total += item.durationMs ?? 0;
		if (item.result.cost !== undefined) this.cost = (this.cost ?? 0) + item.result.cost;
	}

	restore(ctx: ExtensionContext, finished: Finished[], settings: BarSettings) {
		this.finished = finished;
		this.total = 0;
		this.cost = undefined;
		for (const item of finished) this.addTotals(item);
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
				this.finished.push(item as Finished);
				this.addTotals(item);
			}
			this.current = [...this.active].at(-1) ?? this.finished.at(-1);
			this.publish(ctx);
		};
	}

	private publish(ctx: ExtensionContext) {
		if (!this.current) return;
		const { result, since } = this.current;
		this.text = statusLine(ctx.ui.theme, this.settings, result.status === "running" ? result : {
			status: result.status, outcome: result.outcome, rereview: result.rereview, ...findingStats(result.findings), runs: this.finished.length, total: this.total, cost: this.cost, since,
		}, ctx.mode !== "tui" ? undefined : (name, fg) => (this.icons ??= footerIcons(ctx.ui)).render(ctx.ui.theme, name, fg));
		if (this.text && !this.mounted) this.mount(ctx);
		ctx.ui.setStatus("pi-review", this.label(this.text));
	}

	private label(text: string) {
		if (!text) return undefined;
		return this.panel ? boundary + text + boundary : text;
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
		const panel = overview(ctx.ui, this.active, () => this.finished, entry => void this.read(ctx, entry));
		this.panel = panel;
		const native: Component = footer;
		// Preserve FooterComponent identity checks used by pi-child's dock listener.
		ctx.ui.setFooter((tui, _theme, data) => {
			const wrapped: Component = Object.assign(Object.create(footer), {
				invalidate: () => {
					footer.invalidate();
					this.publish(ctx);
				},
				render: width => {
					// Other extensions probe at a wider width to measure the unclipped
					// row. Publishing during a probe would toggle Round/R every frame.
					let text = this.text;
					if (text && !this.settings.bottomBar?.short && this.current?.result.status === "running"
						&& width <= tui.terminal.columns) {
						const statuses = data.getExtensionStatuses();
						let needed = visibleWidth(text);
						// Keep the native full-format overflow fallback, not a hit test.
						for (const [key, value] of statuses) {
							if (key !== "pi-review") needed += 1 + visibleWidth(value.replace(/[ \r\n\t]+/g, " ").trim());
						}
						if (needed > width) text = text.replace("Round ", "R");
						const label = this.label(text);
						if (statuses.get("pi-review") !== label) ctx.ui.setStatus("pi-review", label);
					}
					return footer.render(width);
				},
				handleMouse: event => {
					if ((event.type === "click" || event.type === "press") && event.button === "left" && this.text) {
						// Ask the mounted renderer, including any other footer decorators. A
						// clipped span may have lost its closing boundary, but not its start.
						const lines = wrapped.render(event.width);
						const [before, review, after] = (lines.at(-1) ?? "").split(boundary);
						if (event.y === lines.length - 1 && review !== undefined) {
							const left = visibleWidth(before);
							const end = after === undefined ? stripTerminalSequences(review).replace(/\.\.\.$/, "") : review;
							if (event.x >= left && event.x < left + visibleWidth(end)) {
								// Claim the press too, so a quick second click doesn't start text selection.
								if (event.type === "click") panel.toggle();
								return { handled: true };
							}
						}
					}
					return native.handleMouse?.(event);
				},
			} satisfies Component);
			return wrapped;
		});
	}
}

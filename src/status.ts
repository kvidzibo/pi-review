import type { ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { duration, findingCount, verdict, type ReviewDisplay } from "./card.ts";
import { plain } from "./history.ts";
import type { Run } from "./schema.ts";
import { showReview } from "./settings.ts";

interface Attempt {
	cwd: string;
	result: ReviewDisplay;
	durationMs?: number;
	runs: number;
	priorMs: number;
	icon: boolean;
}

function statusLine(item: Attempt, theme: Theme) {
	const { result: r, runs, priorMs, durationMs, icon } = item;
	const mark = theme.fg("customMessageLabel", icon ? "\uf4af" : "[review]"); // Nerd Fonts: oct-code_review
	const muted = (s: string) => theme.fg("muted", s);
	const fields = r.status === "running"
		? [theme.fg("accent", `● Round ${r.round}`), muted(r.elapsed), theme.fg(r.count ? "warning" : "muted", findingCount(r.count))]
		: [r.status === "completed" && r.outcome === "changes_required" ? theme.fg("warning", findingCount(r.findings.length)) : verdict(r, theme),
			theme.fg("text", `${runs} run${runs === 1 ? "" : "s"}`), muted(duration(priorMs + (durationMs ?? 0)))];
	return mark + " " + fields.join(muted(" · "));
}

// Keep one row across worktrees. A click follows the displayed attempt through completion,
// even if another worktree starts a review while the details are open.
export class ReviewStatus {
	private active = new Set<Attempt>();
	private latest?: Attempt;
	private redraw?: () => void;

	start(ctx: ExtensionContext, cwd: string, prior: Run[], icon: boolean) {
		const runs = prior.length + 1;
		const priorMs = prior.reduce((sum, r) => sum + r.durationMs, 0);
		let item: Attempt;
		return (result: ReviewDisplay, durationMs?: number) => {
			item ??= { cwd, runs, priorMs, icon, result };
			item.result = result;
			item.durationMs = durationMs;
			if (result.status === "running") this.active.add(item);
			else {
				this.active.delete(item);
				this.latest = item;
			}
			if (this.redraw) this.redraw();
			else this.mount(ctx);
		};
	}

	private mount(ctx: ExtensionContext) {
		// Pi's setStatus is text-only. A below-editor widget leaves the user's footer intact.
		ctx.ui.setWidget("pi-review", (tui, theme) => {
			this.redraw = () => tui.requestRender();
			let shown: Attempt | undefined;
			let cells = 0, open = false;
			return {
				invalidate() {},
				render: width => {
					shown = [...this.active].at(-1) ?? this.latest;
					if (!shown || width < 1) return [];
					const line = truncateToWidth(statusLine(shown, theme), width);
					cells = visibleWidth(line);
					return [line];
				},
				handleMouse(event) {
					if (event.type !== "click" || event.button !== "left" || event.x >= cells || !shown || open) return;
					open = true;
					void showReview(ctx, shown, true).catch(error => ctx.ui.notify(plain(String(error)), "error"))
						.finally(() => { open = false; });
					return { handled: true };
				},
			};
		}, { placement: "belowEditor" });
	}
}

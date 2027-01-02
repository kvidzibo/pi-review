import type { ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import { matchesKey, truncateToWidth, visibleWidth, type Component } from "@earendil-works/pi-tui";
import { answered, costLabel, diffLabel, duration, findingRows, joinFields, label, paceLine, panel, sinceLine, verdict } from "./card.ts";
import { findingCount } from "./findings.ts";
import { plain, reviewAction } from "./history.ts";
import { roundId, type Finished } from "./overview.ts";
import { sinceLabel } from "./since.ts";

function details({ cwd, result: r, durationMs, diffSize, since }: Finished, theme: Theme) {
	return panel(theme, "summary", 1, width => {
		const muted = (text: string) => theme.fg("muted", text);
		const warning = (text: string) => theme.fg("warning", text);
		const fields = (parts: string[]) => joinFields(parts, muted(" · "), width);
		const action = reviewAction(r);
		const lines = [
			...fields([label(theme, "review details") + " " + verdict(r, theme, answered(r, since)), muted(`Round ${r.round} · ${r.scope} · ${duration(durationMs ?? 0)}`),
				...(r.cost === undefined ? [] : [costLabel(theme, r.cost)])]),
			...fields([muted(plain(cwd)), ...(r.files ? [theme.fg("text", plain(r.files.join(", ")))] : []),
				muted(plain(r.head.slice(0, 10))), muted(plain(r.model)), ...(r.thinking ? [muted(`thinking: ${plain(r.thinking)}`)] : []),
				...(diffSize === undefined ? [] : [diffLabel(diffSize, theme)])]),
		];
		if (r.pace) lines.push(paceLine(r.pace, theme));
		if (r.fallback) lines.push(warning(`Fallback from ${plain(r.fallback.from)}: ${plain(r.fallback.reason)}`));
		if (action) lines.push(warning(action));
		else if (r.outcome === "changes_required") lines.push(muted("Re-review not required"));
		if (since) lines.push(sinceLine(since, r, theme));
		lines.push("", theme.fg("text", plain(r.summary)));
		if (r.findings.length) lines.push("", ...findingRows(r.findings, cwd, theme, width, "evidence"));
		if (r.limits.length) lines.push("", warning("Coverage limits"), ...r.limits.map(limit => theme.fg("text", "• " + plain(limit))));
		if (r.warnings?.length) lines.push("", ...r.warnings.map(text => warning(`Warning: ${plain(text)}`)));
		// Leave out the report: the next review of the worktree replaces that file.
		if (r.sessionId) lines.push("", muted("Resume  ") + theme.fg("text", `pi --session ${plain(r.sessionId)}`));
		return lines;
	});
}

/** Every finished review of this Pi session, newest first: choose one above, read it below. */
export async function showReviews(ctx: ExtensionContext, finished: readonly Finished[], chosen = finished.at(-1)) {
	if (!chosen) return ctx.ui.notify("No finished review in this session.");
	const entries = finished.toReversed();
	await ctx.ui.custom<void>((tui, theme, keys, done) => {
		const muted = (text: string) => theme.fg("muted", text);
		const pad = (text: string, size: number) => text + " ".repeat(Math.max(0, size - visibleWidth(text)));
		const rows = entries.map(entry => {
			const { cwd, result: r, since } = entry;
			return { name: plain(cwd).split("/").at(-1)!, id: roundId(entry), state: verdict(r, theme, answered(r, since)),
				// A failed review found nothing because it didn't look.
				count: r.status === "completed" || r.findings.length ? findingCount(r.findings) : "",
				time: duration(entry.durationMs ?? 0), note: r.rereview ? theme.fg("warning", "↻ Re-review") : since ? muted(sinceLabel(since)) : "" };
		});
		const widest = (key: "name" | "id" | "state" | "count" | "time" | "note") => Math.max(...rows.map(row => visibleWidth(row[key])));
		const widths = { name: widest("name"), id: widest("id"), state: widest("state"), count: widest("count"), time: widest("time"), note: widest("note") };
		let selected = entries.indexOf(chosen), first = 0, top = 0;
		let card: Component | undefined;
		const listed = () => Math.min(entries.length, Math.max(3, Math.floor(tui.terminal.rows / 4)));
		const page = () => Math.max(1, tui.terminal.rows - listed() - 4);
		function choose(index: number) {
			selected = Math.max(0, Math.min(entries.length - 1, index));
			top = 0;
			card = undefined;
		}
		return {
			capturesViewportInput: true,
			invalidate() { card = undefined; },
			render(width) {
				const count = listed(), height = page();
				first = Math.max(selected - count + 1, Math.min(first, selected, entries.length - count));
				// Long folder names must leave room for the verdict.
				const nameWidth = Math.min(widths.name, Math.max(8, Math.floor(width / 3)));
				// The details below repeat the counts and time, so they go first in a narrow window.
				const roomy = nameWidth + widths.id + widths.state + widths.count + widths.time + widths.note + 13 <= width;
				const list = rows.slice(first, first + count).map(({ name, id, state, count, time, note }, i) => {
					const own = first + i === selected;
					const folder = theme.style(truncateToWidth(name, nameWidth, "…", true), { fg: own ? "accent" : "text", bold: own });
					return (own ? theme.fg("accent", "› ") : "  ") + [folder, " " + muted(pad(id, widths.id)), pad(state, widths.state),
						...(roomy ? [muted(pad(count, widths.count)), muted(time.padStart(widths.time))] : []), note].join("  ");
				});
				card ??= details(entries[selected], theme);
				const lines = card.render(width);
				top = Math.max(0, Math.min(top, lines.length - height));
				const title = ` ${theme.bold("Reviews")}${theme.fg("accent", "  " + entries.length)}${muted("   newest first")}`;
				const close = muted("Esc  close ");
				const scroll = lines.length > height ? ` · Page Up/Down scroll  ${top + 1}–${Math.min(top + height, lines.length)}/${lines.length}` : "";
				const shown = [truncateToWidth(title, Math.max(1, width - visibleWidth(close)), "…", true) + close, "", ...list, "",
					...lines.slice(top, top + height), muted(` ↑ ↓ review${scroll}`)];
				// Cover the chat below.
				while (shown.length < tui.terminal.rows) shown.push("");
				return shown.map(line => truncateToWidth(line, width, "…", true));
			},
			handleMouse(event) {
				if (event.type === "wheel" && event.wheelDelta) top += Math.sign(event.wheelDelta) * 3;
				else if (event.type !== "click" || event.button !== "left") return;
				else if (!event.y && event.x >= event.width - 12) done();
				else if (event.y >= 2 && event.y < 2 + listed()) choose(first + event.y - 2);
				else return;
				return { handled: true };
			},
			handleInput(data) {
				if (keys.matches(data, "tui.select.cancel") || keys.matches(data, "tui.select.confirm")) return done();
				if (keys.matches(data, "tui.select.up")) choose(selected - 1);
				else if (keys.matches(data, "tui.select.down")) choose(selected + 1);
				else if (keys.matches(data, "tui.select.pageUp")) top -= page();
				else if (keys.matches(data, "tui.select.pageDown")) top += page();
				else if (matchesKey(data, "home")) choose(0);
				else if (matchesKey(data, "end")) choose(entries.length - 1);
				else return;
				tui.requestRender();
			},
		};
	}, { overlay: true, overlayOptions: { width: "100%", anchor: "top-left" } });
}

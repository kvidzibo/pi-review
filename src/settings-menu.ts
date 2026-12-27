import type { ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import { type Component, type Focusable, CURSOR_MARKER, decodePrintableKey, fuzzyFilter, getSelectPageIndex, Input, matchesKey, renderFakeCursor, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";

export interface MenuItem {
	id: string;
	group: string;
	label: string;
	value: string;
	note: string;
	help: string;
	thinking?: string;
	aliases?: string;
	min?: number;
	max?: number;
}

export interface MenuChoice {
	id: string;
	query: string;
	number?: number;
}

function filter(items: MenuItem[], query: string) {
	const term = query.toLowerCase().trim();
	if (!term) return { list: items, index: 0 };
	// Preserve group order, but select Pi’s best label match ahead of incidental value or alias matches.
	const matches = fuzzyFilter(items, term, item => item.label + (item.thinking ? " & thinking" : ""));
	const list = items.filter(item => matches.includes(item) || [item.value, item.aliases, item.group, item.thinking]
		.some(text => text?.toLowerCase().includes(term)));
	return { list, index: Math.max(0, list.indexOf(matches[0])) };
}

function valueLines(item: MenuItem, width: number) {
	const { value, thinking } = item;
	const full = thinking ? `${value} · ${thinking}` : value;
	if (visibleWidth(full) <= width) return [full];
	// Keep the reasoning level visible even for an exceptionally long provider/model ID.
	const lines = wrapTextWithAnsi(value, width);
	const result = lines.length > 2 ? [lines[0], truncateToWidth(lines[1] + "…", width)] : lines;
	if (thinking) result.push(truncateToWidth(`Thinking: ${thinking}`, width));
	return result;
}

// The viewport and mouse hit map use rendered lines, not item indices: a single
// reviewer can occupy several lines and section headings are not selectable.
function menuRows(theme: Theme, list: MenuItem[], active: MenuItem | undefined, w: number, height: number, editor: Input | undefined, replace: boolean) {
	const notes = w === 128, stacked = w < 40, roomy = height >= 30;
	const valueColumn = stacked ? 2 : notes ? 26 : 24;
	const space = Math.max(1, notes ? 64 : w - valueColumn - 1);
	const body: string[] = [], targets: (MenuItem | undefined)[] = [];
	let focus = 0;
	for (const [i, item] of list.entries()) {
		if (list[i - 1]?.group !== item.group && height >= 21) {
			if (roomy) body.push("");
			body.push("  " + theme.fg("border", item.group) + " " + theme.style("─".repeat(Math.max(0, w - item.group.length - 5)), { fg: "border", dim: true }));
		}
		const selected = item === active;
		const label = (selected ? "→ " : "  ") + item.label;
		let values = valueLines(item, space);
		if (editor && selected) {
			const input = replace ? (editor.focused ? CURSOR_MARKER : "") + renderFakeCursor(truncateToWidth(editor.getValue(), 6) || " ") : editor.render(6)[0];
			values = [input + " ".repeat(Math.max(1, 7 - visibleWidth(input))) + `${item.min}–${item.max}`];
		}
		if (stacked) values.unshift("");
		if (selected) focus = body.length + (stacked && editor ? 1 : 0);
		for (const [j, value] of values.entries()) {
			const left = (j ? "" : label).padEnd(valueColumn);
			const warn = item.id === "reset" || value === "On · inactive";
			let line = theme.fg(selected ? "accent" : "text", left) + theme.fg(warn ? "warning" : selected ? "accent" : "muted", value);
			if (notes && !j) line += " ".repeat(Math.max(1, 65 - visibleWidth(value))) + theme.fg("muted", item.note);
			targets[body.length] = item;
			body.push(selected ? theme.bg(item.id === "reset" ? "toolErrorBg" : "customMessageBg", truncateToWidth(line, w, "…", true)) : line);
		}
	}
	if (!active) body.push("  No matching settings");
	return { body, targets, focus };
}

export function settingsMenu(ctx: ExtensionContext, items: MenuItem[], previous?: MenuChoice, saved?: string) {
	return ctx.ui.custom<MenuChoice | undefined>((tui, theme, keys, done) => {
		const muted = (text: string) => theme.fg("muted", text);
		const search = new Input({ placeholder: "  Type to filter settings", placeholderStyle: muted });
		let { list } = filter(items, previous?.query ?? "");
		// A value-based filter may stop matching after a save. Keep the edited row visible.
		if (previous && list.some(item => item.id === previous.id)) search.setValue(previous.query);
		else list = items;
		let index = Math.max(0, list.findIndex(item => item.id === previous?.id));
		let editor: Input | undefined;
		let replace = false, error = "";
		let rows: (MenuItem | undefined)[] = [];
		let searchRow = 0, clearColumn = 0, hintRow = 0;
		const hints: { start: number; end: number; run: () => void }[] = [];
		const confirm = (keys.getKeys("tui.select.confirm")[0] ?? "enter").replace(/^enter$/, "Enter");
		const cancel = (keys.getKeys("tui.select.cancel")[0] ?? "escape").replace(/^escape$/, "Esc");
		const move = (delta: number) => {
			if (list.length) index = (index + delta + list.length) % list.length;
		};
		function update() {
			const selected = list[index];
			const result = filter(items, search.getValue());
			list = result.list;
			index = search.getValue() ? result.index : Math.max(0, list.indexOf(selected));
		}
		function clear() {
			search.setValue("");
			update();
		}
		function back() {
			if (!editor) return done(undefined);
			editor = undefined;
			error = "";
		}
		function activate() {
			const item = list[index];
			if (!item) return;
			const choice = { id: item.id, query: search.getValue() };
			if (item.min === undefined || item.max === undefined) return done(choice);
			if (!editor) {
				editor = new Input({ prompt: "" });
				editor.setValue(item.value);
				replace = true;
				return;
			}
			const value = editor.getValue().trim();
			if (!/^\d+$/.test(value) || Number(value) < item.min || Number(value) > item.max) {
				error = `Enter a whole number from ${item.min} to ${item.max}.`;
				replace = true;
				return;
			}
			done({ ...choice, number: Number(value) });
		}
		const view: Component & Focusable = {
			capturesViewportInput: true,
			focused: false,
			invalidate() { search.invalidate(); editor?.invalidate(); },
			handleInput(data) {
				saved = undefined;
				if (keys.matches(data, "tui.select.cancel")) back();
				else if (keys.matches(data, "tui.select.confirm") || (!editor && !search.getValue() && matchesKey(data, "space"))) {
					activate();
				} else if (editor) {
					if (replace && (!/\p{Cc}/u.test(data) || decodePrintableKey(data) !== undefined || data.startsWith("\x1b[200~")
						|| keys.matches(data, "tui.editor.deleteCharBackward") || keys.matches(data, "tui.editor.deleteCharForward"))) {
						editor.setValue("");
					}
					replace = false;
					error = "";
					editor.handleInput(data);
				} else if (keys.matches(data, "tui.select.up")) move(-1);
				else if (keys.matches(data, "tui.select.down")) move(1);
				else {
					const page = getSelectPageIndex(keys, data, index, list.length, list.length);
					if (page !== undefined) index = page;
					else {
						const before = search.getValue();
						if (matchesKey(data, "ctrl+u")) search.setValue("");
						else search.handleInput(data);
						if (search.getValue() !== before) update();
					}
				}
				tui.requestRender();
			},
			handleMouse(event) {
				if (event.type === "click" && event.button === "left" && event.y === hintRow) {
					const hint = hints.find(h => event.x >= h.start && event.x < h.end);
					if (!hint) return;
					hint.run();
				} else if (editor) return;
				else if (event.type === "wheel" && event.wheelDelta && list.length) {
					index = Math.max(0, Math.min(list.length - 1, index + (event.wheelDelta < 0 ? -1 : 1)));
				} else if (event.y === searchRow && event.x < clearColumn) {
					return search.handleMouse({ ...event, x: event.x - 2, y: 0 });
				} else if (event.type === "click" && event.button === "left") {
					const item = rows[event.y];
					if (item) { index = list.indexOf(item); activate(); }
					else if (event.y === searchRow && event.x >= clearColumn && event.x < clearColumn + 5) {
						clear();
					} else return;
				} else return;
				saved = undefined;
				tui.requestRender();
				return { handled: true };
			},
			render(width) {
				const w = Math.min(128, width);
				const height = Math.max(1, tui.terminal.rows - 5);
				const roomy = height >= 30;
				const lines: string[] = [];
				const rule = (n: number) => theme.fg("border", "─".repeat(Math.max(0, n)));
				const title = theme.bold(theme.fg("accent", " Review settings "));
				const scope = saved ? theme.fg("success", ` ${saved} · all projects `)
					: muted(w >= 65 ? " All projects · changes save automatically " : " All projects ");
				const gap = w - visibleWidth(title + scope) - 4;
				lines.push(rule(2) + title + (gap > 0 ? rule(gap) + scope : "") + rule(width - w + 2));
				if (roomy) lines.push("");
				searchRow = lines.length;
				const query = search.getValue();
				const count = query ? `${list.length} of ${items.length}` : `${items.length} items`;
				const clearLabel = query && !editor && w >= 40 ? theme.fg("accent", "Clear   ") : "";
				const tail = w >= 26 ? clearLabel + muted(count) : "";
				const fieldWidth = Math.max(1, w - 4 - visibleWidth(tail));
				clearColumn = clearLabel ? fieldWidth + 2 : width;
				search.focused = this.focused && !editor;
				const field = editor ? muted(truncateToWidth(`> ${query || "  Type to filter settings"}`, fieldWidth, "…", true)) : search.render(fieldWidth)[0];
				lines.push("  " + field + tail);

				const active = list[index];
				if (editor) editor.focused = this.focused;
				const { body, targets, focus } = menuRows(theme, list, active, w, height, editor, replace);
				const help = error || active?.help || "Try “model” or “rounds”, or clear the filter.";
				const footer = wrapTextWithAnsi(help, Math.max(1, w - 4)).slice(0, 2).map(line => "  " + theme.fg(error ? "warning" : "muted", line));
				if (roomy) {
					if (w < 100 && footer.length === 1) footer.push("");
					footer.unshift("");
					footer.push("");
				}
				hints.length = 0;
				let hint = "  ";
				const button = (label: string, run: () => void) => {
					const start = visibleWidth(hint);
					hint += theme.fg("text", label);
					hints.push({ start, end: visibleWidth(hint), run });
				};
				const sep = muted("  ·  ");
				if (editor) {
					button(confirm + " save for all projects", activate);
				} else {
					if (active) {
						button("↑", () => move(-1));
						button("↓", () => move(1));
						hint += muted(" move") + sep;
						const action = active.min !== undefined || active.id === "json" ? "edit" : active.id === "summary" ? "view" : "open";
						button(confirm + (query ? " " : "/Space ") + action, activate);
						hint += sep;
					}
					if (query) button("Ctrl+U clear", clear);
					else hint += muted("Type to filter");
				}
				hint += sep;
				button(cancel + (editor ? " cancel" : " close"), back);
				footer.push(hint, rule(width));
				const limit = Math.max(1, height - lines.length - footer.length);
				const start = Math.max(0, Math.min(body.length - limit, focus - Math.floor(limit / 2)));
				rows = [];
				for (let i = start; i < Math.min(body.length, start + limit); i++) {
					rows[lines.length] = targets[i];
					lines.push(body[i]);
				}
				hintRow = lines.length + footer.length - 2;
				return [...lines, ...footer].map(line => truncateToWidth(line, width));
			},
		};
		return view;
	}, { blocked: { kind: "question", message: "Review settings" } });
}

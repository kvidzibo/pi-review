import type { ExtensionUIContext, ThemeColor } from "@earendil-works/pi-coding-agent";
import { deleteKittyImage, getCapabilities } from "@earendil-works/pi-tui";
import { randomInt } from "node:crypto";
import { deflateSync, gunzipSync } from "node:zlib";

// Verdict masks and virtual placements adapted from pi-child (see LICENSE-pi-child.txt).
// Keep the original source resolution; all placements use two footer cells.
const masks = {
	// rsvg-convert fonts/warning.svg | convert png:- -alpha extract -depth 8 gray:- | gzip -n | base64 -w0
	"⚠": "H4sIAAAAAAAAA7XSPSxDURQH8KOIFgkibSK+2wFpEMEmTIgYSISBRSKWGtTAYJKIRYh0sFhq0EmCxYCoj8F3wkYsYhBBkFY0Qdu/856+19e+vmcQZ3nn5PzuvefePKL/iaTfQJHH/3nWpUtKnyDEiJ7xigRfFdqkjfsz7a/AqiYxnANXKTTGskHL9HOzk8h4Cxxp3E7uCbYjsRmVzoicmSCyn4E1osoWE7WzHkxkpoGgnRzASTJtA3cZapL/DiwQ7fEWZVQfBsbVxg0ECokO2VQRLQN+SzypDAJTJBvrBzAXb9aBl5yooXngwxZLGrnlJIWx+IGlGJJ0ANykKQ1NAOFapenmTh/FmMx7wKsgKZfAhUFMN9gUi9kQZ81R44iWTY9frp8s9VpeGNl2Rx7NKGU9vLJXKlTjxV+EyOwDPFLDfno3rHyQSBHzXFtAyCoV/LBPWUJi+wRc8gHHvLZaKqpCwKSQ8D/hM8um9Q3u6EiLwIPws20Cs4pJM/IURTnvWsLfFWCv3Jo4nGxy2QxANw7F99zXI4E68dD0OZ+WCO3WSKMZCjTmMalf/0/xDSUNUlAQBQAA",
	"✔": "H4sIAAAAAAAAA5XTO0gDQRAG4D93mMTOBwkWIYigghZiJRgbG+EKOxs7BRubw85KCAaxEIIEbMROsBCxEKwkTQQDUdOZQu1MoYURDsWoya1kZ9dgc5nd6gbmY29mZwDmmb9plFLcZHWGz4UQwkuYmK5MXcjjGqDBohDGauFNI/4fWjvaiHt2NyJH2nyko1zUV9DojN+/gYoydTfERvE7XdEk26D3VqFijI96rhU67eaj6KVCuxYfhQ414htgS6F9fvOAZYUOTND0N6HjwJpSpX87F68SugrsXsJrTXRSh/YFocfgd3JlUk6HGUKvo8FlkHrvp8hpyrDpBCMkf2Tehgxiz3TVZgcE0Ba9yOJPCOXtjmrCl5mrAFYIPXEmlrr2YGPIk1+NGQbCHN2wZKuZ3eYggHapuk6oHOapRUqn+j7HeQhWWbTPGhMBThsVDPYwr9HXGB9hylcqbYD+hqISMVIjchX9WSME5FpqzxAhnK3Vspz3/QVY25dZmAcAAA==",
	"✖": "H4sIAAAAAAAAA2NgIAqw9b1718eGX7z//////1cyoithXAkS74dw3oLY/1vR1bSChd8iq/mfiKok8T+ymn4I75cTshKnXxBRqF0cRyHcjzoIJRrvIGKnuKACIrchAvfEGXCKYOjCZjKD3Q+I4ComsK+XQF3oguKLBIgoJATaoJx0tNBAEkdRjxKqcPNR7UUBHMcgUu+g7j/GgaEE4V8MXyMDWAhg+BoZwFyC4WtkkAhTk4hTCdzXGCFDkl1EuJkIvxMRhsTEBRFxSkTaICKNEZFWiUjzxOQdYvIgMXmZmDKBmLKFmDKKIAAAeMydAxAFAAA=",
};
type Glyph = keyof typeof masks;

function upload(id: number, glyph: Glyph, rgb: number[]) {
	const alpha = gunzipSync(Buffer.from(masks[glyph], "base64"));
	const rgba = Buffer.alloc(4 * alpha.length);
	alpha.forEach((a, i) => {
		rgba.set(rgb, i * 4);
		rgba[i * 4 + 3] = a;
	});
	const header = `\x1b_Ga=T,U=1,q=2,i=${id},f=32,s=${alpha.length / 36},v=36,o=z,c=2,r=1;`;
	return header + deflateSync(rgba).toString("base64") + "\x1b\\";
}

// KITTY_WINDOW_ID alone can leak into other terminals or multiplexer panes.
function directKitty() {
	const { TERM, TERM_PROGRAM, KITTY_WINDOW_ID, TMUX, STY, ZELLIJ } = process.env;
	return KITTY_WINDOW_ID && TERM === "xterm-kitty" && (!TERM_PROGRAM || TERM_PROGRAM.toLowerCase() === "kitty") &&
		!TMUX && !STY && !ZELLIJ && getCapabilities().images === "kitty";
}

// Upload each virtual placement separately, without moving the cursor. Only
// text belongs in setStatus: Pi treats image lines as opaque to overlays and
// redraws the entire alternate screen whenever an image line changes.
export function footerIcons(ui: Pick<ExtensionUIContext, "setWidget">,
	terminal: { isTTY?: boolean; write(text: string): void } = process.stdout) {
	const firstId = randomInt(65536, 0x1000000 - Object.keys(masks).length - 1);
	const cache = new Map<string, { id: number; tint: string; text: string; data: string }>();
	const widget = "pi-review-icon-screen";

	// Kitty stores graphics separately on the normal and alternate screens.
	// Pi's widget TUI reference follows renderer changes even while we're idle.
	function watchScreen() {
		ui.setWidget(widget, tui => {
			let mode = tui.mode;
			return {
				invalidate() {},
				render() {
					if (mode !== tui.mode) {
						mode = tui.mode;
						for (const { data } of cache.values()) terminal.write(data);
					}
					return [];
				},
			};
		}, { placement: "belowEditor" });
	}

	function render(theme: ExtensionUIContext["theme"], color: ThemeColor, glyph: Glyph) {
		if (!terminal.isTTY || !directKitty()) return undefined;

		const tint = theme.getFgAnsi?.(color);
		const match = tint?.match(/38;2;(\d+);(\d+);(\d+)m/);
		if (!match) return undefined;
		// Reusing an ID recolours earlier placements, including printed statuses.
		const key = glyph === "⚠" && color === "muted" ? "muted-warning" : glyph;
		const cached = cache.get(key);
		if (cached?.tint === tint) return cached.text;

		const id = cached?.id ?? firstId + cache.size;
		const data = upload(id, glyph, match.slice(1).map(Number));
		if (!cache.size) watchScreen();
		terminal.write(data);
		// Kitty reads the 24-bit image ID from the placeholder's foreground color.
		const idColor = `\x1b[38;2;${id >> 16};${(id >> 8) & 255};${id & 255}m`;
		const text = idColor + "\u{10eeee}".repeat(2) + "\x1b[39m";
		cache.set(key, { id, tint, text, data });
		return text;
	}

	function clear() {
		if (cache.size) ui.setWidget(widget, undefined);
		for (const { id } of cache.values()) terminal.write(deleteKittyImage(id));
		cache.clear();
	}
	return { render, clear };
}

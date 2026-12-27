import type { ExtensionUIContext, ThemeColor } from "@earendil-works/pi-coding-agent";
import { deleteKittyImage, getCapabilities } from "@earendil-works/pi-tui";
import { randomInt } from "node:crypto";
import { deflateSync, gunzipSync } from "node:zlib";

// Virtual placements adapted from pi-child (see LICENSE-pi-child.txt).
// The status bubbles are review*.svg.
// rsvg-convert fonts/NAME.svg | convert png:- -alpha extract -depth 8 gray:- | gzip -n | base64 -w0
const masks = {
	review: "H4sIAAAAAAAC/2NgGHTA59TP/zjAz1PeECX/8YIAkJrT+NWcBKkBWiSEyxnC////ANFAtbjdCpUkUY1ykTIShVWNwZv/t0D07f9vDHCoASr5fxOiBq4ITQ1ICUQKwUJTA5YwhOg2hCtCVQO04K0hzKmGb/9DnEZAzU3y7CLGzRCpKyDGNZx+Bys6A6LP4w5DBgbFTCkQJZWpSFmc4lQDTGPChNIYNK3+bAVxmCb8xJZWYWkepIFpDkZ69gIb6H0SoheLkp8nvdAcxzgNSM5lwucBxun4lYDUgCyag0cJw3uw/XiVMEwjrISBY+q7R5VMtC18AD0911sQBQAA",
	clean: "H4sIAAAAAAAC/2NgGHTA59TP/zjAz1PeECX/8YIAkJrT+NWcBKkBWiSEyxnC////ANFAtbjdCpXEqkZSkqCajD9/Ygmo8f3z//9B/GqMvwDFmvGqkX4MFNrBgk0NU2aXPIjmvwwUuciH1c2Z//8/VWNgYN0FFHgqi93vnf/BiuYAqc+GOMJH/ilI0UQg8ccbZxiqPoFGUQ6ecFZ7ClbSizcuwIrWMeGPL7X7/w9wEYpTDg0mouMdTQ0wjQkTSmPQtPqzFRwhE35iS6uwNA/SwDQHIz17gQ30PgnRi0XJz5NeaI5jnAYk5zLh8wDjdPxKQGpAFs3Bo4ThPdh+vEoYphFWwsAx9d2jSibaFj4AFnrtRhAFAAA=",
	changes: "H4sIAAAAAAAC/2NgGHTA59TP/zjAz1PeECX/8YIAkJrT+NWcBKkBWiSEyxnC////ANFAtUiiijNnKiJxoZIoahhv/P9/gxG/GnGQE8Txq5ECqZEafmr4/v7//5cPvxqGqf//TyUQzgwMaWkMDJSbwwtyDy9+Naxv//9/y0rALtfz510x7QKmMWFCaQyaVn+2gjhME35iS6uwNA/SwDQHIz17gQ30PgnRi0XJz5NeaI5jnAYk5zLhzIhAWcbp+JWA1IAsmoNHCcN7sP14lTBMI6yEgWPqu0eVTLQtfAALJDCPEAUAAA==",
	incomplete: "H4sIAAAAAAAC/9WUMQ6CQBBFP1ux0RgiNzCcRi08BaHxAB7A3kZNBG9iQ4megILGA2iJW40zoI3AUpnoFH8y2bc7s5ufBX4u5mdDHWHOsxohayyEudiZTBhuNO4awyd6SGa2e9bX4s8yI0fUdUWdURszOFE+AaKyjIBJTqdBkwk5H6BLolLjwEXYZCLOMfSDX00j5iJqMsOUigBYGrMEgoLSYdvMnhLVWlR5//HOFoY95vd57OVVs67uvDFtXn17XjaopOHnaXXgLKv3tiAmm34M5+xYj8p2AWdvR4SRRokFwb3qb0Ww60fgbm/Xlfru5/ME3BSogxAFAAA=",
	failed: "H4sIAAAAAAAC/2NgGHTA59TP/zjAz1PeECX/8YIAkJrT+NWcBKkBWiSEyxnC////ANFAtbjdCpUkTU3S+/NqIFr13PskXGre/f//FKhI7en//+9wqTn/H6QIpOT/eVxqwLJPwYQqTjerPoGEyQstPP4CmwR2FG41EIMQxpBnFzFuJsbvxIQhMXFBWbwD05gwoTQGTas/W0Ecpgk/saVVWJoHaWCag5GevcAGep+E6MWi5OdJLzTHMU4DknOZ8HmAcTp+JSA1IIvm4FHC8B5sP14lDNMIK2HgmPruUSUTbQsfAM+cgJAQBQAA",
	cancelled: "H4sIAAAAAAAC/2NgGHTA59TP/zjAz1PeECX/8YIAkJrT+NWcBKkBWiSEyxnC////ANFAtbjdCpUc0mps956Bg7222NU8Qg66R+SrIcauYRbOwDQmTCiNQdPqz1YQh2nCT2xpFZbmQRqY5mCkZy+wgd4nIXqxKPl50gvNcYzTgORcJnweYJyOXwlIDciiOXiUMLwH249XCcM0wkoYOKa+e1TJRNvCBwBVuOW/EAUAAA==",
	advisory: "H4sIAAAAAAAC/8WUTUhUURSAx6ZmnFnolG7M0fwrQrci6mKsmFqEK2uXKdpeAmmhLoVSNyIoKkgIYrXJH4iIFoUaptkgLhT83aSg44AoYTg2ft7x3Xffe/LUpXf13XO+x7v3nXOew3FJy+t3n5dOKHo9uweEJ17dPkMJhjDWaL6NkTwST+2Nv+8dmooK+t/qPK3kLYj4p8faWXzPZsXuc7JVubkBK2XG/krVLvywnN7zC76lWJ7KX4a35kAbzHg0DDTf0eDWFjw1lMx/bKdrmHbAmowGYixdU04P1EnMirGVIHkAXuiKc5s/Ln1T+S6gY3aMrzrfg3bbrzpJ9LrERgiquDPDcBrgkcQuUAl3iH7lPIEaiUMcqeMUiiqoIpRAk+G4TWHUhUuhUWInZNo64l3Vxpkf2joNRiIAHbbOT6I+/bph1t02Tk6ML+qO3fBSYrFwrkoehFrl+PeJ+DX0RZjSP/8Ri0ZNHS3w26thRoVsv6wwVJgKkzgN31MttSpYgT5LJG0dVh+YerVGDNGEy1ri3Pl4l5cnnmxuPJ+LT0DS6T5I+hifnb/jH3qHpw8FHb5x2nTL/RnTDA7fPWOWC5tDOyK/OVafe8E/weW45HUMNUpVNhAFAAA=",
	warning: "H4sIAAAAAAAAA7XSPSxDURQH8KOIFgkibSK+2wFpEMEmTIgYSISBRSKWGtTAYJKIRYh0sFhq0EmCxYCoj8F3wkYsYhBBkFY0Qdu/856+19e+vmcQZ3nn5PzuvefePKL/iaTfQJHH/3nWpUtKnyDEiJ7xigRfFdqkjfsz7a/AqiYxnANXKTTGskHL9HOzk8h4Cxxp3E7uCbYjsRmVzoicmSCyn4E1osoWE7WzHkxkpoGgnRzASTJtA3cZapL/DiwQ7fEWZVQfBsbVxg0ECokO2VQRLQN+SzypDAJTJBvrBzAXb9aBl5yooXngwxZLGrnlJIWx+IGlGJJ0ANykKQ1NAOFapenmTh/FmMx7wKsgKZfAhUFMN9gUi9kQZ81R44iWTY9frp8s9VpeGNl2Rx7NKGU9vLJXKlTjxV+EyOwDPFLDfno3rHyQSBHzXFtAyCoV/LBPWUJi+wRc8gHHvLZaKqpCwKSQ8D/hM8um9Q3u6EiLwIPws20Cs4pJM/IURTnvWsLfFWCv3Jo4nGxy2QxANw7F99zXI4E68dD0OZ+WCO3WSKMZCjTmMalf/0/xDSUNUlAQBQAA",
	rereview: "H4sIAAAAAAAAA2NgoDFQK7EhpET0w/+/hBR5/v//vwarDJNaaFpagDoTA4MPUE0DFhXaE1/+B4NnkzWxqxGa/uc/HPw5jk2Nzr3/6ABdjcknkOjfPc1p03GpkXkKFPu3QJaBgeU5LjVbgUKfA0AsHoSrClGUeANFfrtC2I1/oUouiqCo2Q0UaoJxuAQhANUmWaDWl1wYoYECooHG9ONXwtAHVOOLISqSH4zEWwJUo4auhPHi//85CO5qoBoFdDXSQMHVCO5sINcCXY05UHAaglsO5Gaiq8kGClYiuA5A7h50NXuAglYILjMw3fwzQ1ViClTylgVJoAsocJYDWQk70Ff/W5BFhD8ARVaxIQRY1wMFPoqimJwOisR9CjCu/GEQPwHNhQtAgl+mWbICXWc19TuItwDdF6yLIQni+8OHPyCsJczoahgYq38gp+WfxYwYSoBAc81vmIq/y7WwqQAB2fy1N16+vrIxWx6XiiEDAFxzjoAQBQAA",
};
export type IconName = keyof typeof masks;

function upload(id: number, name: IconName, rgb: number[]) {
	const alpha = gunzipSync(Buffer.from(masks[name], "base64"));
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

// Upload each virtual placement without moving the cursor. Only
// text belongs in setStatus: Pi treats image lines as opaque to overlays and
// redraws the entire alternate screen whenever an image line changes.
export function footerIcons(ui: Pick<ExtensionUIContext, "setWidget">,
	terminal: { isTTY?: boolean; write(text: string): void } = process.stdout) {
	// Reserve an ID for each icon in each of the few status colours.
	const firstId = randomInt(65536, 0x1000000 - Object.keys(masks).length * 8);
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

	function render(theme: ExtensionUIContext["theme"], name: IconName, fg: ThemeColor) {
		if (!terminal.isTTY || !directKitty()) return undefined;

		const tint = theme.getFgAnsi?.(fg);
		const match = tint?.match(/38;2;(\d+);(\d+);(\d+)m/);
		if (!match) return undefined;
		const key = `${name}:${fg}`;
		const cached = cache.get(key);
		// Reusing an ID recolours earlier placements, including printed statuses.
		if (cached?.tint === tint) return cached.text;

		const id = cached?.id ?? firstId + cache.size;
		const data = upload(id, name, match.slice(1).map(Number));
		if (!cache.size) watchScreen();
		terminal.write(data);
		// Kitty reads the 24-bit image ID from the placeholder's foreground color.
		const idColor = `\x1b[38;2;${id >> 16};${(id >> 8) & 255};${id & 255}m`;
		const text = idColor + "\u{10eeee}".repeat(2) + "\x1b[39m";
		cache.set(key, { id, tint, text, data });
		return text;
	}

	function clear() {
		if (!cache.size) return;
		ui.setWidget(widget, undefined);
		for (const { id } of cache.values()) terminal.write(deleteKittyImage(id));
		cache.clear();
	}
	return { render, clear };
}

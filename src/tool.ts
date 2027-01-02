import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Container, Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { duration, label, reviewCard } from "./card.ts";
import { plain } from "./history.ts";
import type { registerReviews } from "./index.ts";
import { logRun } from "./log.mjs";
import { unlessListed } from "./overview.ts";
import { reviewReplies } from "./reply.ts";
import { cardResult, input, progress, result, validateInput, type CardResult, type Input, type Progress } from "./schema.ts";

// Advertise the shape once; enforce repetitive string and size limits locally.
const parameters = Type.Unsafe<Input>(JSON.parse(JSON.stringify(input, (key, value) =>
	["pattern", "maxLength"].includes(key) ? undefined : value)));

export function registerReviewTool(pi: ExtensionAPI, run: ReturnType<typeof registerReviews>) {
	const lifetime = new AbortController();
	const reply = reviewReplies(lifetime.signal);
	pi.on("session_shutdown", () => lifetime.abort());
	pi.registerTool<typeof parameters, CardResult | Progress | undefined, { header?: Text }>({
		name: "review", label: "Review", parameters, outputSchema: result,
		exposure: "model-only", executionMode: "sequential",
		description: "Review commits against base (previous target or default branch), or text files and folders such as reports against HEAD.",
		promptSnippet: "Independent static Git review.",
		promptGuidelines: [
			"Set review.reviewer only if the user directly requests both model (provider/id) and thinking.",
			"Give review criteria; don't seek approval. Follow the review result's guidance. Read fullResult in full if present.",
		],
		async execute(_id, args, signal, update, ctx) {
			let validated: Input;
			try { validated = validateInput(args); }
			catch (error) {
				logRun({ event: "rejected", via: "tools", parentId: ctx.sessionManager.getSessionId(), cwd: ctx.cwd, error: plain(String(error)) });
				throw error;
			}
			const turn = ctx.signal;
			const cancel = signal && turn ? AbortSignal.any([signal, turn]) : signal ?? turn;
			const { result, details } = await run(ctx, validated, cancel,
				(line, details) => update?.({ content: [{ type: "text", text: line }], details }));
			return { content: [{ type: "text", text: JSON.stringify(reply(result)) }], details,
				structuredContent: result, isError: result.status !== "completed" };
		},
		renderShell: "self",
		renderCall(args, theme, context) {
			if (!context.isPartial) return new Container();
			const cwd = typeof args.cwd === "string" ? `  ${plain(args.cwd)}` : "";
			const header = context.state.header ??= new Text("", 0, 0, line => theme.bg("toolPendingBg", line));
			header.setPaddingX(context.outputPad);
			header.setText(label(theme) + cwd);
			return header;
		},
		renderResult(output, { expanded, isPartial }, theme, context) {
			const cwd = typeof context.args?.cwd === "string" ? context.args.cwd : undefined;
			if (Value.Check(isPartial ? progress : cardResult, output.details)) {
				// Keep the call header during Git setup, until the card can replace it.
				if (isPartial) context.state.header?.setText("");
				const card = reviewCard(output.details, theme, {
					expanded, cwd, outputPad: context.outputPad, key: context.keyText("app.tools.expand"), durationMs: context.durationMs,
				});
				return isPartial ? unlessListed(card) : card;
			}
			const first = output.content[0];
			const message = first?.type === "text" ? plain(first.text) : "";
			const elapsed = context.durationMs === undefined ? "" : ` · ${duration(context.durationMs)}`;
			const title = isPartial ? "" : `${label(theme)}${cwd ? `  ${plain(cwd)}` : ""}${elapsed}\n`;
			return new Text(title + theme.fg(context.isError ? "error" : "toolOutput", message), context.outputPad, isPartial ? 0 : 1,
				line => theme.bg(context.isError ? "toolErrorBg" : "toolPendingBg", line));
		},
	});
}

import {
	copyToClipboard,
	type ExtensionAPI,
	type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import {
	createCopyRawHandler,
	createTuiSelectionCopier,
	type SelectionTuiLike,
} from "./core.ts";

export default function copyFormatExtension(pi: ExtensionAPI): void {
	let activeTui: SelectionTuiLike | undefined;

	const handler = createCopyRawHandler(
		(text) => copyToClipboard(text),
		createTuiSelectionCopier(() => activeTui),
	);

	const attachProbe = (ctx: ExtensionContext): void => {
		if (ctx.mode !== "tui") return;
		ctx.ui.setWidget("copy-format-probe", (tui) => {
			activeTui = tui as unknown as SelectionTuiLike;
			return {
				render: () => [],
				invalidate: () => {},
				dispose: () => {
					activeTui = undefined;
				},
			};
		});
	};

	pi.on("session_start", async (_event, ctx) => {
		attachProbe(ctx);
	});

	pi.on("session_shutdown", async () => {
		activeTui = undefined;
	});

	pi.registerShortcut("ctrl+shift+c", {
		description: "Copy selection or last assistant message as raw Markdown (no TUI wrapping)",
		handler,
	});
}

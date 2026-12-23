import { copyToClipboard, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createCopyRawHandler } from "./core.ts";

export default function copyFormatExtension(pi: ExtensionAPI): void {
	const handler = createCopyRawHandler((text) => copyToClipboard(text));

	pi.registerShortcut("ctrl+shift+c", {
		description: "Copy last assistant message as raw Markdown (no TUI wrapping)",
		handler,
	});
}

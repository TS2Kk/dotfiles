import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, extname, isAbsolute, resolve } from "node:path";
import { convertToPng, type ExtensionAPI, type Theme } from "@earendil-works/pi-coding-agent";
import {
	Container,
	Image,
	resetCapabilitiesCache,
	Spacer,
	Text,
} from "@earendil-works/pi-tui";

const STDOUT_WRAPPED_SYM = Symbol.for("pi.tmux-kitty-images.stdout-wrapped");
const PREVIEW_CUSTOM_TYPE = "user-image-preview";
const MAX_PREVIEW_IMAGES = 4;
const MAX_IMAGE_BYTES = 15 * 1024 * 1024;
const MAX_PREVIEW_WIDTH_CELLS = 60;

// Matches either an already-wrapped tmux DCS passthrough block (kept as-is;
// escaped inner ESC bytes appear as \x1b\x1b, so a lone \x1b\\ closes it)
// or a raw Kitty graphics APC sequence (\x1b_G...\x1b\\) that tmux would drop.
const KITTY_OR_TMUX_DCS_RE = /(\x1bPtmux;(?:\x1b\x1b|[^\x1b])*\x1b\\)|(\x1b_G[^\x1b]*\x1b\\)/g;

const IMAGE_EXT_TO_MIME: Record<string, string> = {
	".png": "image/png",
	".jpg": "image/jpeg",
	".jpeg": "image/jpeg",
	".webp": "image/webp",
	".gif": "image/gif",
};

const IMAGE_PATH_RE =
	/(?:^|[\s"'(\[=，。：；（）【】])(@?(?:\/|~\/|\.\/|\.\.\/)[^\s"'<>()[\]，。：；（）【】]+\.(?:png|jpe?g|webp|gif))(?=$|[\s"',;.)\]，。：；（）【】])/gi;

interface PreviewImageItem {
	data: string;
	mimeType: string;
	filename?: string;
}

interface PreviewMessageDetails {
	items?: PreviewImageItem[];
}

function isRunningInTmux(): boolean {
	return Boolean(process.env.TMUX || process.env.TERM?.toLowerCase().startsWith("tmux"));
}

function isKittyOuterTerminal(): boolean {
	return Boolean(
		process.env.KITTY_WINDOW_ID ||
			process.env.KITTY_PID ||
			process.env.TERM === "xterm-kitty" ||
			process.env.TERM_PROGRAM?.toLowerCase() === "kitty",
	);
}

function wrapKittyGraphicsForTmux(text: string): string {
	if (!text.includes("\x1b_G")) return text;
	return text.replace(KITTY_OR_TMUX_DCS_RE, (full, alreadyWrapped: string | undefined, kittySeq: string | undefined) => {
		if (alreadyWrapped) return alreadyWrapped;
		if (!kittySeq) return full;
		return `\x1bPtmux;${kittySeq.replaceAll("\x1b", "\x1b\x1b")}\x1b\\`;
	});
}

function installTmuxKittyPassthrough(): void {
	if (!isRunningInTmux() || !isKittyOuterTerminal()) return;

	// Enable Kitty image protocol before InteractiveMode / TuiAltScreen reads capabilities.
	// Using env var survives InteractiveMode.init() calling setCapabilityOverrides({}).
	if (!process.env.PI_IMAGE_PROTOCOL) {
		process.env.PI_IMAGE_PROTOCOL = "kitty";
	}
	resetCapabilitiesCache();

	const stdout = process.stdout as NodeJS.WriteStream & { [STDOUT_WRAPPED_SYM]?: boolean };
	if (stdout[STDOUT_WRAPPED_SYM]) return;
	stdout[STDOUT_WRAPPED_SYM] = true;

	const origWrite = stdout.write.bind(stdout);
	const wrappedWrite = function (
		chunk: string | Uint8Array,
		encodingOrCb?: BufferEncoding | ((err?: Error | null) => void),
		cb?: (err?: Error | null) => void,
	): boolean {
		let transformed: string | Uint8Array = chunk;
		if (typeof chunk === "string") {
			if (chunk.includes("\x1b_G")) {
				transformed = wrapKittyGraphicsForTmux(chunk);
			}
		} else if (Buffer.isBuffer(chunk)) {
			if (chunk.includes(Buffer.from("\x1b_G", "ascii"))) {
				transformed = Buffer.from(wrapKittyGraphicsForTmux(chunk.toString("utf8")), "utf8");
			}
		} else if (chunk instanceof Uint8Array) {
			const buf = Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
			if (buf.includes(Buffer.from("\x1b_G", "ascii"))) {
				transformed = Buffer.from(wrapKittyGraphicsForTmux(buf.toString("utf8")), "utf8");
			}
		}
		if (typeof encodingOrCb === "function") {
			return origWrite(transformed, encodingOrCb);
		}
		if (encodingOrCb !== undefined) {
			return origWrite(transformed, encodingOrCb, cb);
		}
		return origWrite(transformed);
	};

	stdout.write = wrappedWrite as typeof stdout.write;
}

// Install eagerly at module load time so TuiAltScreen initializes with Kitty images enabled.
installTmuxKittyPassthrough();

function resolveLocalPath(raw: string, cwd: string): string {
	const cleaned = raw.startsWith("@") ? raw.slice(1) : raw;
	if (cleaned.startsWith("~/")) {
		return resolve(homedir(), cleaned.slice(2));
	}
	return isAbsolute(cleaned) ? cleaned : resolve(cwd, cleaned);
}

function extractImageFilesFromPrompt(prompt: string, cwd: string): PreviewImageItem[] {
	const items: PreviewImageItem[] = [];
	const seen = new Set<string>();
	IMAGE_PATH_RE.lastIndex = 0;

	let match: RegExpExecArray | null;
	while ((match = IMAGE_PATH_RE.exec(prompt)) !== null) {
		if (items.length >= MAX_PREVIEW_IMAGES) break;
		const candidate = match[1];
		if (!candidate || /^https?:\/\//i.test(candidate)) continue;
		const fullPath = resolveLocalPath(candidate, cwd);
		if (seen.has(fullPath)) continue;
		seen.add(fullPath);

		const ext = extname(fullPath).toLowerCase();
		const mimeType = IMAGE_EXT_TO_MIME[ext];
		if (!mimeType || !existsSync(fullPath)) continue;

		try {
			const st = statSync(fullPath);
			if (!st.isFile() || st.size === 0 || st.size > MAX_IMAGE_BYTES) continue;
			const data = readFileSync(fullPath).toString("base64");
			items.push({
				data,
				mimeType,
				filename: fullPath,
			});
		} catch {
			// Skip unreadable files
		}
	}
	return items;
}

function renderPreviewComponent(items: PreviewImageItem[], theme: Theme): Container {
	const container = new Container();
	items.forEach((item, index) => {
		if (index > 0) container.addChild(new Spacer(1));
		const name = item.filename ? `  ${theme.fg("muted", basename(item.filename))}` : "";
		const label = `${theme.fg("warning", `📷 #${index + 1}`)}${name}`;
		container.addChild(new Text(label, 1, 0));
		container.addChild(
			new Image(
				item.data,
				item.mimeType,
				{ fallbackColor: (s) => theme.fg("muted", s) },
				{ maxWidthCells: MAX_PREVIEW_WIDTH_CELLS, filename: item.filename },
			),
		);
	});
	return container;
}

export default function tmuxKittyImagesExtension(pi: ExtensionAPI): void {
	installTmuxKittyPassthrough();

	pi.on("session_start", () => {
		installTmuxKittyPassthrough();
	});

	pi.registerMessageRenderer<PreviewMessageDetails>(PREVIEW_CUSTOM_TYPE, (message, _options, theme) => {
		const items = message.details?.items;
		if (!Array.isArray(items) || items.length === 0) return undefined;
		return renderPreviewComponent(items, theme);
	});

	// Keep pure UI preview entries out of LLM context so zero extra tokens are sent.
	pi.on("context", (event) => {
		const filtered = event.messages.filter(
			(msg) => !(msg.role === "custom" && msg.customType === PREVIEW_CUSTOM_TYPE),
		);
		if (filtered.length === event.messages.length) return;
		return { messages: filtered };
	});

	// Display user-pasted or referenced local images inline in the transcript (📷 #1 ...).
	pi.on("before_agent_start", async (event, ctx) => {
		if (ctx.mode !== "tui" || event.messageType !== "user") return;

		const rawItems: PreviewImageItem[] = [];
		if (Array.isArray(event.images)) {
			for (const img of event.images) {
				if (rawItems.length >= MAX_PREVIEW_IMAGES) break;
				if (img && typeof img.data === "string" && typeof img.mimeType === "string") {
					rawItems.push({ data: img.data, mimeType: img.mimeType });
				}
			}
		}
		if (rawItems.length < MAX_PREVIEW_IMAGES && typeof event.prompt === "string" && event.prompt.length > 0) {
			const fromPrompt = extractImageFilesFromPrompt(event.prompt, ctx.cwd);
			for (const item of fromPrompt) {
				if (rawItems.length >= MAX_PREVIEW_IMAGES) break;
				rawItems.push(item);
			}
		}
		if (rawItems.length === 0) return;

		const items: PreviewImageItem[] = [];
		for (const item of rawItems) {
			if (item.mimeType !== "image/png") {
				try {
					const converted = await convertToPng(item.data, item.mimeType);
					if (converted) {
						items.push({ ...item, data: converted.data, mimeType: converted.mimeType });
						continue;
					}
				} catch {
					// Fall back to original bytes if conversion fails
				}
			}
			items.push(item);
		}

		pi.sendMessage(
			{
				customType: PREVIEW_CUSTOM_TYPE,
				content: "",
				display: true,
				details: { items },
			},
			{ triggerTurn: false },
		);
	});
}

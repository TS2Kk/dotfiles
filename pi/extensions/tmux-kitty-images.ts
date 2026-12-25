import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, extname, isAbsolute, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { ImageContent } from "@earendil-works/pi-ai";
import {
	convertToPng,
	type ExtensionAPI,
	type ExtensionContext,
	resizeImage,
	type Theme,
} from "@earendil-works/pi-coding-agent";
import {
	type Component,
	Image,
	getCellDimensions,
	getImageDimensions,
	getPngDimensions,
	resetCapabilitiesCache,
	truncateToWidth,
	visibleWidth,
} from "@earendil-works/pi-tui";

const STDOUT_WRAPPED_SYM = Symbol.for("pi.tmux-kitty-images.stdout-wrapped");
const IMAGE_REGISTRY_SYM = Symbol.for("pi.pasted-image-registry.v1");
const KITTY_ID_COUNTER_SYM = Symbol.for("pi.tmux-kitty-images.next-id.v1");
const PREVIEW_CUSTOM_TYPE = "user-image-preview";
const DRAFT_PREVIEW_WIDGET_KEY = "draft-image-preview";
const MAX_PREVIEW_IMAGES = 4;
const MAX_IMAGE_BYTES = 15 * 1024 * 1024;
const MAX_UPLOADED_IDS = 64;
const KITTY_CHUNK_SIZE = 4096;
const KITTY_PLACEHOLDER = "\u{10EEEE}";

// Kitty rowcolumn-diacritics.txt indices 0..63, including Pi's default 60-column previews.
const KITTY_DIACRITICS = [
	"\u0305", "\u030D", "\u030E", "\u0310", "\u0312", "\u033D", "\u033E", "\u033F",
	"\u0346", "\u034A", "\u034B", "\u034C", "\u0350", "\u0351", "\u0352", "\u0357",
	"\u035B", "\u0363", "\u0364", "\u0365", "\u0366", "\u0367", "\u0368", "\u0369",
	"\u036A", "\u036B", "\u036C", "\u036D", "\u036E", "\u036F", "\u0483", "\u0484",
	"\u0485", "\u0486", "\u0487", "\u0592", "\u0593", "\u0594", "\u0595", "\u0597",
	"\u0598", "\u0599", "\u059C", "\u059D", "\u059E", "\u059F", "\u05A0", "\u05A1",
	"\u05A8", "\u05A9", "\u05AB", "\u05AC", "\u05AF", "\u05C4", "\u0610", "\u0611",
	"\u0612", "\u0613", "\u0614", "\u0615", "\u0616", "\u0617", "\u0657", "\u0658",
] as const;

const DRAFT_THUMB_ROWS = 4;
const DRAFT_THUMB_MIN_COLS = 6;
const DRAFT_THUMB_MAX_COLS = 14;

const CHAT_THUMB_ROWS = 6;
const CHAT_THUMB_MIN_COLS = 8;
const CHAT_THUMB_MAX_COLS = 22;

const IMAGE_TOKEN_RE = /\[Image #(\d+)\]/g;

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

const FILE_URI_IMAGE_RE = /file:\/\/[^\s"'<>()[\]，。：；（）【】]+\.(?:png|jpe?g|webp|gif)/gi;

interface PastedImageEntry {
	id: number;
	path: string;
	mimeType: string;
	filename: string;
}

interface PastedImageRegistry {
	nextId: number;
	active: Map<number, PastedImageEntry>;
	submitted: Map<number, PastedImageEntry>;
	listeners: Set<() => void>;
}

interface PreviewImageItem {
	data: string;
	mimeType: string;
	filename?: string;
	labelId?: number;
}

interface UploadedThumb {
	labelId: number;
	filename?: string;
	imageId: number;
	cols: number;
	rows: number;
	widthPx?: number;
	heightPx?: number;
}

interface PreviewMessageDetails {
	thumbs?: UploadedThumb[];
}

function getImageRegistry(): PastedImageRegistry {
	const g = globalThis as Record<symbol, unknown>;
	let reg = g[IMAGE_REGISTRY_SYM] as PastedImageRegistry | undefined;
	if (!reg) {
		reg = {
			nextId: 1,
			active: new Map(),
			submitted: new Map(),
			listeners: new Set(),
		};
		g[IMAGE_REGISTRY_SYM] = reg;
	} else if (!reg.listeners) {
		reg.listeners = new Set();
	}
	return reg;
}

function allocateKitty24BitId(): number {
	const g = globalThis as Record<symbol, unknown>;
	let next = typeof g[KITTY_ID_COUNTER_SYM] === "number" ? (g[KITTY_ID_COUNTER_SYM] as number) : 1 + Math.floor(Math.random() * 0xfefefd);
	if (next >= 0xfefefe) next = 0x100001;
	g[KITTY_ID_COUNTER_SYM] = next + 1;
	return next;
}

function lookupPastedImage(id: number): PastedImageEntry | undefined {
	const reg = getImageRegistry();
	return reg.submitted.get(id) ?? reg.active.get(id);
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

function supportsKittyUnicodePlaceholders(): boolean {
	const tp = process.env.TERM_PROGRAM?.toLowerCase() ?? "";
	return (
		isKittyOuterTerminal() ||
		tp === "ghostty" ||
		Boolean(process.env.GHOSTTY_RESOURCES_DIR) ||
		tp === "wezterm" ||
		Boolean(process.env.WEZTERM_PANE)
	);
}

function wrapKittyGraphicsForTmux(text: string): string {
	if (!text.includes("\x1b_G")) return text;
	return text.replace(
		KITTY_OR_TMUX_DCS_RE,
		(full, alreadyWrapped: string | undefined, kittySeq: string | undefined) => {
			if (alreadyWrapped) return alreadyWrapped;
			if (!kittySeq) return full;
			return `\x1bPtmux;${kittySeq.replaceAll("\x1b", "\x1b\x1b")}\x1b\\`;
		},
	);
}

function installTmuxKittyPassthrough(): void {
	if (!isRunningInTmux() || !isKittyOuterTerminal()) return;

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

installTmuxKittyPassthrough();

function buildKittyVirtualUploadSequence(
	base64Png: string,
	imageId: number,
	cols: number,
	rows: number,
): string {
	const header = `a=T,U=1,f=100,q=2,i=${imageId},c=${cols},r=${rows}`;
	if (base64Png.length <= KITTY_CHUNK_SIZE) {
		return `\x1b_G${header};${base64Png}\x1b\\`;
	}
	let out = "";
	for (let offset = 0; offset < base64Png.length; offset += KITTY_CHUNK_SIZE) {
		const chunk = base64Png.slice(offset, offset + KITTY_CHUNK_SIZE);
		const isFirst = offset === 0;
		const isLast = offset + KITTY_CHUNK_SIZE >= base64Png.length;
		if (isFirst) {
			out += `\x1b_G${header},m=1;${chunk}\x1b\\`;
		} else if (isLast) {
			out += `\x1b_Gm=0;${chunk}\x1b\\`;
		} else {
			out += `\x1b_Gm=1;${chunk}\x1b\\`;
		}
	}
	return out;
}

function writeKittyCommand(seq: string): void {
	const payload = isRunningInTmux() ? wrapKittyGraphicsForTmux(seq) : seq;
	try {
		process.stdout.write(payload);
	} catch {
		// ignore write errors on closed stdout
	}
}

function buildPlaceholderRow(imageId: number, row: number, cols: number): string {
	const r = (imageId >> 16) & 0xff;
	const g = (imageId >> 8) & 0xff;
	const b = imageId & 0xff;
	const rowDia = KITTY_DIACRITICS[row] ?? KITTY_DIACRITICS[0];
	let cells = "";
	for (let col = 0; col < cols; col++) {
		const colDia = KITTY_DIACRITICS[col] ?? KITTY_DIACRITICS[0];
		cells += `${KITTY_PLACEHOLDER}${rowDia}${colDia}`;
	}
	return `\x1b[38;2;${r};${g};${b}m${cells}\x1b[39m`;
}

// Tool results append Pi's Image component outside the tool renderer. A normal
// Kitty placement escapes tmux's pane coordinates. Upload a virtual placement
// instead and let tmux position, clip and scroll its cells with the text.
function installPaneImages(): () => void {
	const original = Image.prototype.render;
	const cache = new WeakMap<Image, { sequence: string; lines: string[]; id: number }>();
	const ids = new Set<number>();
	function release(id: number): void {
		if (!ids.delete(id)) return;
		writeKittyCommand(`\x1b_Ga=d,d=I,i=${id},q=2\x1b\\`);
	}
	const collected = new FinalizationRegistry<number>(release);
	function render(this: Image, width: number): readonly string[] {
		// Pi reserves two columns. Fit custom wide previews into the coordinate table.
		const native = original.call(this, Math.min(width, KITTY_DIACRITICS.length + 2));
		const sequence = native[0];
		if (!sequence?.startsWith("\x1b_Ga=T,")) return native;
		const previous = cache.get(this);
		if (previous?.sequence === sequence) return previous.lines;
		const header = sequence.slice(0, sequence.indexOf(";"));
		const cols = Number(/,c=(\d+)(?:,|$)/.exec(header)?.[1]);
		const rows = native.length;
		if (!cols || cols > KITTY_DIACRITICS.length || rows > KITTY_DIACRITICS.length || !/,i=\d+/.test(header)) {
			return [truncateToWidth("[Image]", width)];
		}
		if (previous) {
			collected.unregister(this);
			release(previous.id);
		}
		const id = allocateKitty24BitId();
		// Preserve Pi's PNG transcoding and chunk boundaries. Only the first APC has controls.
		const virtual = header.replace(/,i=\d+/, `,U=1,i=${id}`);
		writeKittyCommand(virtual + sequence.slice(header.length));
		ids.add(id);
		collected.register(this, id, this);
		const lines = Array.from({ length: rows }, (_, row) => buildPlaceholderRow(id, row, cols));
		cache.set(this, { sequence, lines, id });
		return lines;
	}
	Image.prototype.render = render;
	return () => {
		if (Image.prototype.render === render) Image.prototype.render = original;
		for (const id of ids) release(id);
	};
}

function computeThumbGridSize(
	widthPx: number,
	heightPx: number,
	targetRows: number,
	minCols: number,
	maxCols: number,
): { cols: number; rows: number } {
	const cell = getCellDimensions();
	const cellAspect = cell.heightPx > 0 && cell.widthPx > 0 ? cell.heightPx / cell.widthPx : 2.0;
	const safeW = widthPx > 0 ? widthPx : 800;
	const safeH = heightPx > 0 ? heightPx : 600;
	const rows = Math.max(2, Math.min(KITTY_DIACRITICS.length, targetRows));
	const idealCols = Math.round(rows * (safeW / safeH) * cellAspect);
	const cols = Math.max(minCols, Math.min(maxCols, Math.min(KITTY_DIACRITICS.length, idealCols)));
	return { cols, rows };
}

function renderHorizontalThumbStrip(
	thumbs: UploadedThumb[],
	theme: Theme,
	width: number,
	useKittyPlaceholders: boolean,
): string[] {
	if (thumbs.length === 0 || width < 10) return [];

	const gap = "  ";
	const gapW = 2;
	const margin = " ";
	const usableW = Math.max(8, width - 2);

	if (!useKittyPlaceholders) {
		const chips = thumbs.map((t) => {
			const dims = t.widthPx && t.heightPx ? ` ${t.widthPx}×${t.heightPx}` : "";
			const name = t.filename ? ` ${basename(t.filename)}` : "";
			return `${theme.fg("accent", `[Image #${t.labelId}]`)}${theme.fg("muted", `${name}${dims}`)}`;
		});
		return [truncateToWidth(`${margin}${chips.join(gap)}`, width, "…")];
	}

	// Group thumbnails into horizontal rows that fit within usableW
	const groups: UploadedThumb[][] = [];
	let currentGroup: UploadedThumb[] = [];
	let currentW = 0;

	for (const thumb of thumbs) {
		const cardW = Math.min(usableW, Math.max(thumb.cols, 6));
		const needed = currentGroup.length > 0 ? gapW + cardW : cardW;
		if (currentGroup.length > 0 && currentW + needed > usableW) {
			groups.push(currentGroup);
			currentGroup = [thumb];
			currentW = cardW;
		} else {
			currentGroup.push(thumb);
			currentW += needed;
		}
	}
	if (currentGroup.length > 0) groups.push(currentGroup);

	const out: string[] = [];
	groups.forEach((group, groupIdx) => {
		if (groupIdx > 0) out.push("");

		const cardWidths = group.map((t) => Math.min(usableW, Math.max(t.cols, 6)));
		const maxRows = group.reduce((m, t) => Math.max(m, t.rows), 0);

		// Compact header row: #1  #2  #3 aligned over each thumbnail
		const headerParts = group.map((t, idx) => {
			const cardW = cardWidths[idx]!;
			const tag = `#${t.labelId}`;
			const shortName = t.filename && !basename(t.filename).startsWith("pi-clipboard-")
				? ` ${basename(t.filename)}`
				: "";
			const rawLabel = `${tag}${shortName}`;
			const clipped = truncateToWidth(rawLabel, cardW, "…").replace(/\x1b\[[0-9;]*m/g, "");
			const styled =
				clipped.startsWith(tag)
					? theme.fg("accent", tag) + theme.fg("dim", clipped.slice(tag.length))
					: theme.fg("accent", clipped);
			const pad = Math.max(0, cardW - visibleWidth(styled));
			return styled + " ".repeat(pad);
		});
		out.push(truncateToWidth(`${margin}${headerParts.join(gap)}`, width, "…"));

		// Thumbnail pixel rows rendered side-by-side horizontally via Kitty U+10EEEE placeholders
		for (let r = 0; r < maxRows; r++) {
			const rowParts = group.map((t, idx) => {
				const cardW = cardWidths[idx]!;
				const colsToDraw = Math.min(t.cols, cardW);
				if (r >= t.rows) return " ".repeat(cardW);
				const cells = buildPlaceholderRow(t.imageId, r, colsToDraw);
				const pad = Math.max(0, cardW - colsToDraw);
				return cells + " ".repeat(pad);
			});
			out.push(`${margin}${rowParts.join(gap)}`);
		}
	});

	return out;
}

function createThumbStripComponent(thumbs: UploadedThumb[], theme: Theme): Component {
	const useKitty = supportsKittyUnicodePlaceholders();
	return {
		render(width: number): string[] {
			return renderHorizontalThumbStrip(thumbs, theme, width, useKitty);
		},
		invalidate() {},
	};
}

function normalizeImageFileUris(text: string): string {
	if (!text.includes("file://")) return text;
	return text.replace(FILE_URI_IMAGE_RE, (uri) => {
		try {
			const localPath = fileURLToPath(uri);
			return existsSync(localPath) ? localPath : uri;
		} catch {
			return uri;
		}
	});
}

function resolveLocalPath(raw: string, cwd: string): string {
	const cleaned = raw.startsWith("@") ? raw.slice(1) : raw;
	if (cleaned.startsWith("~/")) {
		return resolve(homedir(), cleaned.slice(2));
	}
	return isAbsolute(cleaned) ? cleaned : resolve(cwd, cleaned);
}

function readLocalImageItem(fullPath: string): PreviewImageItem | null {
	const ext = extname(fullPath).toLowerCase();
	const mimeType = IMAGE_EXT_TO_MIME[ext];
	if (!mimeType || !existsSync(fullPath)) return null;
	try {
		const st = statSync(fullPath);
		if (!st.isFile() || st.size === 0 || st.size > MAX_IMAGE_BYTES) return null;
		const data = readFileSync(fullPath).toString("base64");
		return { data, mimeType, filename: fullPath };
	} catch {
		return null;
	}
}

function extractImageTokensFromPrompt(prompt: string): PreviewImageItem[] {
	if (!prompt.includes("[Image #")) return [];
	const items: PreviewImageItem[] = [];
	const seen = new Set<string>();
	IMAGE_TOKEN_RE.lastIndex = 0;

	let match: RegExpExecArray | null;
	while ((match = IMAGE_TOKEN_RE.exec(prompt)) !== null) {
		if (items.length >= MAX_PREVIEW_IMAGES) break;
		const id = Number(match[1]);
		const entry = lookupPastedImage(id);
		if (!entry || seen.has(entry.path)) continue;
		seen.add(entry.path);
		const item = readLocalImageItem(entry.path);
		if (item) items.push({ ...item, labelId: id });
	}
	return items;
}

function expandImageTokensToPaths(prompt: string): string {
	if (!prompt.includes("[Image #")) return prompt;
	return prompt.replace(IMAGE_TOKEN_RE, (full, idStr: string) => {
		const entry = lookupPastedImage(Number(idStr));
		return entry ? entry.path : full;
	});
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

		const item = readLocalImageItem(fullPath);
		if (item) items.push(item);
	}
	return items;
}

export default function tmuxKittyImagesExtension(pi: ExtensionAPI): void {
	installTmuxKittyPassthrough();

	let activeCtx: ExtensionContext | undefined;
	let draftSyncGeneration = 0;
	const uploadedIds: number[] = [];
	const uploadedCache = new Map<string, UploadedThumb>();

	function trackUploadedId(id: number): void {
		uploadedIds.push(id);
		while (uploadedIds.length > MAX_UPLOADED_IDS) {
			const evicted = uploadedIds.shift();
			if (evicted !== undefined) {
				for (const [key, thumb] of uploadedCache) {
					if (thumb.imageId === evicted) {
						uploadedCache.delete(key);
					}
				}
				if (supportsKittyUnicodePlaceholders()) {
					writeKittyCommand(`\x1b_Ga=d,d=I,i=${evicted},q=2\x1b\\`);
				}
			}
		}
	}

	function deleteAllUploadedVirtualImages(): void {
		if (supportsKittyUnicodePlaceholders()) {
			for (const id of uploadedIds) {
				writeKittyCommand(`\x1b_Ga=d,d=I,i=${id},q=2\x1b\\`);
			}
		}
		uploadedIds.length = 0;
		uploadedCache.clear();
	}

	async function prepareAndUploadThumb(
		item: PreviewImageItem,
		labelId: number,
		targetRows: number,
		minCols: number,
		maxCols: number,
		maxPixelW: number,
		maxPixelH: number,
	): Promise<UploadedThumb | null> {
		const cacheKey = `${targetRows}:${minCols}:${maxCols}:${item.filename ?? item.data.slice(0, 64)}`;
		const cached = uploadedCache.get(cacheKey);
		if (cached) {
			return { ...cached, labelId };
		}

		let data = item.data;
		let mimeType = item.mimeType;
		let dims = getImageDimensions(data, mimeType) ?? undefined;

		// Downscale thumbnail before uploading so Kitty/tmux transfer is tiny & instant (<10ms)
		try {
			const resized = await resizeImage(Buffer.from(data, "base64"), mimeType, {
				maxWidth: maxPixelW,
				maxHeight: maxPixelH,
				maxBytes: 120 * 1024,
			});
			if (resized) {
				data = resized.data;
				mimeType = resized.mimeType;
				dims = { widthPx: resized.width, heightPx: resized.height };
			}
		} catch {
			// fall back to original bytes
		}

		if (mimeType !== "image/png") {
			try {
				const converted = await convertToPng(data, mimeType);
				if (converted) {
					data = converted.data;
					mimeType = converted.mimeType;
					dims = getPngDimensions(data) ?? dims;
				}
			} catch {
				// keep existing bytes
			}
		} else if (!dims) {
			dims = getPngDimensions(data) ?? undefined;
		}

		const { cols, rows } = computeThumbGridSize(
			dims?.widthPx ?? 800,
			dims?.heightPx ?? 600,
			targetRows,
			minCols,
			maxCols,
		);

		const imageId = allocateKitty24BitId();
		if (supportsKittyUnicodePlaceholders() && mimeType === "image/png") {
			const uploadSeq = buildKittyVirtualUploadSequence(data, imageId, cols, rows);
			writeKittyCommand(uploadSeq);
			trackUploadedId(imageId);
		}

		const thumb: UploadedThumb = {
			labelId,
			filename: item.filename,
			imageId,
			cols,
			rows,
			widthPx: dims?.widthPx,
			heightPx: dims?.heightPx,
		};
		uploadedCache.set(cacheKey, thumb);
		return thumb;
	}

	async function syncDraftPreviewWidget(): Promise<void> {
		const ctx = activeCtx;
		if (!ctx || ctx.mode !== "tui") return;

		const gen = ++draftSyncGeneration;
		const entries = [...getImageRegistry().active.values()].slice(0, MAX_PREVIEW_IMAGES);
		if (entries.length === 0) {
			try {
				ctx.ui.setWidget(DRAFT_PREVIEW_WIDGET_KEY, undefined);
			} catch {
				// ignore stale context
			}
			return;
		}

		const thumbs: UploadedThumb[] = [];
		for (const entry of entries) {
			const raw = readLocalImageItem(entry.path);
			if (!raw) continue;
			const uploaded = await prepareAndUploadThumb(
				{ ...raw, filename: entry.path, labelId: entry.id },
				entry.id,
				DRAFT_THUMB_ROWS,
				DRAFT_THUMB_MIN_COLS,
				DRAFT_THUMB_MAX_COLS,
				320,
				240,
			);
			if (gen !== draftSyncGeneration || activeCtx !== ctx) return;
			if (uploaded) thumbs.push(uploaded);
		}

		if (gen !== draftSyncGeneration || activeCtx !== ctx) return;
		if (thumbs.length === 0) {
			try {
				ctx.ui.setWidget(DRAFT_PREVIEW_WIDGET_KEY, undefined);
			} catch {
				// ignore stale context
			}
			return;
		}

		try {
			ctx.ui.setWidget(
				DRAFT_PREVIEW_WIDGET_KEY,
				(_tui, theme) => createThumbStripComponent(thumbs, theme),
				{ placement: "aboveEditor" },
			);
		} catch {
			// ignore stale context
		}
	}

	const onRegistryChange = () => {
		void syncDraftPreviewWidget();
	};

	let restorePaneImages: (() => void) | undefined;
	pi.on("session_start", (_event, ctx) => {
		installTmuxKittyPassthrough();
		if (ctx.mode === "tui" && isRunningInTmux() && isKittyOuterTerminal() && process.env.PI_IMAGE_PROTOCOL?.toLowerCase() === "kitty") {
			restorePaneImages ??= installPaneImages();
		}
		activeCtx = ctx;
		getImageRegistry().listeners.add(onRegistryChange);
		void syncDraftPreviewWidget();
	});

	pi.on("session_switch", (_event, ctx) => {
		activeCtx = ctx;
		getImageRegistry().listeners.add(onRegistryChange);
		void syncDraftPreviewWidget();
	});

	pi.on("session_shutdown", () => {
		restorePaneImages?.();
		restorePaneImages = undefined;
		draftSyncGeneration++;
		getImageRegistry().listeners.delete(onRegistryChange);
		activeCtx = undefined;
		deleteAllUploadedVirtualImages();
	});

	pi.registerMessageRenderer<PreviewMessageDetails>(PREVIEW_CUSTOM_TYPE, (message, _options, theme) => {
		const thumbs = message.details?.thumbs;
		if (!Array.isArray(thumbs) || thumbs.length === 0) return undefined;
		return createThumbStripComponent(thumbs, theme);
	});

	// Keep pure UI preview entries out of LLM context so zero extra tokens are sent.
	pi.on("context", (event) => {
		const filtered = event.messages.filter(
			(msg) => !(msg.role === "custom" && msg.customType === PREVIEW_CUSTOM_TYPE),
		);
		if (filtered.length === event.messages.length) return;
		return { messages: filtered };
	});

	// Normalize pasted file:// image URIs, resolve [Image #N] placeholders from BoxedEditor,
	// and directly attach referenced local images when the active model supports image input.
	pi.on("input", async (event, ctx) => {
		if (event.source === "extension" || typeof event.text !== "string") return;

		const normalizedText = normalizeImageFileUris(event.text);
		const modelInput = (ctx.model as { input?: readonly string[] } | undefined)?.input;
		const supportsImages = Array.isArray(modelInput) && modelInput.includes("image");

		if (!supportsImages) {
			const fallbackText = expandImageTokensToPaths(normalizedText);
			if (fallbackText === event.text) return;
			return { action: "transform", text: fallbackText, images: event.images };
		}

		const tokenItems = extractImageTokensFromPrompt(normalizedText);
		const pathItems = extractImageFilesFromPrompt(normalizedText, ctx.cwd);
		const combined: PreviewImageItem[] = [];
		const seenPaths = new Set<string>();
		for (const item of [...tokenItems, ...pathItems]) {
			if (combined.length >= MAX_PREVIEW_IMAGES) break;
			if (item.filename && seenPaths.has(item.filename)) continue;
			if (item.filename) seenPaths.add(item.filename);
			combined.push(item);
		}

		const textChanged = normalizedText !== event.text;
		if (combined.length === 0) {
			if (!textChanged) return;
			return { action: "transform", text: normalizedText, images: event.images };
		}

		const existingImages: ImageContent[] = Array.isArray(event.images) ? [...event.images] : [];
		const existingData = new Set(existingImages.map((img) => img.data));
		let added = 0;

		for (const item of combined) {
			if (existingImages.length >= MAX_PREVIEW_IMAGES) break;
			if (existingData.has(item.data)) continue;
			existingData.add(item.data);
			existingImages.push({
				type: "image",
				data: item.data,
				mimeType: item.mimeType,
			});
			added++;
		}

		if (added === 0 && !textChanged) return;
		return {
			action: "transform",
			text: normalizedText,
			images: existingImages,
		};
	});

	// Display user-pasted or referenced local images inline in the transcript horizontally.
	pi.on("before_agent_start", async (event, ctx) => {
		if (ctx.mode !== "tui" || event.messageType !== "user") return;

		const rawItems: PreviewImageItem[] = [];
		const seenData = new Set<string>();
		const fromTokens =
			typeof event.prompt === "string" && event.prompt.length > 0
				? extractImageTokensFromPrompt(event.prompt)
				: [];
		const fromPrompt =
			typeof event.prompt === "string" && event.prompt.length > 0
				? extractImageFilesFromPrompt(event.prompt, ctx.cwd)
				: [];

		for (const item of [...fromTokens, ...fromPrompt]) {
			if (rawItems.length >= MAX_PREVIEW_IMAGES) break;
			if (seenData.has(item.data)) continue;
			seenData.add(item.data);
			rawItems.push(item);
		}
		if (Array.isArray(event.images)) {
			for (const img of event.images) {
				if (rawItems.length >= MAX_PREVIEW_IMAGES) break;
				if (img && typeof img.data === "string" && typeof img.mimeType === "string") {
					if (seenData.has(img.data)) continue;
					seenData.add(img.data);
					rawItems.push({ data: img.data, mimeType: img.mimeType });
				}
			}
		}
		if (rawItems.length === 0) return;

		const thumbs: UploadedThumb[] = [];
		for (let idx = 0; idx < rawItems.length; idx++) {
			const item = rawItems[idx]!;
			const uploaded = await prepareAndUploadThumb(
				item,
				item.labelId ?? idx + 1,
				CHAT_THUMB_ROWS,
				CHAT_THUMB_MIN_COLS,
				CHAT_THUMB_MAX_COLS,
				640,
				480,
			);
			if (uploaded) thumbs.push(uploaded);
		}
		if (thumbs.length === 0) return;

		pi.sendMessage(
			{
				customType: PREVIEW_CUSTOM_TYPE,
				content: "",
				display: true,
				details: { thumbs },
			},
			{ triggerTurn: false },
		);
	});
}

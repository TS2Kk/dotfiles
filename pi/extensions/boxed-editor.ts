import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, extname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
	CustomEditor,
	type ExtensionAPI,
	type ExtensionContext,
	type KeybindingsManager,
	type Theme,
} from "@earendil-works/pi-coding-agent";
import type { EditorTheme, TUI, TuiMouseEvent, TuiMouseEventResult } from "@earendil-works/pi-tui";
import { CURSOR_MARKER, isKeyRelease, renderFakeCursor, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";

const ANSI_SGR_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;
const OSC_RE = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;
const APC_RE = /\x1b_[^\x07\x1b]*(?:\x07|\x1b\\)/g;
const HISTORY_PATH = join(homedir(), ".pi", "agent", "state", "prompt-history.json");
const MAX_HISTORY = 100;
const PREFIX_WIDTH = 4; // "│ ❯ " or "│   "
const FRAME_WIDTH = PREFIX_WIDTH + 2; // trailing " │"
const MAX_IMAGE_BYTES = 15 * 1024 * 1024;
const MAX_PASTED_IMAGES = 8;
const MAX_SUBMITTED_HISTORY = 32;

const IMAGE_REGISTRY_SYM = Symbol.for("pi.pasted-image-registry.v1");
const IMAGE_TOKEN_RE = /\[Image #(\d+)\]/g;
const TRAILING_IMAGE_TOKEN_RE = /\[Image #(\d+)\]$/;

const IMAGE_EXT_TO_MIME: Record<string, string> = {
	".png": "image/png",
	".jpg": "image/jpeg",
	".jpeg": "image/jpeg",
	".webp": "image/webp",
	".gif": "image/gif",
};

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

function notifyImageRegistryChange(): void {
	const reg = getImageRegistry();
	for (const listener of reg.listeners) {
		try {
			listener();
		} catch {
			// ignore listener errors
		}
	}
}

function stripAnsi(text: string): string {
	return text.replace(ANSI_SGR_RE, "").replace(OSC_RE, "").replace(APC_RE, "");
}

function loadPersistedHistory(): string[] {
	try {
		const raw = readFileSync(HISTORY_PATH, "utf8");
		const parsed = JSON.parse(raw) as unknown;
		if (!Array.isArray(parsed)) return [];
		return parsed
			.filter((x): x is string => typeof x === "string" && x.trim().length > 0)
			.slice(-MAX_HISTORY);
	} catch {
		return [];
	}
}

function savePersistedHistory(entries: string[]): void {
	try {
		mkdirSync(dirname(HISTORY_PATH), { recursive: true });
		writeFileSync(HISTORY_PATH, JSON.stringify(entries.slice(-MAX_HISTORY), null, 2) + "\n", {
			mode: 0o600,
		});
	} catch {
		// ignore persistence errors
	}
}

function extractSessionUserPrompts(ctx: ExtensionContext): string[] {
	const prompts: string[] = [];
	try {
		const entries = ctx.sessionManager.getEntries() as Array<Record<string, unknown>>;
		for (const entry of entries) {
			if (entry?.type !== "message") continue;
			const msg = entry.message as Record<string, unknown> | undefined;
			if (msg?.role !== "user") continue;
			const content = msg.content;
			if (typeof content === "string" && content.trim()) {
				prompts.push(content.trim());
			} else if (Array.isArray(content)) {
				const parts: string[] = [];
				for (const part of content) {
					if (
						part &&
						typeof part === "object" &&
						(part as Record<string, unknown>).type === "text" &&
						typeof (part as Record<string, unknown>).text === "string"
					) {
						parts.push((part as Record<string, unknown>).text as string);
					}
				}
				const joined = parts.join("\n").trim();
				if (joined) prompts.push(joined);
			}
		}
	} catch {
		// ignore
	}
	return prompts.slice(-MAX_HISTORY);
}

function resolveCandidateImagePath(rawToken: string, cwd: string): { path: string; mimeType: string } | null {
	let token = rawToken.trim();
	if (!token) return null;

	// Strip matching surrounding quotes (e.g. from drag-and-drop or shell quoting)
	if (
		(token.startsWith("'") && token.endsWith("'")) ||
		(token.startsWith('"') && token.endsWith('"'))
	) {
		token = token.slice(1, -1).trim();
	}
	if (!token) return null;

	if (token.startsWith("file://")) {
		try {
			token = fileURLToPath(token);
		} catch {
			return null;
		}
	} else {
		// Unescape shell-escaped spaces from terminal drag-and-drop
		token = token.replace(/\\ /g, " ");
	}

	if (token.startsWith("@")) token = token.slice(1);
	if (token.startsWith("~/")) {
		token = resolve(homedir(), token.slice(2));
	} else if (token.startsWith("/") || token.startsWith("./") || token.startsWith("../")) {
		token = isAbsolute(token) ? token : resolve(cwd, token);
	} else {
		return null;
	}

	const mimeType = IMAGE_EXT_TO_MIME[extname(token).toLowerCase()];
	if (!mimeType || !existsSync(token)) return null;

	try {
		const st = statSync(token);
		if (!st.isFile() || st.size === 0 || st.size > MAX_IMAGE_BYTES) return null;
	} catch {
		return null;
	}

	return { path: token, mimeType };
}

function splitPathTokens(text: string): string[] {
	const tokens: string[] = [];
	const re = /'[^']*'|"[^"]*"|(?:\\ |[^\s])+/g;
	let match: RegExpExecArray | null;
	while ((match = re.exec(text)) !== null) {
		if (match[0]) tokens.push(match[0]);
	}
	return tokens;
}

function extractStandaloneLocalImagePaths(
	text: string,
	cwd: string,
): Array<{ path: string; mimeType: string }> | null {
	const trimmed = text.trim();
	if (!trimmed) return null;

	// Fast path: single path (handles unquoted paths containing spaces)
	const single = resolveCandidateImagePath(trimmed, cwd);
	if (single) return [single];

	// Multi-file paste: every whitespace/newline-separated token must be a local image file
	const tokens = splitPathTokens(trimmed);
	if (tokens.length === 0 || tokens.length > MAX_PASTED_IMAGES) return null;

	const resolved: Array<{ path: string; mimeType: string }> = [];
	for (const token of tokens) {
		const item = resolveCandidateImagePath(token, cwd);
		if (!item) return null;
		resolved.push(item);
	}
	return resolved;
}

function highlightImageTokens(line: string, style: (s: string) => string): string {
	if (!line.includes("[Image #")) return line;
	return line.replace(IMAGE_TOKEN_RE, (match) => style(match));
}

function extractBorderIndicator(line: string): string {
	const plain = stripAnsi(line).replace(/^─+/, "").replace(/─+$/, "").trim();
	return plain;
}

function buildRoundedBorder(
	leftCorner: string,
	rightCorner: string,
	width: number,
	indicator: string,
	colorBorder: (s: string) => string,
	colorLabel: (s: string) => string,
): string {
	const inner = Math.max(0, width - 2);
	if (!indicator || inner < 6) {
		return colorBorder(`${leftCorner}${"─".repeat(inner)}${rightCorner}`);
	}
	const label = truncateToWidth(` ${indicator} `, Math.max(1, inner - 2), "…");
	const labelW = visibleWidth(label);
	const rem = Math.max(0, inner - 1 - labelW);
	return (
		colorBorder(`${leftCorner}─`) +
		colorLabel(label) +
		colorBorder(`${"─".repeat(rem)}${rightCorner}`)
	);
}

function padContentPreservingCursor(line: string, targetWidth: number): string {
	const w = visibleWidth(line);
	if (w < targetWidth) return line + " ".repeat(targetWidth - w);
	return line;
}

class BoxedEditor extends CustomEditor {
	private readonly ctx: ExtensionContext;
	private readonly cwd: string;
	private readonly fallbackTheme: EditorTheme;
	private readonly fallbackUiTheme?: Theme;
	private assignedBorderColor?: (text: string) => string;
	private persistedHistory: string[];
	private wrappedOnSubmit?: (text: string) => void;
	private prediction = "";
	private bottomBorderRow = 0;
	private readonly redraw: () => void;

	constructor(
		tui: TUI,
		theme: EditorTheme,
		keybindings: KeybindingsManager,
		ctx: ExtensionContext,
	) {
		super(tui, theme, keybindings, { paddingX: 0 });
		this.ctx = ctx;
		this.redraw = () => tui.requestRender();
		let cwd = process.cwd();
		try {
			cwd = ctx.cwd;
		} catch {
			// Stale ctx after reload/session replacement: keep a usable cwd fallback.
		}
		this.cwd = cwd;
		this.fallbackTheme = theme;
		try {
			this.fallbackUiTheme = ctx.ui.theme;
		} catch {
			this.fallbackUiTheme = undefined;
		}

		// Pi reassigns borderColor on thinking changes. Keep its callback only as a fallback.
		Object.defineProperty(this, "borderColor", {
			configurable: true,
			enumerable: true,
			get: () => (text: string) => this.paintBorder(text),
			set: (handler: unknown) => {
				this.assignedBorderColor = typeof handler === "function" ? (handler as (text: string) => string) : undefined;
			},
		});

		// Wrap onSubmit so submitted [Image #N] tokens move cleanly into submitted registry
		Object.defineProperty(this, "onSubmit", {
			configurable: true,
			get: () => {
				const inner = this.wrappedOnSubmit;
				if (!inner) return undefined;
				return (text: string) => {
					this.prediction = "";
					this.commitActiveImagesForSubmit(text);
					inner(text);
				};
			},
			set: (handler: ((text: string) => void) | undefined) => {
				this.wrappedOnSubmit = handler;
			},
		});

		// Seed Up/Down history from persistent global history + current session user prompts (oldest -> newest)
		const merged: string[] = [];
		const pushDedup = (text: string) => {
			const trimmed = text.trim();
			if (!trimmed) return;
			if (merged[merged.length - 1] !== trimmed) merged.push(trimmed);
		};
		for (const item of loadPersistedHistory()) pushDedup(item);
		for (const item of extractSessionUserPrompts(ctx)) pushDedup(item);
		this.persistedHistory = merged.slice(-MAX_HISTORY);

		for (const item of this.persistedHistory) {
			super.addToHistory(item);
		}
	}

	private currentTheme(): Theme {
		const full = this.currentFullTheme();
		if (full) return full;
		// Last-resort fallback when the UI theme was unavailable during construction.
		return this.fallbackTheme as unknown as Theme;
	}

	private currentFullTheme(): Theme | undefined {
		try {
			const thm = this.ctx.ui.theme;
			if (typeof thm?.fg === "function") return thm;
		} catch {
			// Stale ctx after reload/session replacement.
		}
		return this.fallbackUiTheme;
	}

	private paintBorder(text: string): string {
		const thm = this.currentFullTheme();
		if (thm) {
			try {
				if (this.getText().trimStart().startsWith("!")) return thm.getBashModeBorderColor()(text);
				return thm.fg("dim", text);
			} catch {
				// Fall back to the assigned callback below.
			}
		}
		if (this.assignedBorderColor) return this.assignedBorderColor(text);
		return this.fallbackTheme.borderColor(text);
	}

	private commitActiveImagesForSubmit(text: string): void {
		const reg = getImageRegistry();
		const referenced = new Set<number>();
		IMAGE_TOKEN_RE.lastIndex = 0;
		let match: RegExpExecArray | null;
		while ((match = IMAGE_TOKEN_RE.exec(text)) !== null) {
			referenced.add(Number(match[1]));
		}
		for (const id of referenced) {
			const entry = reg.active.get(id);
			if (entry) {
				reg.submitted.delete(id);
				reg.submitted.set(id, entry);
			}
		}
		while (reg.submitted.size > MAX_SUBMITTED_HISTORY) {
			const oldestKey = reg.submitted.keys().next().value;
			if (oldestKey === undefined) break;
			reg.submitted.delete(oldestKey);
		}
		const hadActive = reg.active.size > 0;
		reg.active.clear();
		reg.nextId = 1;
		if (hadActive) notifyImageRegistryChange();
	}

	private syncActiveImagesWithText(text: string): void {
		const reg = getImageRegistry();
		if (reg.active.size === 0) return;
		const present = new Set<number>();
		IMAGE_TOKEN_RE.lastIndex = 0;
		let match: RegExpExecArray | null;
		while ((match = IMAGE_TOKEN_RE.exec(text)) !== null) {
			present.add(Number(match[1]));
		}
		let changed = false;
		for (const id of [...reg.active.keys()]) {
			if (!present.has(id)) {
				reg.active.delete(id);
				changed = true;
			}
		}
		if (reg.active.size === 0) {
			reg.nextId = 1;
		}
		if (changed) notifyImageRegistryChange();
	}

	private insertImagePlaceholders(items: Array<{ path: string; mimeType: string }>): void {
		const reg = getImageRegistry();
		const markers: string[] = [];
		for (const item of items) {
			const id = reg.nextId++;
			reg.active.set(id, {
				id,
				path: item.path,
				mimeType: item.mimeType,
				filename: basename(item.path),
			});
			markers.push(`[Image #${id}]`);
		}

		const cursor = this.getCursor();
		const line = this.getLines()[cursor.line] ?? "";
		const charBefore = cursor.col > 0 ? line[cursor.col - 1] : "";
		const charAfter = line[cursor.col] ?? "";
		const leadingSpace = charBefore && !/\s/.test(charBefore) ? " " : "";
		const trailingSpace = !charAfter || !/\s/.test(charAfter) ? " " : "";
		super.insertTextAtCursor(`${leadingSpace}${markers.join(" ")}${trailingSpace}`);
		notifyImageRegistryChange();
	}

	override setText(text: string): void {
		super.setText(text);
		this.syncActiveImagesWithText(text);
	}

	override insertTextAtCursor(text: string): void {
		const images = extractStandaloneLocalImagePaths(text, this.cwd);
		if (images && images.length > 0) {
			this.insertImagePlaceholders(images);
			return;
		}
		super.insertTextAtCursor(text);
	}

	setPrediction(value: unknown): void {
		const offer = value as { sessionId?: string; text?: string } | undefined;
		const text = offer?.text;
		this.prediction = text && [...text].length <= 120 && !/^[!/@]|[\p{Cc}\p{Cf}\u2028\u2029]/u.test(text) &&
			offer.sessionId === this.ctx.sessionManager.getSessionId() ? text : "";
		this.redraw();
	}

	private predictionSuffix(): string {
		if (!this.prediction || !this.focused || this.isShowingAutocomplete()) return "";
		const typed = this.getText();
		if (typed.includes("\n") || this.getCursor().col !== typed.length || !this.prediction.startsWith(typed)) return "";
		return this.prediction.slice(typed.length);
	}

	// Paint only the suffix. Keep Pi's real cursor marker so IME and hardware
	// cursor placement stay anchored at the end of the user's own text.
	private preview(lines: string[], width: number): void {
		const suffix = this.predictionSuffix();
		if (!suffix) return;
		const row = lines.findIndex(line => line.includes(CURSOR_MARKER));
		if (row < 1) return;
		const before = lines[row].split(CURSOR_MARKER)[0];
		const theme = this.currentTheme();
		const rows: string[] = [];
		let line = before + CURSOR_MARKER;
		let used = visibleWidth(before);
		let first = true;
		for (const { segment } of new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(suffix)) {
			const cells = visibleWidth(segment);
			if (used + cells > width) {
				if (first) line += renderFakeCursor(" ");
				rows.push(line);
				line = "";
				used = 0;
			}
			line += theme.fg("dim", first && !rows.length ? renderFakeCursor(segment) : segment);
			first = false;
			used += cells;
		}
		rows.push(line);
		lines.splice(row, 1, ...rows);
	}

	override handleInput(data: string): void {
		if (!isKeyRelease(data) && (this.keybindings.matches(data, "tui.input.tab") ||
			this.keybindings.matches(data, "tui.editor.cursorRight"))) {
			const suffix = this.predictionSuffix();
			if (suffix) {
				this.prediction = "";
				super.insertTextAtCursor(suffix);
				this.redraw();
				return;
			}
		}
		// Intercept bracketed paste containing standalone local image path(s) or file:// image URI(s)
		if (data.startsWith("\x1b[200~") && data.endsWith("\x1b[201~")) {
			const pasted = data.slice(6, -6);
			const images = extractStandaloneLocalImagePaths(pasted, this.cwd);
			if (images && images.length > 0) {
				this.insertImagePlaceholders(images);
				return;
			}
		}

		// Delete an entire [Image #N] token with a single Backspace press
		if (this.keybindings.matches(data, "tui.editor.deleteCharBackward")) {
			const cursor = this.getCursor();
			const line = this.getLines()[cursor.line] ?? "";
			const before = line.slice(0, cursor.col);
			const match = TRAILING_IMAGE_TOKEN_RE.exec(before);
			if (match) {
				const tokenId = Number(match[1]);
				for (let i = 0; i < match[0].length; i++) {
					super.handleInput(data);
				}
				getImageRegistry().active.delete(tokenId);
				this.syncActiveImagesWithText(this.getText());
				notifyImageRegistryChange();
				return;
			}
		}

		super.handleInput(data);
		this.syncActiveImagesWithText(this.getText());
	}

	override addToHistory(text: string): void {
		super.addToHistory(text);
		const trimmed = text.trim();
		if (!trimmed) return;
		if (this.persistedHistory[this.persistedHistory.length - 1] !== trimmed) {
			this.persistedHistory.push(trimmed);
			if (this.persistedHistory.length > MAX_HISTORY) {
				this.persistedHistory = this.persistedHistory.slice(-MAX_HISTORY);
			}
			savePersistedHistory(this.persistedHistory);
		}
	}

	override handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
		// Only text rows have a prefix. Autocomplete below the box stays left-aligned.
		if (event.y > 0 && event.y < this.bottomBorderRow) {
			return super.handleMouse({
				...event,
				x: Math.max(0, event.x - PREFIX_WIDTH),
				width: event.width - FRAME_WIDTH,
			});
		}
		return super.handleMouse(event);
	}

	override render(width: number): string[] {
		this.bottomBorderRow = 0;
		if (width < 12) return super.render(width);

		const contentWidth = width - FRAME_WIDTH;
		const lines = super.render(contentWidth);
		if (lines.length < 2) return lines;
		this.preview(lines, contentWidth);

		let bottomBorderIndex = lines.length - 1;
		for (let i = lines.length - 1; i >= 1; i--) {
			const plain = stripAnsi(lines[i] ?? "");
			if (plain.length >= 3 && /^─{3,}/.test(plain)) {
				bottomBorderIndex = i;
				break;
			}
		}

		const thm = this.currentTheme();
		const b = (s: string) => this.borderColor(s);
		const isBash = this.getText().trimStart().startsWith("!");
		const promptGlyph = isBash ? thm.fg("bashMode", "$") : thm.fg("accent", "❯");
		const firstPrefix = `${b("│")} ${promptGlyph} `;
		const contPrefix = `${b("│")}   `;
		const rightSuffix = ` ${b("│")}`;

		const embeddedTop =
			typeof (this as unknown as { renderEmbeddedTopBorder?: (w: number) => string | undefined })
				.renderEmbeddedTopBorder === "function"
				? (this as unknown as { renderEmbeddedTopBorder: (w: number) => string | undefined })
						.renderEmbeddedTopBorder(Math.max(1, width - 4))
				: undefined;
		const topIndicator = extractBorderIndicator(embeddedTop ?? lines[0] ?? "");
		const bottomIndicator = extractBorderIndicator(lines[bottomBorderIndex] ?? "");

		const out: string[] = [];
		out.push(
			buildRoundedBorder("╭", "╮", width, topIndicator, b, (s) => thm.fg("muted", s)),
		);

		for (let i = 1; i < bottomBorderIndex; i++) {
			const prefix = i === 1 ? firstPrefix : contPrefix;
			const styledLine = highlightImageTokens(lines[i] ?? "", (tok) => thm.fg("accent", tok));
			const body = padContentPreservingCursor(styledLine, contentWidth);
			out.push(`${prefix}${body}${rightSuffix}`);
		}

		if (bottomBorderIndex === 1) {
			out.push(`${firstPrefix}${" ".repeat(contentWidth)}${rightSuffix}`);
		}

		this.bottomBorderRow = out.length;
		out.push(
			buildRoundedBorder("╰", "╯", width, bottomIndicator, b, (s) => thm.fg("muted", s)),
		);

		// Preserve autocomplete popup or extra lines rendered below the editor border
		for (let i = bottomBorderIndex + 1; i < lines.length; i++) {
			out.push(truncateToWidth(lines[i] ?? "", width, "…"));
		}

		return out;
	}
}

export default function boxedEditorExtension(pi: ExtensionAPI): void {
	let editor: BoxedEditor | undefined;
	pi.events.on("conversation:prediction", data => editor?.setPrediction(data));
	pi.on("session_start", () => editor?.setPrediction(undefined));
	pi.on("session_switch", () => editor?.setPrediction(undefined));
	// Pi awaits every session_start handler (including Powerline) before discovery.
	// A timer can fire during another extension's asynchronous startup.
	pi.on("resources_discover", (_event, ctx) => {
		if (ctx.mode !== "tui") return;
		ctx.ui.setEditorComponent(
			(tui, theme, keybindings) => {
				editor = new BoxedEditor(tui, theme, keybindings, ctx);
				return editor;
			},
		);
	});

	pi.on("session_shutdown", async () => {
		editor = undefined;
		const reg = getImageRegistry();
		const hadActive = reg.active.size > 0;
		reg.active.clear();
		reg.nextId = 1;
		if (hadActive) notifyImageRegistryChange();
	});
}

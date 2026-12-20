import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import {
	CustomEditor,
	type ExtensionAPI,
	type ExtensionContext,
	type KeybindingsManager,
} from "@earendil-works/pi-coding-agent";
import type { EditorTheme, TUI } from "@earendil-works/pi-tui";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";

const ANSI_SGR_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;
const OSC_RE = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;
const APC_RE = /\x1b_[^\x07\x1b]*(?:\x07|\x1b\\)/g;
const HISTORY_PATH = join(homedir(), ".pi", "agent", "state", "prompt-history.json");
const MAX_HISTORY = 100;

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
	private persistedHistory: string[];

	constructor(tui: TUI, theme: EditorTheme, keybindings: KeybindingsManager, ctx: ExtensionContext) {
		super(tui, theme, keybindings, { paddingX: 0 });
		this.ctx = ctx;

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

	override render(width: number): string[] {
		if (width < 12) return super.render(width);

		// Layout: "│ > " (4 cols) + content + " │" (2 cols) = contentWidth + 6
		const contentWidth = Math.max(1, width - 6);
		const lines = super.render(contentWidth);
		if (lines.length < 2) return lines;

		let bottomBorderIndex = lines.length - 1;
		for (let i = lines.length - 1; i >= 1; i--) {
			const plain = stripAnsi(lines[i] ?? "");
			if (plain.length >= 3 && /^─{3,}/.test(plain)) {
				bottomBorderIndex = i;
				break;
			}
		}

		const thm = this.ctx.ui.theme;
		const b = (s: string) => this.borderColor(s);
		const isBash = this.getText().trimStart().startsWith("!");
		const promptGlyph = isBash ? thm.fg("bashMode", "$") : thm.fg("accent", ">");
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
			const body = padContentPreservingCursor(lines[i] ?? "", contentWidth);
			out.push(`${prefix}${body}${rightSuffix}`);
		}

		if (bottomBorderIndex === 1) {
			out.push(`${firstPrefix}${" ".repeat(contentWidth)}${rightSuffix}`);
		}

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
	let installTimer: ReturnType<typeof setTimeout> | undefined;

	function installNow(ctx: ExtensionContext): void {
		if (ctx.mode !== "tui") return;
		ctx.ui.setEditorComponent(
			(tui, theme, keybindings) => new BoxedEditor(tui, theme, keybindings, ctx),
		);
	}

	function scheduleInstall(ctx: ExtensionContext): void {
		if (ctx.mode !== "tui") return;
		if (installTimer) clearTimeout(installTimer);
		// Defer one tick so our rounded-box editor installs after package session_start hooks (e.g. pi-powerline-footer)
		installTimer = setTimeout(() => {
			installTimer = undefined;
			installNow(ctx);
		}, 0);
	}

	pi.on("session_start", async (_event, ctx) => {
		scheduleInstall(ctx);
	});

	pi.on("session_switch", async (_event, ctx) => {
		scheduleInstall(ctx);
	});

	pi.on("session_shutdown", async () => {
		if (installTimer) {
			clearTimeout(installTimer);
			installTimer = undefined;
		}
	});
}

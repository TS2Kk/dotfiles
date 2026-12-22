import type { ExtensionCommandContext, Theme } from "@earendil-works/pi-coding-agent";

export type PanelThinkingLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

export const ALL_THINKING_LEVELS: readonly PanelThinkingLevel[] = [
	"off",
	"minimal",
	"low",
	"medium",
	"high",
	"xhigh",
	"max",
];

const VALID_THINKING_LEVELS = new Set<PanelThinkingLevel>(ALL_THINKING_LEVELS);

export const THINKING_SHORT_DESC: Record<PanelThinkingLevel, string> = {
	off: "关闭思考，最快响应",
	minimal: "极简思考，极低延迟",
	low: "轻度推理，推荐默认（速度与质量平衡）",
	medium: "中等推理，适合复杂场景",
	high: "深度推理，耗时较长",
	xhigh: "超深推理，耗时较长",
	max: "最大推理，耗时最长",
};

export interface ThinkingCapableModelLike {
	reasoning?: boolean;
	thinkingLevelMap?: Partial<Record<PanelThinkingLevel, string | null | undefined>>;
}

export function isValidThinkingLevel(value: string): value is PanelThinkingLevel {
	return VALID_THINKING_LEVELS.has(value as PanelThinkingLevel);
}

/**
 * Mirror `@earendil-works/pi-ai`'s `getSupportedThinkingLevels` without requiring
 * runtime package resolution in standalone Node test runners.
 */
export function getModelSupportedThinkingLevels(
	model: ThinkingCapableModelLike | undefined,
): PanelThinkingLevel[] {
	if (!model) return ["off", "minimal", "low", "medium", "high"];
	if (!model.reasoning) return ["off"];
	const levels = ALL_THINKING_LEVELS.filter((level) => {
		const mapped = model.thinkingLevelMap?.[level];
		if (mapped === null) return false;
		if (level === "xhigh" || level === "max") return mapped !== undefined;
		return true;
	});
	return levels.length > 0 ? levels : ["off"];
}

/**
 * Clamp a requested thinking level to the closest level supported by `model`,
 * matching `@earendil-works/pi-ai`'s `clampThinkingLevel` semantics.
 */
export function resolveEffectiveThinkingLevel(
	model: ThinkingCapableModelLike | undefined,
	requested: PanelThinkingLevel,
): PanelThinkingLevel {
	const available = getModelSupportedThinkingLevels(model);
	if (available.includes(requested)) return requested;
	const reqIdx = ALL_THINKING_LEVELS.indexOf(requested);
	if (reqIdx === -1) return available[0] ?? "off";
	for (let i = reqIdx; i < ALL_THINKING_LEVELS.length; i += 1) {
		const candidate = ALL_THINKING_LEVELS[i];
		if (available.includes(candidate)) return candidate;
	}
	for (let i = reqIdx - 1; i >= 0; i -= 1) {
		const candidate = ALL_THINKING_LEVELS[i];
		if (available.includes(candidate)) return candidate;
	}
	return available[0] ?? "off";
}

const ANSI_TOKEN_RE = /\x1b(?:\[[0-9;?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\))/g;

export function stripAnsi(text: string): string {
	return text.replace(ANSI_TOKEN_RE, "");
}

function isZeroWidthCodePoint(cp: number): boolean {
	if (cp === 0 || cp < 0x20 || (cp >= 0x7f && cp < 0xa0)) return true;
	if (cp === 0x200d || cp === 0xfe0e || cp === 0xfe0f) return true;
	return (
		(cp >= 0x0300 && cp <= 0x036f) ||
		(cp >= 0x1ab0 && cp <= 0x1aff) ||
		(cp >= 0x1dc0 && cp <= 0x1dff) ||
		(cp >= 0x20d0 && cp <= 0x20ff) ||
		(cp >= 0xfe20 && cp <= 0xfe2f) ||
		(cp >= 0x200b && cp <= 0x200f)
	);
}

function isWideCodePoint(cp: number): boolean {
	return (
		cp >= 0x1100 &&
		(cp <= 0x115f ||
			cp === 0x2329 ||
			cp === 0x232a ||
			(cp >= 0x2e80 && cp <= 0x3247 && cp !== 0x303f) ||
			(cp >= 0x3250 && cp <= 0x4dbf) ||
			(cp >= 0x4e00 && cp <= 0xa4c6) ||
			(cp >= 0xa960 && cp <= 0xa97c) ||
			(cp >= 0xac00 && cp <= 0xd7a3) ||
			(cp >= 0xf900 && cp <= 0xfaff) ||
			(cp >= 0xfe10 && cp <= 0xfe19) ||
			(cp >= 0xfe30 && cp <= 0xfe6b) ||
			(cp >= 0xff01 && cp <= 0xff60) ||
			(cp >= 0xffe0 && cp <= 0xffe6) ||
			(cp >= 0x1f300 && cp <= 0x1f9ff) ||
			(cp >= 0x1fa00 && cp <= 0x1faff) ||
			(cp >= 0x20000 && cp <= 0x3fffd))
	);
}

export function charDisplayWidth(cp: number): number {
	if (isZeroWidthCodePoint(cp)) return 0;
	return isWideCodePoint(cp) ? 2 : 1;
}

export function visibleWidth(text: string): number {
	const plain = stripAnsi(text);
	let width = 0;
	for (const ch of plain) {
		const cp = ch.codePointAt(0);
		if (cp !== undefined) width += charDisplayWidth(cp);
	}
	return width;
}

export function truncateToWidth(text: string, maxWidth: number, ellipsis = "…"): string {
	if (maxWidth <= 0) return "";
	if (visibleWidth(text) <= maxWidth) return text;

	const ellipsisW = visibleWidth(ellipsis);
	const budget = Math.max(0, maxWidth - ellipsisW);
	let out = "";
	let curW = 0;
	let hasAnsi = false;
	let i = 0;

	while (i < text.length) {
		if (text[i] === "\x1b") {
			ANSI_TOKEN_RE.lastIndex = i;
			const match = ANSI_TOKEN_RE.exec(text);
			if (match && match.index === i) {
				out += match[0];
				hasAnsi = true;
				i += match[0].length;
				continue;
			}
		}

		const cp = text.codePointAt(i);
		if (cp === undefined) break;
		const ch = String.fromCodePoint(cp);
		const w = charDisplayWidth(cp);
		if (curW + w > budget) break;
		out += ch;
		curW += w;
		i += ch.length;
	}

	return hasAnsi ? `${out}${ellipsis}\x1b[0m` : `${out}${ellipsis}`;
}

export function padToWidth(text: string, targetWidth: number): string {
	if (targetWidth <= 0) return "";
	const clipped = truncateToWidth(text, targetWidth, "…");
	const pad = Math.max(0, targetWidth - visibleWidth(clipped));
	return `${clipped}${" ".repeat(pad)}`;
}

export function wrapPlainText(text: string, maxWidth: number): string[] {
	if (maxWidth <= 0) return [""];
	const normalized = text.replace(/\r\n?/g, "\n");
	const result: string[] = [];

	for (const rawLine of normalized.split("\n")) {
		if (!rawLine) {
			result.push("");
			continue;
		}
		let current = "";
		let currentW = 0;
		for (const ch of rawLine) {
			const cp = ch.codePointAt(0);
			const w = cp !== undefined ? charDisplayWidth(cp) : 1;
			if (currentW + w > maxWidth && current.length > 0) {
				result.push(current);
				current = ch;
				currentW = w;
			} else {
				current += ch;
				currentW += w;
			}
		}
		if (current.length > 0) result.push(current);
	}

	return result.length > 0 ? result : [""];
}

export function clampIndex(value: number, min: number, max: number): number {
	if (max < min) return min;
	return Math.max(min, Math.min(max, value));
}

export function isKeyReleaseSeq(data: string): boolean {
	// Kitty CSI u release event: \x1b[<key>;<mod>:3u
	return /^\x1b\[\d+;\d+:3[u~A-Z]$/.test(data);
}

export type DecodedKey =
	| {
			kind:
				| "up"
				| "down"
				| "left"
				| "right"
				| "enter"
				| "escape"
				| "backspace"
				| "space"
				| "ctrl+j"
				| "ctrl+k"
				| "ctrl+c";
	  }
	| { kind: "char"; char: string }
	| { kind: "other" };

export function decodeInputKey(data: string): DecodedKey {
	if (data === "\x1b[A" || data === "\x1bOA") return { kind: "up" };
	if (data === "\x1b[B" || data === "\x1bOB") return { kind: "down" };
	if (data === "\x1b[D" || data === "\x1bOD") return { kind: "left" };
	if (data === "\x1b[C" || data === "\x1bOC") return { kind: "right" };
	if (data === "\r" || data === "\x1b[13u" || data === "\x1b[13;1u") return { kind: "enter" };
	if (data === "\x1b" || data === "\x1b[27u" || data === "\x1b[27;1u") return { kind: "escape" };
	if (data === "\x7f" || data === "\x08" || data === "\x1b[127u" || data === "\x1b[127;1u") {
		return { kind: "backspace" };
	}
	if (data === " " || data === "\x1b[32u" || data === "\x1b[32;1u") return { kind: "space" };
	if (data === "\x0a" || data === "\x1b[106;5u") return { kind: "ctrl+j" };
	if (data === "\x0b" || data === "\x1b[107;5u") return { kind: "ctrl+k" };
	if (data === "\x03" || data === "\x1b[99;5u") return { kind: "ctrl+c" };

	// Kitty CSI u printable key: \x1b[<code>u or \x1b[<code>;1u or \x1b[<code>;2u (shift)
	const csiU = /^\x1b\[(\d+)(?:;(1|2))?u$/.exec(data);
	if (csiU) {
		const code = Number(csiU[1]);
		if (code >= 0x20 && code !== 0x7f && code <= 0x10ffff) {
			const ch = String.fromCodePoint(code);
			if (ch === " ") return { kind: "space" };
			return { kind: "char", char: csiU[2] === "2" ? ch.toUpperCase() : ch };
		}
		return { kind: "other" };
	}

	if (!data.startsWith("\x1b") && data.length > 0) {
		const cp = data.codePointAt(0);
		if (cp !== undefined && cp >= 0x20 && cp !== 0x7f) {
			return { kind: "char", char: data };
		}
	}

	return { kind: "other" };
}

export interface ModelOption {
	spec: string; // "chat" or "provider/id"
	label: string;
	hint: string;
	isScoped: boolean;
}

export function collectModelOptions(
	ctx: Pick<ExtensionCommandContext, "model" | "modelRegistry" | "scopedModels">,
): ModelOption[] {
	const available = ctx.modelRegistry.getAvailable();
	const scopedSet = new Set<string>();
	for (const item of ctx.scopedModels ?? []) {
		const m = (item as { model?: { provider?: string; id?: string } })?.model;
		if (m?.provider && m?.id) scopedSet.add(`${m.provider}/${m.id}`);
	}

	const sessionLabel = ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : "未选定";
	const options: ModelOption[] = [
		{
			spec: "chat",
			label: "跟随主会话",
			hint: sessionLabel,
			isScoped: true,
		},
	];

	const scopedList: ModelOption[] = [];
	const otherList: ModelOption[] = [];
	const seen = new Set<string>();

	for (const m of available) {
		const spec = `${m.provider}/${m.id}`;
		if (seen.has(spec)) continue;
		seen.add(spec);
		const levels = getModelSupportedThinkingLevels(m);
		const levelSummary = levels.length === 1 && levels[0] === "off" ? "无思考" : levels.join("/");
		const isScoped = scopedSet.has(spec);
		const opt: ModelOption = {
			spec,
			label: spec,
			hint: isScoped ? `★ ${levelSummary}` : levelSummary,
			isScoped,
		};
		if (isScoped) scopedList.push(opt);
		else otherList.push(opt);
	}

	scopedList.sort((a, b) => a.spec.localeCompare(b.spec));
	otherList.sort((a, b) => a.spec.localeCompare(b.spec));
	return [...options, ...scopedList, ...otherList];
}

export interface BottomPanelRow {
	line: string;
	onClick?: () => void;
}

export interface BottomPanelHit {
	y: number;
	action: () => void;
}

/**
 * Render an inline bottom-docked panel matching Pi's built-in `/model` and
 * `/settings` selectors (full-width horizontal top/bottom borders, no floating box).
 */
export function renderBottomPanel(
	width: number,
	theme: Pick<Theme, "fg" | "bold">,
	title: string,
	titleBadge: string,
	bodyRows: readonly BottomPanelRow[],
	footerLine: string,
): { lines: string[]; hits: BottomPanelHit[] } {
	const safeW = Math.max(16, width);
	const rule = theme.fg("border", "─".repeat(safeW));
	const lines: string[] = [];
	const hits: BottomPanelHit[] = [];

	lines.push(rule);
	const header = titleBadge
		? ` ${theme.bold(theme.fg("accent", title))} ${titleBadge}`
		: ` ${theme.bold(theme.fg("accent", title))}`;
	lines.push(truncateToWidth(header, safeW, "…"));
	lines.push("");

	for (const row of bodyRows) {
		const y = lines.length;
		lines.push(truncateToWidth(row.line, safeW, "…"));
		if (row.onClick) hits.push({ y, action: row.onClick });
	}

	lines.push("");
	lines.push(truncateToWidth(`  ${footerLine}`, safeW, "…"));
	lines.push(rule);

	return { lines, hits };
}

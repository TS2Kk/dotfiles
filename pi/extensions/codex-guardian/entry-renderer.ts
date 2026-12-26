import type { EntryRenderOptions, Theme, ThemeColor } from "@earendil-works/pi-coding-agent";
import type { Component, TuiMouseEvent, TuiMouseEventResult } from "@earendil-works/pi-tui";
import type {
	GuardianDecisionEntryData,
	GuardianDecisionSource,
	RiskLevel,
} from "./types.ts";

export const GUARDIAN_DECISION_ENTRY_TYPE = "codex-guardian-decision";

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

/**
 * ANSI-preserving width truncation. Never overflows `maxWidth` columns and resets
 * terminal styling if truncated mid-sequence.
 */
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

export function formatDuration(ms: number): string {
	const safe = Math.max(0, Math.round(ms));
	if (safe < 1000) return `${safe}ms`;
	if (safe < 60_000) return `${(safe / 1000).toFixed(1)}s`;
	const sec = Math.floor(safe / 1000);
	const min = Math.floor(sec / 60);
	return `${min}m${String(sec % 60).padStart(2, "0")}s`;
}

export function formatDecisionSource(source: GuardianDecisionSource): string {
	switch (source) {
		case "execpolicy":
			return "规则";
		case "guardian-llm":
			return "AI";
		case "static":
			return "静态";
		case "session-grant":
			return "会话授权";
		case "circuit-breaker":
			return "熔断";
		case "fail-closed":
			return "兜底";
		case "mode-user":
			return "人工";
	}
}

export function formatRiskShort(level: RiskLevel): string {
	if (level === "medium") return "med";
	if (level === "critical") return "crit";
	return level;
}

export function riskColor(level: RiskLevel): ThemeColor {
	if (level === "critical" || level === "high") return "error";
	if (level === "medium") return "warning";
	return "muted";
}

export function summarizeTargetOneLine(target: string): string {
	const compact = target.replace(/\s+/g, " ").trim();
	if (!compact) return "(empty)";
	// Strip leading `cd <dir> && ` so the actual action is visible immediately on 1 line.
	const stripped = compact
		.replace(/^cd\s+(?:"[^"]*"|'[^']*'|[^\s;&|]+)\s*(?:&&|;)\s*/, "")
		.trim();
	return stripped || compact;
}

interface OutcomeBadge {
	icon: string;
	label: string;
	color: ThemeColor;
}

function getOutcomeBadge(data: GuardianDecisionEntryData): OutcomeBadge {
	if (data.delegationCapped && (data.outcome === "allow" || data.outcome === "allow-net")) {
		return { icon: "◐", label: "预审", color: "accent" };
	}
	if (data.outcome === "allow-net") {
		return { icon: "✓", label: "联网", color: "success" };
	}
	if (data.outcome === "allow") {
		return { icon: "✓", label: "放行", color: "success" };
	}
	return { icon: "✗", label: "拦截", color: "error" };
}

/**
 * Format a compact single-line plain fallback summary (used only when custom entries
 * are unavailable, e.g., non-TUI fallback or minimal mock hosts).
 */
export function formatCompactDecisionLine(data: GuardianDecisionEntryData, maxTargetLen = 56): string {
	const badge = getOutcomeBadge(data);
	const risk = formatRiskShort(data.riskLevel);
	const src = formatDecisionSource(data.decisionSource);
	const target = summarizeTargetOneLine(data.target);
	const extra =
		data.delegationCapped && (data.outcome === "allow" || data.outcome === "allow-net")
			? " (需人工确认)"
			: data.outcome === "deny" && data.rationale
				? ` — ${data.rationale.replace(/\s+/g, " ").trim()}`
				: "";
	const body = truncateToWidth(`${target}${extra}`, maxTargetLen, "…");
	return `${badge.icon} ${badge.label} [${risk}·${src}] ${body}`;
}

/**
 * Single-line collapsed / detail-card expanded component for Guardian decisions.
 * - Collapsed (default): strictly 1 line (icon + result + risk/source + truncated target).
 * - Expanded: toggled globally by Pi's expand shortcut (`Ctrl+O`) OR per-entry by clicking.
 */
export class GuardianDecisionComponent implements Component {
	private readonly data: GuardianDecisionEntryData;
	private readonly theme: Theme;
	private readonly globalExpanded: boolean;
	private readonly expandHint: string;
	private localExpanded: boolean | undefined;

	constructor(
		data: GuardianDecisionEntryData,
		options: Pick<EntryRenderOptions, "expanded" | "keyText">,
		theme: Theme,
	) {
		this.data = data;
		this.theme = theme;
		this.globalExpanded = options.expanded;
		const key = typeof options.keyText === "function" ? options.keyText("app.tools.expand") : "";
		this.expandHint = key || "ctrl+o";
	}

	isExpanded(): boolean {
		return this.localExpanded ?? this.globalExpanded;
	}

	toggleExpanded(): void {
		this.localExpanded = !this.isExpanded();
	}

	invalidate(): void {
		// Stateless render from fields
	}

	handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
		if (event.type === "click" && event.button === "left") {
			this.toggleExpanded();
			return { handled: true };
		}
		return undefined;
	}

	render(width: number): string[] {
		if (width < 12) return [];
		const data = this.data;
		const theme = this.theme;
		const badge = getOutcomeBadge(data);
		const riskTag = formatRiskShort(data.riskLevel);
		const srcTag = formatDecisionSource(data.decisionSource);
		const expanded = this.isExpanded();

		if (!expanded) {
			const chevron = theme.fg("dim", "▸");
			const status = theme.bold(theme.fg(badge.color, `${badge.icon} ${badge.label}`));
			const meta =
				theme.fg("dim", "[") +
				theme.fg(riskColor(data.riskLevel), riskTag) +
				theme.fg("dim", `·${srcTag}]`);
			const prefix = ` ${chevron} ${status} ${meta} `;
			const remaining = Math.max(0, width - visibleWidth(prefix));
			if (remaining <= 0) {
				return [truncateToWidth(prefix.trimEnd(), width, "…")];
			}

			const targetText = summarizeTargetOneLine(data.target);
			let body: string;
			if (data.delegationCapped && (data.outcome === "allow" || data.outcome === "allow-net")) {
				const note = " (需人工确认)";
				const noteW = visibleWidth(note);
				if (remaining > noteW + 6) {
					body =
						theme.fg("text", truncateToWidth(targetText, remaining - noteW, "…")) +
						theme.fg("accent", note);
				} else {
					body = theme.fg("text", truncateToWidth(`${targetText}${note}`, remaining, "…"));
				}
			} else if (data.outcome === "deny" && data.rationale) {
				const cleanReason = data.rationale.replace(/\s+/g, " ").trim();
				const targetW = visibleWidth(targetText);
				if (targetW + 4 < remaining) {
					const reasonBudget = remaining - targetW - 3;
					body =
						theme.fg("text", targetText) +
						theme.fg("dim", " — ") +
						theme.fg("muted", truncateToWidth(cleanReason, reasonBudget, "…"));
				} else {
					body = theme.fg("text", truncateToWidth(targetText, remaining, "…"));
				}
			} else {
				body = theme.fg("text", truncateToWidth(targetText, remaining, "…"));
			}

			return [truncateToWidth(`${prefix}${body}`, width, "…")];
		}

		// Expanded view: header + left-accented detail lines
		const out: string[] = [];
		const bar = theme.fg(badge.color, "│");
		const detailPrefix = `   ${bar} `;
		const detailWidth = Math.max(8, width - visibleWidth(detailPrefix));

		const headerParts: string[] = [
			`${data.riskLevel}/${data.riskScore}`,
			srcTag,
		];
		if (data.durationMs > 0) {
			headerParts.push(formatDuration(data.durationMs));
		}
		const headerLine =
			` ${theme.fg("dim", "▾")} ` +
			theme.bold(theme.fg(badge.color, `${badge.icon} ${badge.label}`)) +
			theme.fg("dim", ` · ${headerParts.join(" · ")}`);
		out.push(truncateToWidth(headerLine, width, "…"));

		const pushField = (label: string, value: string, valueColor: ThemeColor = "text") => {
			const clean = value.trim();
			if (!clean) return;
			const labelPart = theme.fg("muted", `${label}: `);
			const labelW = visibleWidth(`${label}: `);
			const firstBudget = Math.max(8, detailWidth - labelW);
			const wrapped = wrapPlainText(clean, firstBudget);
			wrapped.forEach((line, idx) => {
				if (idx === 0) {
					out.push(
						truncateToWidth(`${detailPrefix}${labelPart}${theme.fg(valueColor, line)}`, width, "…"),
					);
				} else {
					out.push(
						truncateToWidth(
							`${detailPrefix}${" ".repeat(labelW)}${theme.fg(valueColor, line)}`,
							width,
							"…",
						),
					);
				}
			});
		};

		const targetLabel = data.toolName && data.toolName !== data.surface
			? `${data.toolName} (${data.surface})`
			: data.surface;
		pushField("目标", `${targetLabel} · ${data.target}`, "text");

		const metaBits: string[] = [];
		if (data.modelId) {
			metaBits.push(
				data.thinkingLevel ? `${data.modelId} (${data.thinkingLevel})` : data.modelId,
			);
		}
		metaBits.push(`授权 ${data.userAuthorization}`, `来源 ${data.requestSource}`);
		if (data.matchedPattern) {
			metaBits.push(`规则 ${data.matchedPattern}`);
		}
		if (data.delegationCapped) {
			metaBits.push("外部/受保护路径仍需人工确认");
		}
		pushField("详情", metaBits.join(" · "), "dim");

		if (data.rationale) {
			pushField("理由", data.rationale, data.outcome === "deny" ? "warning" : "muted");
		}

		out.push(
			truncateToWidth(
				`${detailPrefix}${theme.fg("dim", `点击收起 · ${this.expandHint} 切换全部`)}`,
				width,
				"…",
			),
		);
		return out;
	}
}

export function isGuardianDecisionEntryData(value: unknown): value is GuardianDecisionEntryData {
	if (typeof value !== "object" || value === null) return false;
	const obj = value as Record<string, unknown>;
	return (
		(obj.outcome === "allow" || obj.outcome === "allow-net" || obj.outcome === "deny") &&
		typeof obj.target === "string" &&
		typeof obj.riskLevel === "string" &&
		typeof obj.decisionSource === "string"
	);
}

export function createGuardianEntryRenderer() {
	return (
		entry: { data?: unknown },
		options: EntryRenderOptions,
		theme: Theme,
	): Component | undefined => {
		if (!isGuardianDecisionEntryData(entry.data)) return undefined;
		return new GuardianDecisionComponent(entry.data, options, theme);
	};
}

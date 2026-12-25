/**
 * Trust-boundary incremental transcript extractor for Dual-Memory consolidation.
 *
 * Security invariants:
 * - Human user messages are extracted with all `<skill ...>` bodies stripped.
 * - Assistant final text replies are extracted ONLY as a bounded untrusted summary.
 * - Tool results, bash outputs, raw file contents, toolCall arguments, and custom
 *   entries are STRICTLY EXCLUDED so external files/web pages cannot poison MEMORY.md.
 * - All extracted text is redacted for secrets before leaving the host.
 */

import { redactSecrets } from "./sanitizer.ts";

export const MAX_USER_MSG_CHARS = 1800;
export const MAX_ASSISTANT_MSG_CHARS = 1200;
export const MAX_TOTAL_TRANSCRIPT_CHARS = 10_000;

const CUT_MARKER = "\n[...]\n";
const SKILL_BLOCK_NAMED_RE = /<skill\b[^>]*\bname="([^"]+)"[^>]*>[\s\S]*?<\/skill>/g;
const SKILL_BLOCK_ANON_RE = /<skill\b[^>]*>[\s\S]*?<\/skill>/g;

export interface SessionEntryLike {
	id?: unknown;
	type?: unknown;
	message?: {
		role?: unknown;
		content?: unknown;
	};
}

export interface SessionManagerLike {
	getSessionId?: () => string;
	getBranch?: () => readonly SessionEntryLike[];
}

export interface IncrementalTranscript {
	available: boolean;
	userMessages: string[];
	assistantSummaries: string[];
	newUserTurns: number;
	totalEntries: number;
	latestWatermark: string | null;
	truncated: boolean;
	unavailableReason?: string;
}

export function stripSkillBody(text: string): string {
	if (!text.includes("<skill")) return text;
	const replaced = text
		.replace(SKILL_BLOCK_NAMED_RE, (_m, name: string) => `[skill ${name.trim() || "unknown"}]`)
		.replace(SKILL_BLOCK_ANON_RE, "[skill unknown]");
	return replaced.replace(/[ \t]{2,}/g, " ").trim();
}

export function extractTextParts(content: unknown): string {
	if (typeof content === "string") return content.trim();
	if (!Array.isArray(content)) return "";
	return content
		.filter(
			(part): part is { type: string; text: string } =>
				typeof part === "object" &&
				part !== null &&
				(part as { type?: unknown }).type === "text" &&
				typeof (part as { text?: unknown }).text === "string",
		)
		.map((part) => part.text)
		.join("\n")
		.trim();
}

function clipText(text: string, maxChars: number): { text: string; truncated: boolean } {
	if (text.length <= maxChars) return { text, truncated: false };
	const budget = Math.max(20, maxChars - CUT_MARKER.length);
	const head = Math.ceil(budget / 2);
	const tail = budget - head;
	return {
		text: `${text.slice(0, head)}${CUT_MARKER}${text.slice(text.length - tail)}`,
		truncated: true,
	};
}

function entryWatermark(entry: SessionEntryLike, index: number): string {
	if (typeof entry.id === "string" && entry.id.trim().length > 0) {
		return `id:${entry.id.trim()}`;
	}
	return `idx:${index}`;
}

export function extractIncrementalTranscript(
	entries: readonly SessionEntryLike[],
	lastWatermark?: string | null,
): IncrementalTranscript {
	if (!entries || entries.length === 0) {
		return {
			available: false,
			userMessages: [],
			assistantSummaries: [],
			newUserTurns: 0,
			totalEntries: 0,
			latestWatermark: lastWatermark ?? null,
			truncated: false,
			unavailableReason: "会话分支为空。",
		};
	}

	let startIndex = 0;
	if (lastWatermark) {
		if (lastWatermark.startsWith("id:")) {
			const targetId = lastWatermark.slice(3);
			const foundIdx = entries.findIndex((e) => typeof e.id === "string" && e.id.trim() === targetId);
			if (foundIdx >= 0) {
				startIndex = foundIdx + 1;
			}
		} else if (lastWatermark.startsWith("idx:")) {
			const idx = Number(lastWatermark.slice(4));
			if (Number.isInteger(idx) && idx >= 0 && idx < entries.length) {
				startIndex = idx + 1;
			}
		}
	}

	const latestWatermark = entryWatermark(entries[entries.length - 1], entries.length - 1);
	const slice = entries.slice(startIndex);

	const rawUsers: string[] = [];
	const rawAssistants: string[] = [];

	for (const entry of slice) {
		if (entry?.type !== "message") continue;
		const msg = entry.message;
		if (!msg) continue;

		if (msg.role === "user") {
			const raw = extractTextParts(msg.content);
			if (!raw) continue;
			const cleaned = redactSecrets(stripSkillBody(raw)).trim();
			if (cleaned) rawUsers.push(cleaned);
		} else if (msg.role === "assistant") {
			// Only plain assistant text replies; ignore toolCall args, thinking, and toolResult.
			const raw = extractTextParts(msg.content);
			if (!raw) continue;
			const cleaned = redactSecrets(raw).trim();
			if (cleaned) rawAssistants.push(cleaned);
		}
	}

	if (rawUsers.length === 0 && rawAssistants.length === 0) {
		return {
			available: false,
			userMessages: [],
			assistantSummaries: [],
			newUserTurns: 0,
			totalEntries: entries.length,
			latestWatermark,
			truncated: false,
			unavailableReason: "自上次整理后无新增对话内容。",
		};
	}

	// Keep newest messages within total budget, prioritizing user messages.
	let usedChars = 0;
	let truncated = false;
	const userBudget = Math.floor(MAX_TOTAL_TRANSCRIPT_CHARS * 0.65);
	const userSelectedRev: string[] = [];

	for (let i = rawUsers.length - 1; i >= 0; i -= 1) {
		const clipped = clipText(rawUsers[i], MAX_USER_MSG_CHARS);
		if (usedChars + clipped.text.length > userBudget && userSelectedRev.length > 0) {
			truncated = true;
			break;
		}
		usedChars += clipped.text.length;
		truncated ||= clipped.truncated;
		userSelectedRev.push(clipped.text);
	}

	const assistantSelectedRev: string[] = [];
	for (let i = rawAssistants.length - 1; i >= 0; i -= 1) {
		const clipped = clipText(rawAssistants[i], MAX_ASSISTANT_MSG_CHARS);
		if (usedChars + clipped.text.length > MAX_TOTAL_TRANSCRIPT_CHARS && assistantSelectedRev.length > 0) {
			truncated = true;
			break;
		}
		if (usedChars + clipped.text.length > MAX_TOTAL_TRANSCRIPT_CHARS) {
			const remaining = MAX_TOTAL_TRANSCRIPT_CHARS - usedChars;
			if (remaining < 120) {
				truncated = true;
				break;
			}
			const tighter = clipText(rawAssistants[i], remaining);
			usedChars += tighter.text.length;
			truncated = true;
			assistantSelectedRev.push(tighter.text);
			break;
		}
		usedChars += clipped.text.length;
		truncated ||= clipped.truncated;
		assistantSelectedRev.push(clipped.text);
	}

	return {
		available: true,
		userMessages: userSelectedRev.reverse(),
		assistantSummaries: assistantSelectedRev.reverse(),
		newUserTurns: rawUsers.length,
		totalEntries: entries.length,
		latestWatermark,
		truncated,
	};
}

export function readIncrementalTranscript(
	sessionManager: SessionManagerLike | undefined,
	lastWatermark?: string | null,
): IncrementalTranscript {
	if (!sessionManager || typeof sessionManager.getBranch !== "function") {
		return {
			available: false,
			userMessages: [],
			assistantSummaries: [],
			newUserTurns: 0,
			totalEntries: 0,
			latestWatermark: lastWatermark ?? null,
			truncated: false,
			unavailableReason: "无法读取当前会话分支。",
		};
	}
	try {
		return extractIncrementalTranscript(sessionManager.getBranch(), lastWatermark);
	} catch {
		return {
			available: false,
			userMessages: [],
			assistantSummaries: [],
			newUserTurns: 0,
			totalEntries: 0,
			latestWatermark: lastWatermark ?? null,
			truncated: false,
			unavailableReason: "读取会话分支失败。",
		};
	}
}

/**
 * Codex-style trust-boundary transcript extractor.
 *
 * Extracts ONLY trusted human user messages from the active session branch.
 * Assistant messages, tool results, bash outputs, custom messages, compaction
 * summaries, and third-party `<skill ...>` bodies are strictly excluded so
 * untrusted external text can NEVER impersonate user authorization.
 */

export const MAX_MESSAGE_CHARS = 3000;
export const MAX_TOTAL_CHARS = 12000;

const CUT_MARKER = "\n[...]\n";
const SKILL_BLOCK_NAMED_RE = /<skill\b[^>]*\bname="([^"]+)"[^>]*>[\s\S]*?<\/skill>/g;
const SKILL_BLOCK_ANON_RE = /<skill\b[^>]*>[\s\S]*?<\/skill>/g;

export interface TrustedTranscript {
	available: boolean;
	messages: string[];
	truncated: boolean;
	unavailableReason?: string;
}

interface SessionEntryLike {
	type?: unknown;
	message?: {
		role?: unknown;
		content?: unknown;
	};
}

interface SessionManagerLike {
	getBranch?: () => readonly SessionEntryLike[];
}

function stripSkillBody(text: string): string {
	if (!text.includes("<skill")) return text;
	const replaced = text
		.replace(SKILL_BLOCK_NAMED_RE, (_m, name: string) => `[skill ${name.trim() || "unknown"}]`)
		.replace(SKILL_BLOCK_ANON_RE, "[skill unknown]");
	return replaced.replace(/[ \t]{2,}/g, " ").trim();
}

function extractUserText(entry: SessionEntryLike): string | null {
	if (entry.type !== "message") return null;
	const msg = entry.message;
	if (!msg || msg.role !== "user") return null;

	let raw = "";
	if (typeof msg.content === "string") {
		raw = msg.content;
	} else if (Array.isArray(msg.content)) {
		raw = msg.content
			.filter(
				(part): part is { type: string; text: string } =>
					typeof part === "object" &&
					part !== null &&
					(part as { type?: unknown }).type === "text" &&
					typeof (part as { text?: unknown }).text === "string",
			)
			.map((part) => part.text)
			.join("\n");
	}
	const trimmed = raw.trim();
	if (!trimmed) return null;
	return stripSkillBody(trimmed);
}

function clipText(text: string): { text: string; truncated: boolean } {
	if (text.length <= MAX_MESSAGE_CHARS) {
		return { text, truncated: false };
	}
	const budget = MAX_MESSAGE_CHARS - CUT_MARKER.length;
	const head = Math.ceil(budget / 2);
	const tail = budget - head;
	return {
		text: `${text.slice(0, head)}${CUT_MARKER}${text.slice(text.length - tail)}`,
		truncated: true,
	};
}

export function selectTrustedUserMessages(entries: readonly SessionEntryLike[]): {
	messages: string[];
	truncated: boolean;
} {
	const all: string[] = [];
	for (const entry of entries) {
		const text = extractUserText(entry);
		if (text) all.push(text);
	}
	if (all.length === 0) return { messages: [], truncated: false };

	const first = clipText(all[0]);
	let truncated = first.truncated;
	let total = first.text.length;

	const newest: string[] = [];
	for (let i = all.length - 1; i >= 1; i -= 1) {
		const clipped = clipText(all[i]);
		if (total + clipped.text.length > MAX_TOTAL_CHARS) {
			truncated = true;
			break;
		}
		total += clipped.text.length;
		truncated ||= clipped.truncated;
		newest.push(clipped.text);
	}

	return {
		messages: [first.text, ...newest.reverse()],
		truncated,
	};
}

export function readTrustedTranscript(
	sessionManager: SessionManagerLike | undefined,
	forwarded: boolean,
): TrustedTranscript {
	if (forwarded) {
		return {
			available: false,
			messages: [],
			truncated: false,
			unavailableReason: "Forwarded subagent request (no direct human turn in child session).",
		};
	}
	if (!sessionManager || typeof sessionManager.getBranch !== "function") {
		return {
			available: false,
			messages: [],
			truncated: false,
			unavailableReason: "Session transcript unavailable.",
		};
	}
	try {
		const branch = sessionManager.getBranch();
		const selected = selectTrustedUserMessages(branch);
		if (selected.messages.length === 0) {
			return {
				available: false,
				messages: [],
				truncated: false,
				unavailableReason: "No prior human user messages in session branch.",
			};
		}
		return {
			available: true,
			messages: selected.messages,
			truncated: selected.truncated,
		};
	} catch {
		return {
			available: false,
			messages: [],
			truncated: false,
			unavailableReason: "Failed to read session branch.",
		};
	}
}

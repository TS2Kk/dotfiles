const sensitiveAssignment = /\b(?:authorization|(?:set-)?cookie|(?:[a-z0-9]+_)*(?:api[_-]?key|token|secret|password|passwd))["']?\s*[:=]\s*(?!\[REDACTED\])\S[^\r\n]*/gi;

const SECRET_REDACTION_PATTERNS: ReadonlyArray<readonly [RegExp, string]> = [
	[
		/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g,
		"[REDACTED_PRIVATE_KEY]",
	],
	[sensitiveAssignment, "[REDACTED]"],
	[/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, "$1 [REDACTED]"],
	[/([a-z][a-z0-9+.-]*:\/\/[^/\s:@]+:)([^/\s@]+)(@)/gi, "$1[REDACTED]$3"],
	[
		/\b(?:ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|xox[bpoa]-[A-Za-z0-9-]{10,}|sk-(?:ant|proj)-[A-Za-z0-9_-]{16,}|sk-[A-Za-z0-9]{24,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{35})\b/g,
		"[REDACTED_TOKEN]",
	],
	[/\b\d{8,10}:[A-Za-z0-9_-]{35}\b/g, "[REDACTED_BOT_TOKEN]"],
	[
		/(\b(?:api[_-]?key|token|secret|password|passwd|auth[_-]?token|access[_-]?token|refresh[_-]?token|botToken)\s*[=:]\s*['"]?)([^\s'"&;,]{6,})/gi,
		"$1[REDACTED]",
	],
	[/(--(?:token|password|passwd|secret|api-key|auth)\s+)([^\s'"]+)/gi, "$1[REDACTED]"],
];

const HARD_SECRET_PATTERNS: ReadonlyArray<RegExp> = [
	new RegExp(sensitiveAssignment.source, "i"),
	/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/,
	/\b(?:ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|xox[bpoa]-[A-Za-z0-9-]{10,}|sk-(?:ant|proj)-[A-Za-z0-9_-]{16,}|sk-[A-Za-z0-9]{24,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{35})\b/,
	/\b\d{8,10}:[A-Za-z0-9_-]{35}\b/,
	/\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{16,}/i,
	/\bbotToken\b\s*[:=]\s*['"]?[A-Za-z0-9:_-]{12,}/i,
];

export function redactSecrets(text: string): string {
	let out = text;
	for (const [pattern, replacement] of SECRET_REDACTION_PATTERNS) {
		out = out.replace(pattern, replacement);
	}
	return out;
}

export function containsSecret(text: string): boolean {
	for (const pattern of HARD_SECRET_PATTERNS) {
		if (pattern.test(text)) return true;
	}
	return false;
}

/**
 * Reject invisible / bidirectional override / Unicode Tag control characters
 * that can smuggle hidden prompt-injection payloads into MEMORY.md.
 */
export function findHiddenUnicode(text: string): string | null {
	for (let i = 0; i < text.length; ) {
		const cp = text.codePointAt(i);
		if (cp === undefined) break;
		const charLen = cp > 0xffff ? 2 : 1;
		if (
			(cp >= 0x200b && cp <= 0x200f) ||
			(cp >= 0x202a && cp <= 0x202e) ||
			(cp >= 0x2060 && cp <= 0x206f) ||
			cp === 0xfeff ||
			(cp >= 0xe0000 && cp <= 0xe007f)
		) {
			return `U+${cp.toString(16).toUpperCase().padStart(4, "0")}`;
		}
		i += charLen;
	}
	return null;
}

/**
 * Strip ASCII control chars (except \n and \t) and escape `<` / `>` so untrusted
 * content can never close XML delimiters or forge trusted blocks.
 */
export function sanitizeUntrustedText(text: string): string {
	return text
		.replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, "")
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;");
}

export function validateMemoryContent(content: string): { ok: true } | { ok: false; reason: string } {
	if (containsSecret(content)) {
		return {
			ok: false,
			reason: "内容疑似包含私钥、API Key、Bearer Token 或 botToken 等高特征凭据，已拒绝写入记忆。",
		};
	}
	const hidden = findHiddenUnicode(content);
	if (hidden) {
		return {
			ok: false,
			reason: `内容包含隐藏/双向控制 Unicode 字符 (${hidden})，已拒绝写入记忆。`,
		};
	}
	return { ok: true };
}

interface CopyFormatUiLike {
	notify?(message: string, level?: "info" | "warning" | "error"): void;
}

interface CopyFormatSessionManagerLike {
	buildSessionProjection?(): unknown;
	buildContextEntries?(): unknown;
	getBranch?(): unknown;
}

export interface CopyFormatContextLike {
	ui?: CopyFormatUiLike;
	sessionManager?: CopyFormatSessionManagerLike;
}

function extractAssistantText(content: unknown): { text: string; hasNonEmptyText: boolean } {
	if (typeof content === "string") {
		return { text: content, hasNonEmptyText: content.trim().length > 0 };
	}
	if (!Array.isArray(content)) {
		return { text: "", hasNonEmptyText: false };
	}
	let text = "";
	let hasNonEmptyText = false;
	for (const block of content) {
		if (
			block &&
			typeof block === "object" &&
			(block as Record<string, unknown>).type === "text" &&
			typeof (block as Record<string, unknown>).text === "string"
		) {
			const part = (block as Record<string, unknown>).text as string;
			text += part;
			if (part.trim().length > 0) hasNonEmptyText = true;
		}
	}
	return { text, hasNonEmptyText };
}

function toMessage(item: unknown): Record<string, unknown> | undefined {
	if (!item || typeof item !== "object") return undefined;
	const record = item as Record<string, unknown>;
	// Session entries wrap the message; projected context entries are bare messages.
	if (record.type === "message") {
		const message = record.message;
		return message && typeof message === "object" ? (message as Record<string, unknown>) : undefined;
	}
	return typeof record.role === "string" ? record : undefined;
}

/**
 * Mirror AgentSession.getLastAssistantText() semantics over either projected
 * messages (buildSessionProjection().messages) or raw session entries.
 * Returns raw Markdown text untouched by any TUI line wrapping.
 */
export function extractLastAssistantRawText(source: unknown): string | undefined {
	if (!Array.isArray(source)) return undefined;
	for (let i = source.length - 1; i >= 0; i--) {
		const msg = toMessage(source[i]);
		if (!msg || msg.role !== "assistant") continue;
		const { text, hasNonEmptyText } = extractAssistantText(msg.content);
		const stopReason = typeof msg.stopReason === "string" ? msg.stopReason : undefined;
		// Skip replies from turns that did not finish normally unless they still produced text.
		if (stopReason !== "stop" && !hasNonEmptyText) continue;
		const trimmed = text.trim();
		return trimmed || undefined;
	}
	return undefined;
}

export function countRawLines(text: string): number {
	return text.split(/\r\n|\r|\n/).length;
}

export interface SelectionTuiLike {
	hasActiveSelection?(): boolean;
	getCopyOnSelect?(): boolean;
	copyActiveSelectionToClipboard?(): Promise<boolean>;
}

/**
 * Prefer the built-in fullscreen selection copy when a selection is active,
 * matching app.message.copy semantics. Returns true when the selection path
 * handled the key press; false means there is no selection to copy.
 */
export function createTuiSelectionCopier(getTui: () => SelectionTuiLike | undefined) {
	return async (): Promise<boolean> => {
		const tui = getTui();
		if (!tui) return false;
		if (typeof tui.hasActiveSelection !== "function" || !tui.hasActiveSelection()) return false;
		if (typeof tui.getCopyOnSelect === "function" && tui.getCopyOnSelect()) return false;
		if (typeof tui.copyActiveSelectionToClipboard !== "function") return false;
		await tui.copyActiveSelectionToClipboard();
		return true;
	};
}

function readContextSource(sessionManager: CopyFormatSessionManagerLike | undefined): unknown {
	if (!sessionManager) return undefined;
	// Prefer the same projection the built-in /copy uses, so context_edit and
	// compaction match getLastAssistantText() exactly.
	try {
		if (typeof sessionManager.buildSessionProjection === "function") {
			const projection = sessionManager.buildSessionProjection();
			if (projection && typeof projection === "object") {
				const messages = (projection as Record<string, unknown>).messages;
				if (Array.isArray(messages)) return messages;
			}
		}
	} catch {
		// Fall through to the less complete session views.
	}
	try {
		if (typeof sessionManager.buildContextEntries === "function") {
			const entries = sessionManager.buildContextEntries();
			if (Array.isArray(entries)) return entries;
		}
	} catch {
		// Fall through to the raw branch.
	}
	try {
		return sessionManager.getBranch?.();
	} catch {
		return undefined;
	}
}

export function createCopyRawHandler(
	copyText: (text: string) => Promise<void>,
	copySelection?: () => Promise<boolean | undefined> | boolean | undefined,
) {
	return async (ctx: CopyFormatContextLike): Promise<void> => {
		const notify = (message: string, level: "info" | "warning" | "error" = "info") => {
			try {
				ctx.ui?.notify?.(message, level);
			} catch {
				// Notification failures must never break the copy shortcut.
			}
		};

		if (copySelection) {
			try {
				if (await copySelection()) return;
			} catch (error) {
				notify(`复制选区失败：${error instanceof Error ? error.message : String(error)}`, "error");
				return;
			}
		}

		const text = extractLastAssistantRawText(readContextSource(ctx.sessionManager));
		if (!text) {
			notify("没有可复制的 assistant 回复", "warning");
			return;
		}

		try {
			await copyText(text);
			notify(`已复制原文（${countRawLines(text)} 行）`, "info");
		} catch (error) {
			notify(`复制失败：${error instanceof Error ? error.message : String(error)}`, "error");
		}
	};
}

import fs from "node:fs";
import type {
	ExtensionContext,
	Theme,
	ThemeColor,
	ToolRenderContext,
	ToolRenderers,
} from "@earendil-works/pi-coding-agent";
import type { Component, TUI, TuiMouseEvent, TuiMouseEventResult } from "@earendil-works/pi-tui";
import {
	padToWidth,
	truncateToWidth,
	visibleWidth,
	wrapPlainText,
} from "../shared/bottom-panel.ts";
import { listAgentProfiles, loadWorktreeAgents } from "./config.ts";
import type {
	LiveSubagentSnapshot,
	SubagentControlsConfig,
	SubagentLifetimeUsage,
	SubagentServiceRecord,
	SubagentsServiceLike,
	SubagentTurnBudget,
} from "./types.ts";

const SUBAGENTS_SERVICE_KEY = Symbol.for("@gotgenes/pi-subagents:service");
// Same widget key as `@gotgenes/pi-subagents`'s AgentWidget so our 1-line status bar
// cleanly replaces the built-in multi-line ASCII tree above the editor.
const AGENTS_WIDGET_KEY = "agents";
const STATUS_KEY = "subagent-live";
const SPINNER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"] as const;
const CARD_TICK_MS = 100;
const WIDGET_TICK_MS = 100;
const CARD_STALE_MS = 8_000;
const TRANSCRIPT_TAIL_BYTES = 24_576;
const TRANSCRIPT_POLL_MIN_MS = 400;
const TIMELINE_RUNNING_TOOLS = 5;
const TIMELINE_SETTLED_TOOLS = 3;
const TIMELINE_EXPANDED_TOOLS = 16;
const RESULT_SETTLED_PREVIEW_LINES = 3;
const RESULT_EXPANDED_LINES = 60;
const ERROR_LINGER_TURNS = 2;
const COMPLETE_LINGER_TURNS = 1;

type RunPhase = "pending" | "queued" | "running" | "success" | "warning" | "error";

export interface AgentToolDetailsLike {
	displayName?: string;
	description?: string;
	subagentType?: string;
	toolUses?: number;
	tokens?: string;
	durationMs?: number;
	status?: string;
	activity?: string;
	spinnerFrame?: number;
	modelName?: string;
	tags?: string[];
	agentId?: string;
	error?: string;
	turnBudget?: SubagentTurnBudget;
}

export interface TimelineToolStep {
	id?: string;
	name: string;
	target: string;
	status: "running" | "done" | "error";
}

export interface TranscriptTailSummary {
	steps: TimelineToolStep[];
	latestTool?: string;
	latestText?: string;
	recentTools: string[];
}

interface TranscriptCacheEntry {
	mtimeMs: number;
	size: number;
	checkedAt: number;
	summary: TranscriptTailSummary;
}

const transcriptCache = new Map<string, TranscriptCacheEntry>();

function readGlobalSubagentsService(): SubagentsServiceLike | undefined {
	const raw = (globalThis as Record<symbol, unknown>)[SUBAGENTS_SERVICE_KEY];
	if (!raw || typeof raw !== "object") return undefined;
	const svc = raw as Partial<SubagentsServiceLike>;
	if (typeof svc.listAgents !== "function" || typeof svc.getRecord !== "function") {
		return undefined;
	}
	return svc as SubagentsServiceLike;
}

// Subagent child sessions load extensions in the same process (including `@gotgenes/pi-subagents`),
// whose factory republishes the global service symbol and overwrites the parent session's manager.
// Capture the parent service at root session start and keep using it for the lifetime of this
// extension instance so child sessions cannot make the parent lose its own records.
let capturedSubagentsService: SubagentsServiceLike | undefined;

export function captureSubagentsService(force = false): SubagentsServiceLike | undefined {
	if (force || !capturedSubagentsService) {
		const svc = readGlobalSubagentsService();
		if (svc) capturedSubagentsService = svc;
	}
	return capturedSubagentsService;
}

export function getSubagentsService(): SubagentsServiceLike | undefined {
	return capturedSubagentsService ?? readGlobalSubagentsService();
}

export function formatDuration(ms: number): string {
	const safe = Math.max(0, Math.round(ms));
	if (safe < 1000) return `${safe}ms`;
	if (safe < 60_000) return `${(safe / 1000).toFixed(1)}s`;
	const totalSec = Math.floor(safe / 1000);
	const min = Math.floor(totalSec / 60);
	const sec = totalSec % 60;
	return `${min}m${String(sec).padStart(2, "0")}s`;
}

export function formatTokenCount(usage: SubagentLifetimeUsage | undefined): string {
	if (!usage) return "";
	const total = (usage.input || 0) + (usage.output || 0) + (usage.cacheWrite || 0);
	if (total <= 0) return "";
	if (total >= 1_000_000) return `${(total / 1_000_000).toFixed(1)}M`;
	if (total >= 1_000) return `${(total / 1_000).toFixed(1)}k`;
	return `${total}`;
}

export function formatTurnBudget(budget: SubagentTurnBudget | undefined): string {
	if (!budget) return "";
	return budget.maxTurns != null ? `↻${budget.used}≤${budget.maxTurns}` : `↻${budget.used}`;
}

function shortModelLabel(spec: string | undefined): string {
	if (!spec) return "";
	const slash = spec.indexOf("/");
	return slash >= 0 ? spec.slice(slash + 1) : spec;
}

function roleColor(type: string): ThemeColor {
	const lower = type.toLowerCase();
	if (lower === "explore") return "toolTitle";
	if (lower === "worker") return "syntaxString";
	if (lower === "reviewer") return "customMessageLabel";
	if (lower === "plan") return "syntaxType";
	return "accent";
}

function phaseRailColor(phase: RunPhase): ThemeColor {
	if (phase === "error") return "error";
	if (phase === "warning") return "warning";
	if (phase === "success") return "success";
	return "accent";
}

// Untrusted text (transcript tool args, model output, subagent results) is rendered into the
// terminal: strip ANSI/OSC escapes and C0/C1 control characters so it cannot inject terminal
// commands or corrupt TUI layout. Tabs/newlines are preserved for callers that split lines.
const ESCAPE_SEQUENCE_RE =
	/\x1b(?:\[[0-9;?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[()][0-9A-Za-z]|[@-_])/g;
const CONTROL_CHAR_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/g;

export function sanitizeTerminalText(text: string): string {
	return text.replace(ESCAPE_SEQUENCE_RE, "").replace(CONTROL_CHAR_RE, "");
}

function sanitizeSingleLine(text: string | undefined): string {
	if (!text) return "";
	return sanitizeTerminalText(text).replace(/\s+/g, " ").trim();
}

function extractToolTarget(args: unknown): string {
	if (!args || typeof args !== "object") return "";
	const obj = args as Record<string, unknown>;
	const candidate =
		typeof obj.pattern === "string"
			? `"${obj.pattern}"${typeof obj.path === "string" ? ` ${obj.path}` : ""}`
			: typeof obj.path === "string"
				? obj.path
				: typeof obj.file === "string"
					? obj.file
					: typeof obj.command === "string"
						? obj.command
						: typeof obj.query === "string"
							? obj.query
							: typeof obj.url === "string"
								? obj.url
								: undefined;
	if (!candidate) return "";
	const oneLine = sanitizeSingleLine(candidate);
	return oneLine.length > 68 ? `${oneLine.slice(0, 67)}…` : oneLine;
}

function formatStepOneLine(step: TimelineToolStep): string {
	return step.target ? `${step.name} ${step.target}` : step.name;
}

function cleanSingleLine(text: string, maxLen = 100): string {
	const first = sanitizeTerminalText(text)
		.split(/\r?\n/)
		.map((l) => l.trim())
		.find((l) => l.length > 0);
	if (!first) return "";
	return first.length > maxLen ? `${first.slice(0, maxLen - 1)}…` : first;
}

/**
 * Lightweight, throttled tail parser for a subagent's session JSONL file.
 * Pairs `toolCall` and `toolResult` entries to build a live per-step timeline
 * (done ✓ / error ✗ / running ⠋) while keeping reads sub-millisecond.
 */
export function readTranscriptTailPreview(outputFile: string | undefined): TranscriptTailSummary | undefined {
	if (!outputFile) return undefined;
	const now = Date.now();
	const cached = transcriptCache.get(outputFile);
	if (cached && now - cached.checkedAt < TRANSCRIPT_POLL_MIN_MS) {
		return cached.summary;
	}

	let stat: fs.Stats;
	try {
		stat = fs.statSync(outputFile);
	} catch {
		return cached?.summary;
	}

	if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
		cached.checkedAt = now;
		return cached.summary;
	}

	if (stat.size <= 0) {
		const empty: TranscriptTailSummary = { steps: [], recentTools: [] };
		transcriptCache.set(outputFile, { mtimeMs: stat.mtimeMs, size: stat.size, checkedAt: now, summary: empty });
		return empty;
	}

	let chunk = "";
	let fd: number | undefined;
	try {
		const start = Math.max(0, stat.size - TRANSCRIPT_TAIL_BYTES);
		const len = stat.size - start;
		const buf = Buffer.allocUnsafe(len);
		fd = fs.openSync(outputFile, "r");
		const bytesRead = fs.readSync(fd, buf, 0, len, start);
		chunk = buf.subarray(0, bytesRead).toString("utf8");
	} catch {
		return cached?.summary;
	} finally {
		if (fd !== undefined) {
			try {
				fs.closeSync(fd);
			} catch {
				// ignore
			}
		}
	}

	const rawLines = chunk.split(/\r?\n/).filter((l) => l.trim().length > 0);
	const lines = stat.size > TRANSCRIPT_TAIL_BYTES && rawLines.length > 1 ? rawLines.slice(1) : rawLines;

	const steps: TimelineToolStep[] = [];
	const stepById = new Map<string, TimelineToolStep>();
	let latestText: string | undefined;

	for (const rawLine of lines) {
		let entry: unknown;
		try {
			entry = JSON.parse(rawLine);
		} catch {
			continue;
		}
		if (!entry || typeof entry !== "object") continue;
		const rec = entry as Record<string, unknown>;
		if (rec.type !== "message") continue;
		const msg = rec.message as Record<string, unknown> | undefined;
		if (!msg) continue;

		if (msg.role === "assistant" && Array.isArray(msg.content)) {
			for (const block of msg.content) {
				if (!block || typeof block !== "object") continue;
				const item = block as Record<string, unknown>;
				if (item.type === "toolCall" && typeof item.name === "string") {
					const step: TimelineToolStep = {
						id: typeof item.id === "string" ? item.id : undefined,
						name: sanitizeSingleLine(item.name) || "tool",
						target: extractToolTarget(item.arguments),
						status: "running",
					};
					steps.push(step);
					if (step.id) stepById.set(step.id, step);
				} else if (item.type === "text" && typeof item.text === "string" && item.text.trim()) {
					const snippet = cleanSingleLine(item.text, 100);
					if (snippet) latestText = snippet;
				}
			}
		} else if (msg.role === "toolResult") {
			const callId = typeof msg.toolCallId === "string" ? msg.toolCallId : undefined;
			const isErr = msg.isError === true;
			const matched = callId ? stepById.get(callId) : undefined;
			if (matched) {
				matched.status = isErr ? "error" : "done";
			} else {
				const toolName = typeof msg.toolName === "string" ? msg.toolName : undefined;
				const fallback = steps.find(
					(s) => s.status === "running" && (!toolName || s.name === toolName),
				);
				if (fallback) fallback.status = isErr ? "error" : "done";
			}
		}
	}

	const recentSteps = steps.slice(-TIMELINE_EXPANDED_TOOLS);
	const recentTools = recentSteps.slice(-4).map(formatStepOneLine);
	const latestStep = recentSteps.at(-1);

	const summary: TranscriptTailSummary = {
		steps: recentSteps,
		latestTool: latestStep ? formatStepOneLine(latestStep) : undefined,
		latestText,
		recentTools,
	};
	transcriptCache.set(outputFile, { mtimeMs: stat.mtimeMs, size: stat.size, checkedAt: now, summary });
	if (transcriptCache.size > 64) {
		const oldestKey = transcriptCache.keys().next().value;
		if (oldestKey !== undefined) transcriptCache.delete(oldestKey);
	}
	return summary;
}

function extractResultText(content: ReadonlyArray<{ type: string; text?: string }> | undefined): string {
	if (!Array.isArray(content)) return "";
	return content
		.filter((c) => c.type === "text" && typeof c.text === "string")
		.map((c) => c.text as string)
		.join("\n");
}

function extractBodyFromToolResultText(text: string): string {
	const trimmed = text.trim();
	if (!trimmed) return "";
	const match = /^(?:(?:Note:[^\n]*\n)*)?(?:Agent completed[^\n]*\n)?Agent ID:[^\n]*\n+([\s\S]*)$/.exec(trimmed);
	return match ? match[1].trim() : trimmed;
}

function renderSplitRow(left: string, right: string, maxWidth: number): string {
	if (!right) return truncateToWidth(left, maxWidth, "…");
	const rightW = visibleWidth(right);
	if (rightW + 8 >= maxWidth) {
		return truncateToWidth(`${left}  ${right}`, maxWidth, "…");
	}
	const leftBudget = Math.max(8, maxWidth - rightW - 2);
	const leftClipped = truncateToWidth(left, leftBudget, "…");
	const gap = Math.max(2, maxWidth - visibleWidth(leftClipped) - rightW);
	return `${leftClipped}${" ".repeat(gap)}${right}`;
}

function renderStepContent(
	step: TimelineToolStep,
	spinner: string,
	maxWidth: number,
	theme: Theme,
): string {
	const stepIcon =
		step.status === "running"
			? theme.fg("accent", spinner)
			: step.status === "error"
				? theme.fg("error", "✗")
				: theme.fg("success", "✓");
	const namePadded = padToWidth(sanitizeSingleLine(step.name) || "tool", 6);
	const styledName =
		step.status === "running"
			? theme.fg("toolTitle", namePadded)
			: step.status === "error"
				? theme.fg("error", namePadded)
				: theme.fg("muted", namePadded);
	const safeTarget = sanitizeSingleLine(step.target);
	const styledTarget = safeTarget
		? ` ${theme.fg(step.status === "running" ? "syntaxVariable" : "dim", safeTarget)}`
		: "";
	return truncateToWidth(`${stepIcon} ${styledName}${styledTarget}`, maxWidth, "…");
}

interface ActiveToolCallEntry {
	toolCallId: string;
	type: string;
	displayName: string;
	description: string;
	prompt?: string;
	modelName?: string;
	thinking?: string;
	isBackground: boolean;
	worktree: boolean;
	startedAt: number;
	completedAt?: number;
	status: "running" | "completed" | "error";
	toolUses: number;
	tokens?: string;
	turnBudget?: SubagentTurnBudget;
	activity?: string;
	agentId?: string;
	resultPreview?: string;
}

export class SubagentPreviewController {
	private readonly agentDir: string;
	private readonly getConfig: () => SubagentControlsConfig;
	private activeCtx: ExtensionContext | undefined;
	private lastUiRef: unknown;
	private widgetTui: TUI | undefined;
	private widgetRegistered = false;
	private widgetNeedsRemount = false;
	private selfUpdatingWidget = false;
	private reclaimScheduled = false;
	private widgetTimer: ReturnType<typeof setInterval> | undefined;
	private spinnerFrame = 0;
	private lastStatusText: string | undefined;

	private readonly activeForegroundCalls = new Map<string, ActiveToolCallEntry>();
	private readonly settledForegroundCalls = new Map<string, ActiveToolCallEntry>();
	private readonly latestUpdatesByAgentId = new Map<string, string>();
	private readonly eventStatusByAgentId = new Map<
		string,
		{
			status: string;
			result?: string;
			error?: string;
			completedAt: number;
			toolUses?: number;
			turnBudget?: SubagentTurnBudget;
		}
	>();
	private readonly finishedTurnAge = new Map<string, number>();
	private readonly cardInvalidators = new Set<() => void>();

	constructor(agentDir: string, getConfig: () => SubagentControlsConfig) {
		this.agentDir = agentDir;
		this.getConfig = getConfig;
	}

	/**
	 * Bind or refresh the active ExtensionContext.
	 * IMPORTANT: Pi's ExtensionRunner allocates a fresh wrapper object on every event,
	 * so compare `ctx.ui` (not `ctx` object identity) to avoid wiping the widget mid-run!
	 */
	attachContext(ctx: ExtensionContext | undefined): void {
		if (!ctx) return;
		captureSubagentsService();
		const uiChanged = this.lastUiRef !== undefined && ctx.ui !== this.lastUiRef;
		if (uiChanged) {
			this.clearWidgetAndStatus();
		}
		this.lastUiRef = ctx.ui;
		this.activeCtx = ctx;
		this.refreshLiveUI();
	}

	detach(): void {
		this.stopWidgetTimer();
		this.clearWidgetAndStatus();
		this.activeForegroundCalls.clear();
		this.settledForegroundCalls.clear();
		this.latestUpdatesByAgentId.clear();
		this.eventStatusByAgentId.clear();
		this.finishedTurnAge.clear();
		this.cardInvalidators.clear();
		this.activeCtx = undefined;
		this.lastUiRef = undefined;
	}

	onTurnStart(ctx?: ExtensionContext): void {
		if (ctx) {
			if (this.lastUiRef !== undefined && ctx.ui !== this.lastUiRef) {
				this.clearWidgetAndStatus();
			}
			this.lastUiRef = ctx.ui;
			this.activeCtx = ctx;
		}
		for (const [id, age] of this.finishedTurnAge) {
			this.finishedTurnAge.set(id, age + 1);
		}
		// Expire settled foreground fallbacks once aged out
		for (const [callId, entry] of this.settledForegroundCalls) {
			if (!this.shouldShowFinished(`call:${callId}`, entry.status)) {
				this.settledForegroundCalls.delete(callId);
			}
		}
		this.scheduleRefresh();
	}

	registerCardInvalidator(fn: () => void): () => void {
		this.cardInvalidators.add(fn);
		return () => {
			this.cardInvalidators.delete(fn);
		};
	}

	private notifyCards(): void {
		for (const fn of this.cardInvalidators) {
			try {
				fn();
			} catch {
				// ignore
			}
		}
	}

	private scheduleRefresh(): void {
		if (this.reclaimScheduled) return;
		this.reclaimScheduled = true;
		queueMicrotask(() => {
			this.reclaimScheduled = false;
			this.refreshLiveUI();
		});
	}

	resolveConfiguredMeta(type: string, cwd?: string): {
		displayName: string;
		model?: string;
		thinking?: string;
		worktree: boolean;
		runInBackground?: boolean;
	} {
		const profiles = listAgentProfiles(this.agentDir, cwd ?? this.activeCtx?.cwd);
		const lower = type.toLowerCase();
		const matched = profiles.find((p) => p.name.toLowerCase() === lower);
		const worktreeSet = loadWorktreeAgents(this.agentDir, cwd ?? this.activeCtx?.cwd);
		return {
			displayName: sanitizeSingleLine(matched?.displayName ?? (type || "Subagent")) || "Subagent",
			model: matched?.model ? sanitizeSingleLine(matched.model) : undefined,
			thinking: matched?.thinking ? sanitizeSingleLine(matched.thinking) : undefined,
			worktree: matched ? matched.worktree : worktreeSet.has(type),
			runInBackground: matched?.runInBackground,
		};
	}

	onToolExecutionStart(toolCallId: string, args: Record<string, unknown>, cwd?: string): void {
		const type = typeof args.subagent_type === "string" && args.subagent_type.trim()
			? args.subagent_type.trim()
			: "general-purpose";
		const meta = this.resolveConfiguredMeta(type, cwd);
		const isBackground =
			typeof args.run_in_background === "boolean"
				? args.run_in_background
				: Boolean(meta.runInBackground);
		const entry: ActiveToolCallEntry = {
			toolCallId,
			type,
			displayName: meta.displayName,
			description: typeof args.description === "string" ? args.description : "",
			prompt: typeof args.prompt === "string" ? args.prompt : undefined,
			modelName: typeof args.model === "string" && args.model.trim() ? args.model.trim() : meta.model,
			thinking: typeof args.thinking === "string" && args.thinking.trim() ? args.thinking.trim() : meta.thinking,
			isBackground,
			worktree: meta.worktree,
			startedAt: Date.now(),
			status: "running",
			toolUses: 0,
			activity: isBackground ? "派发后台子代理…" : "启动子代理…",
		};
		this.activeForegroundCalls.set(toolCallId, entry);
		this.settledForegroundCalls.delete(toolCallId);
		this.refreshLiveUI();
	}

	onToolExecutionUpdate(toolCallId: string, details: AgentToolDetailsLike | undefined): void {
		const entry = this.activeForegroundCalls.get(toolCallId);
		if (!entry || !details) return;
		if (details.displayName) entry.displayName = details.displayName;
		if (details.description) entry.description = details.description;
		if (details.modelName) entry.modelName = details.modelName;
		if (typeof details.toolUses === "number") entry.toolUses = details.toolUses;
		if (details.tokens) entry.tokens = details.tokens;
		if (details.turnBudget) entry.turnBudget = details.turnBudget;
		if (details.activity) entry.activity = details.activity;
		if (details.agentId) entry.agentId = details.agentId;
		this.refreshLiveUI();
	}

	onToolExecutionEnd(
		toolCallId: string,
		isError = false,
		details?: AgentToolDetailsLike,
	): void {
		const entry = this.activeForegroundCalls.get(toolCallId);
		if (!entry) return;
		this.activeForegroundCalls.delete(toolCallId);
		// Foreground calls linger cleanly in the 1-line status bar until the next turn_start,
		// unless already tracked by SubagentsService (deduplicated in listSnapshots).
		if (!entry.isBackground && details?.status !== "background") {
			entry.completedAt = Date.now();
			entry.status = isError || details?.status === "error" ? "error" : "completed";
			if (details?.agentId) entry.agentId = details.agentId;
			if (typeof details?.toolUses === "number") entry.toolUses = details.toolUses;
			if (details?.tokens) entry.tokens = details.tokens;
			this.settledForegroundCalls.set(toolCallId, entry);
			this.finishedTurnAge.set(entry.agentId ?? `call:${toolCallId}`, 0);
		}
		this.refreshLiveUI();
	}

	onSubagentEvent(channel: string, payload: unknown): void {
		if (payload && typeof payload === "object") {
			const p = payload as {
				id?: unknown;
				message?: unknown;
				status?: unknown;
				result?: unknown;
				error?: unknown;
				toolUses?: unknown;
				turnBudget?: unknown;
			};
			if (typeof p.id === "string") {
				if (channel === "subagents:started" || channel === "subagents:resuming") {
					this.finishedTurnAge.delete(p.id);
					this.eventStatusByAgentId.delete(p.id);
				}
				if (channel === "subagents:update" && typeof p.message === "string") {
					this.latestUpdatesByAgentId.set(p.id, cleanSingleLine(p.message, 120));
				}
				if (
					channel === "subagents:completed" ||
					channel === "subagents:failed" ||
					channel === "subagents:resumed"
				) {
					const status =
						typeof p.status === "string" && p.status
							? p.status
							: channel === "subagents:failed"
								? "error"
								: "completed";
					const turnBudget =
						p.turnBudget && typeof p.turnBudget === "object"
							? (p.turnBudget as SubagentTurnBudget)
							: undefined;
					this.eventStatusByAgentId.set(p.id, {
						status,
						result: typeof p.result === "string" ? p.result : undefined,
						error: typeof p.error === "string" ? p.error : undefined,
						completedAt: Date.now(),
						toolUses: typeof p.toolUses === "number" ? p.toolUses : undefined,
						turnBudget,
					});
				}
			}
		}
		this.notifyCards();
		// Defer to a microtask so our replacement runs strictly AFTER `@gotgenes/pi-subagents`'s
		// synchronous `AgentWidget.update()` registers `"agents"`.
		this.scheduleRefresh();
	}

	getLatestUpdate(agentId: string | undefined): string | undefined {
		if (!agentId) return undefined;
		return this.latestUpdatesByAgentId.get(agentId);
	}

	getEventStatus(agentId: string | undefined):
		| {
				status: string;
				result?: string;
				error?: string;
				completedAt: number;
				toolUses?: number;
				turnBudget?: SubagentTurnBudget;
		  }
		| undefined {
		if (!agentId) return undefined;
		return this.eventStatusByAgentId.get(agentId);
	}

	private shouldShowFinished(key: string, status: string): boolean {
		const age = this.finishedTurnAge.get(key) ?? 0;
		const maxAge =
			status === "error" || status === "aborted" || status === "stopped"
				? ERROR_LINGER_TURNS
				: COMPLETE_LINGER_TURNS;
		return age < maxAge;
	}

	private seedFinishedAges(snapshots: readonly LiveSubagentSnapshot[]): void {
		for (const s of snapshots) {
			const ageKey = s.id ?? s.key;
			if (s.completedAt && !this.finishedTurnAge.has(ageKey)) {
				this.finishedTurnAge.set(ageKey, 0);
			}
		}
	}

	listSnapshots(): LiveSubagentSnapshot[] {
		const svc = getSubagentsService();
		const records = svc ? svc.listAgents() : [];
		const worktreeSet = loadWorktreeAgents(this.agentDir, this.activeCtx?.cwd);
		const snapshots: LiveSubagentSnapshot[] = [];
		const matchedActiveCallIds = new Set<string>();
		const matchedSettledCallIds = new Set<string>();

		for (const rec of records) {
			const meta = this.resolveConfiguredMeta(rec.type);
			let matchedCall: ActiveToolCallEntry | undefined;
			for (const call of this.activeForegroundCalls.values()) {
				if (matchedActiveCallIds.has(call.toolCallId)) continue;
				if (call.agentId && call.agentId === rec.id) {
					matchedCall = call;
					break;
				}
				if (
					!rec.isBackground &&
					(rec.status === "running" || rec.status === "queued") &&
					call.type.toLowerCase() === rec.type.toLowerCase() &&
					call.description === rec.description
				) {
					matchedCall = call;
					break;
				}
			}
			if (matchedCall) matchedActiveCallIds.add(matchedCall.toolCallId);

			for (const call of this.settledForegroundCalls.values()) {
				if (matchedSettledCallIds.has(call.toolCallId)) continue;
				if (
					(call.agentId && call.agentId === rec.id) ||
					(!rec.isBackground &&
						call.type.toLowerCase() === rec.type.toLowerCase() &&
						call.description === rec.description)
				) {
					matchedSettledCallIds.add(call.toolCallId);
					break;
				}
			}

			const tail =
				rec.status === "running" ? readTranscriptTailPreview(rec.outputFile) : undefined;
			const tokens = matchedCall?.tokens || formatTokenCount(rec.lifetimeUsage);

			snapshots.push({
				key: rec.id,
				id: rec.id,
				toolCallId: matchedCall?.toolCallId,
				type: sanitizeSingleLine(rec.type),
				displayName: sanitizeSingleLine(matchedCall?.displayName ?? meta.displayName) || "Subagent",
				description: sanitizeSingleLine(rec.description || matchedCall?.description || ""),
				prompt: matchedCall?.prompt ? sanitizeSingleLine(matchedCall.prompt) : undefined,
				status: rec.status,
				isBackground: rec.isBackground,
				worktree: worktreeSet.has(rec.type),
				modelName: matchedCall?.modelName ? sanitizeSingleLine(matchedCall.modelName) : meta.model,
				thinking: matchedCall?.thinking ? sanitizeSingleLine(matchedCall.thinking) : meta.thinking,
				toolUses: Math.max(rec.toolUses, matchedCall?.toolUses ?? 0),
				tokens: tokens || undefined,
				turnBudget: rec.turnBudget ?? matchedCall?.turnBudget,
				startedAt: rec.startedAt || matchedCall?.startedAt || Date.now(),
				completedAt: rec.completedAt,
				activity: matchedCall?.activity
					? sanitizeSingleLine(matchedCall.activity)
					: tail?.latestText,
				latestTool: tail?.latestTool,
				latestUpdate: this.latestUpdatesByAgentId.get(rec.id),
				outputPreview: rec.result
					? sanitizeTerminalText(rec.result)
							.split(/\r?\n/)
							.map((l) => l.trimEnd())
							.filter((l) => l.length > 0)
							.slice(0, 6)
					: undefined,
				error: rec.error ? sanitizeTerminalText(rec.error) : undefined,
				outputFile: rec.outputFile,
			});
		}

		for (const call of this.activeForegroundCalls.values()) {
			if (matchedActiveCallIds.has(call.toolCallId)) continue;
			snapshots.unshift({
				key: `call:${call.toolCallId}`,
				toolCallId: call.toolCallId,
				type: sanitizeSingleLine(call.type),
				displayName: sanitizeSingleLine(call.displayName) || "Subagent",
				description: sanitizeSingleLine(call.description),
				prompt: call.prompt ? sanitizeSingleLine(call.prompt) : undefined,
				status: "running",
				isBackground: call.isBackground,
				worktree: call.worktree,
				modelName: call.modelName ? sanitizeSingleLine(call.modelName) : undefined,
				thinking: call.thinking ? sanitizeSingleLine(call.thinking) : undefined,
				toolUses: call.toolUses,
				tokens: call.tokens,
				turnBudget: call.turnBudget,
				startedAt: call.startedAt,
				activity: call.activity ? sanitizeSingleLine(call.activity) : undefined,
			});
		}

		for (const call of this.settledForegroundCalls.values()) {
			if (matchedSettledCallIds.has(call.toolCallId)) continue;
			snapshots.push({
				key: `call:${call.toolCallId}`,
				id: call.agentId,
				toolCallId: call.toolCallId,
				type: sanitizeSingleLine(call.type),
				displayName: sanitizeSingleLine(call.displayName) || "Subagent",
				description: sanitizeSingleLine(call.description),
				prompt: call.prompt ? sanitizeSingleLine(call.prompt) : undefined,
				status: call.status,
				isBackground: false,
				worktree: call.worktree,
				modelName: call.modelName ? sanitizeSingleLine(call.modelName) : undefined,
				thinking: call.thinking ? sanitizeSingleLine(call.thinking) : undefined,
				toolUses: call.toolUses,
				tokens: call.tokens,
				turnBudget: call.turnBudget,
				startedAt: call.startedAt,
				completedAt: call.completedAt,
			});
		}

		return snapshots;
	}

	findMatchingRecord(
		agentId: string | undefined,
		type: string | undefined,
		description: string | undefined,
		preferActive: boolean,
	): SubagentServiceRecord | undefined {
		const svc = getSubagentsService();
		if (!svc) return undefined;
		if (agentId) return svc.getRecord(agentId);
		if (!type) return undefined;
		const lower = type.toLowerCase();
		const records = svc.listAgents();
		return records.find((r) => {
			if (preferActive && r.status !== "running" && r.status !== "queued") return false;
			if (r.type.toLowerCase() !== lower) return false;
			if (description && r.description !== description) return false;
			return true;
		});
	}

	private formatFooterStatus(snapshots: readonly LiveSubagentSnapshot[], theme: Theme): string | undefined {
		const running = snapshots.filter((s) => s.status === "running");
		const queued = snapshots.filter((s) => s.status === "queued");
		if (running.length === 0 && queued.length === 0) return undefined;

		const frame = SPINNER_FRAMES[this.spinnerFrame % SPINNER_FRAMES.length];
		if (running.length === 1 && queued.length === 0) {
			const item = running[0];
			const parts = [item.displayName];
			if (item.toolUses > 0) parts.push(`${item.toolUses} tools`);
			parts.push(formatDuration(Date.now() - item.startedAt));
			return theme.fg("accent", `${frame} ${parts.join(" · ")}`);
		}

		const bits: string[] = [];
		if (running.length > 0) {
			const names = [...new Set(running.map((r) => r.displayName))].slice(0, 2).join(", ");
			bits.push(`${running.length} subagent${running.length > 1 ? "s" : ""} (${names})`);
		}
		if (queued.length > 0) {
			bits.push(`${queued.length} queued`);
		}
		return theme.fg("accent", `${frame} ${bits.join(" · ")}`);
	}

	/**
	 * Select which snapshots feed the strictly 1-line above-editor `"agents"` bar:
	 * - Background agents: always shown when active or recently finished (lingers 1 turn).
	 * - Foreground agents: shown when `dockBar` is true (active + recently finished lingering 1 turn).
	 */
	private selectWidgetSnapshots(snapshots: readonly LiveSubagentSnapshot[], cfg: SubagentControlsConfig): {
		running: LiveSubagentSnapshot[];
		queued: LiveSubagentSnapshot[];
		finished: LiveSubagentSnapshot[];
	} {
		const visible = snapshots.filter((s) => {
			if (!s.isBackground && !cfg.dockBar) return false;
			if (s.status === "running" || s.status === "queued") return true;
			const ageKey = s.id ?? s.key;
			return Boolean(s.completedAt && this.shouldShowFinished(ageKey, s.status));
		});
		return {
			running: visible.filter((s) => s.status === "running"),
			queued: visible.filter((s) => s.status === "queued"),
			finished: visible.filter((s) => s.status !== "running" && s.status !== "queued"),
		};
	}

	private shortAgentBadge(item: LiveSubagentSnapshot): string {
		const desc = item.description ? cleanSingleLine(item.description, 18) : "";
		return desc ? `${item.displayName}·${desc}` : item.displayName;
	}

	/**
	 * Strictly 1-line split status strip above BoxedEditor, matching the Guardian entry's thin
	 * `│` accent rail and GitHub Dark typography (no filled OpenCode-style card background).
	 */
	renderAgentsWidgetLines(width: number, theme: Theme): string[] {
		const cfg = this.getConfig();
		if (!cfg.livePreview) return [];

		const snapshots = this.listSnapshots();
		this.seedFinishedAges(snapshots);
		const { running, queued, finished } = this.selectWidgetSnapshots(snapshots, cfg);
		if (running.length === 0 && queued.length === 0 && finished.length === 0) return [];

		const safeW = Math.max(1, width);
		const margin = safeW >= 30 ? " " : "";
		const barWidth = Math.max(1, safeW - margin.length * 2);
		const innerWidth = Math.max(1, barWidth - 2); // "│ " + content
		const spinner = SPINNER_FRAMES[this.spinnerFrame % SPINNER_FRAMES.length];

		let railColor: ThemeColor = "accent";
		let left: string;
		const rightParts: string[] = [];

		if (running.length === 1 && queued.length === 0 && finished.length === 0) {
			const item = running[0];
			const tail = item.outputFile ? readTranscriptTailPreview(item.outputFile) : undefined;
			const action = tail?.latestTool || item.latestTool || item.latestUpdate || item.activity || "thinking…";
			const descBit = item.description ? ` ${theme.fg("text", cleanSingleLine(item.description, 26))}` : "";
			left =
				`${theme.fg("accent", spinner)} ${theme.bold(theme.fg(roleColor(item.type), item.displayName))}` +
				`${descBit}${theme.fg("dim", "  ▸ ")}${theme.fg("muted", cleanSingleLine(action, 38))}`;

			rightParts.push("1 运行");
			if (item.tokens) rightParts.push(item.tokens);
			rightParts.push(formatDuration(Date.now() - item.startedAt));
		} else if (running.length > 0) {
			const primary = running[0];
			const tail = primary.outputFile ? readTranscriptTailPreview(primary.outputFile) : undefined;
			const action = tail?.latestTool || primary.latestTool || primary.latestUpdate || primary.activity || "thinking…";
			const segments: string[] = [
				`${theme.fg("accent", spinner)} ${theme.bold(theme.fg(roleColor(primary.type), this.shortAgentBadge(primary)))}` +
					`${theme.fg("dim", " ▸ ")}${theme.fg("muted", cleanSingleLine(action, 24))}`,
			];

			if (running.length > 1) {
				segments.push(
					`${theme.fg("accent", spinner)} ${theme.fg("text", this.shortAgentBadge(running[1]))}`,
				);
			} else if (finished.length > 0) {
				const done = finished[0];
				const doneIcon =
					done.status === "completed"
						? theme.fg("success", "✔")
						: done.status === "error"
							? theme.fg("error", "✘")
							: theme.fg("warning", "⚠");
				segments.push(`${doneIcon} ${theme.fg("dim", this.shortAgentBadge(done))}`);
			}
			left = segments.join(theme.fg("border", "  │  "));

			rightParts.push(`${running.length} 运行`);
			if (queued.length > 0) rightParts.push(`${queued.length} 排队`);
			if (finished.length > 0) rightParts.push(`${finished.length} 完成`);
			const maxElapsed = Math.max(...running.map((r) => Date.now() - r.startedAt));
			rightParts.push(formatDuration(maxElapsed));
		} else if (queued.length > 0) {
			railColor = "muted";
			left = `${theme.fg("muted", "◌")} ${theme.fg("muted", `${queued.length} 个子代理排队中…`)}`;
			rightParts.push(`${queued.length} 排队`);
			if (finished.length > 0) rightParts.push(`${finished.length} 完成`);
		} else {
			const hasError = finished.some((f) => f.status === "error");
			const hasWarn = finished.some((f) => f.status === "aborted" || f.status === "stopped");
			railColor = hasError ? "error" : hasWarn ? "warning" : "success";
			const icon = hasError
				? theme.fg("error", "✘")
				: hasWarn
					? theme.fg("warning", "⚠")
					: theme.fg("success", "✔");
			const label = hasError ? "子代理异常" : hasWarn ? "子代理已中止" : "子代理已完成";
			const names = finished
				.slice(0, 3)
				.map((f) => this.shortAgentBadge(f))
				.join(" · ");
			const more = finished.length > 3 ? ` +${finished.length - 3}` : "";
			left = `${icon} ${theme.bold(theme.fg(railColor, label))}  ${theme.fg("muted", `${names}${more}`)}`;

			rightParts.push(`${finished.length} 完成`);
			const maxDur = Math.max(...finished.map((f) => (f.completedAt ?? Date.now()) - f.startedAt));
			rightParts.push(formatDuration(maxDur));
		}

		const right = rightParts.length > 0 ? theme.fg("dim", rightParts.join(" · ")) : "";
		const content = renderSplitRow(left, right, innerWidth);
		const bar = truncateToWidth(`${theme.fg(railColor, "│")} ${content}`, barWidth, "…");
		return [`${margin}${bar}${margin}`];
	}

	private stopWidgetTimer(): void {
		if (this.widgetTimer) {
			clearInterval(this.widgetTimer);
			this.widgetTimer = undefined;
		}
	}

	private clearWidgetAndStatus(): void {
		if (this.activeCtx?.mode === "tui" && this.activeCtx.hasUI) {
			if (this.widgetRegistered) {
				this.selfUpdatingWidget = true;
				try {
					this.activeCtx.ui.setWidget(AGENTS_WIDGET_KEY, undefined);
				} finally {
					this.selfUpdatingWidget = false;
				}
			}
			if (this.lastStatusText !== undefined) {
				this.activeCtx.ui.setStatus(STATUS_KEY, undefined);
			}
		}
		this.widgetRegistered = false;
		this.widgetNeedsRemount = false;
		this.widgetTui = undefined;
		this.lastStatusText = undefined;
	}

	refreshLiveUI(): void {
		const ctx = this.activeCtx;
		if (!ctx || ctx.mode !== "tui" || !ctx.hasUI) {
			this.stopWidgetTimer();
			return;
		}

		const cfg = this.getConfig();
		const snapshots = this.listSnapshots();
		this.seedFinishedAges(snapshots);
		const anyActive = snapshots.some((s) => s.status === "running" || s.status === "queued");
		const selected = this.selectWidgetSnapshots(snapshots, cfg);
		const shouldShowWidget =
			cfg.livePreview &&
			(selected.running.length > 0 || selected.queued.length > 0 || selected.finished.length > 0);

		for (const [key] of this.finishedTurnAge) {
			if (!snapshots.some((s) => (s.id ?? s.key) === key)) this.finishedTurnAge.delete(key);
		}

		// Update footer status (tracks BOTH foreground and background subagents)
		const nextStatus = anyActive ? this.formatFooterStatus(snapshots, ctx.ui.theme) : undefined;
		if (nextStatus !== this.lastStatusText) {
			ctx.ui.setStatus(STATUS_KEY, nextStatus);
			this.lastStatusText = nextStatus;
		}

		// Mount or update the strictly 1-line `"agents"` status bar above the editor
		if (shouldShowWidget) {
			if (!this.widgetRegistered || this.widgetNeedsRemount) {
				this.selfUpdatingWidget = true;
				try {
					ctx.ui.setWidget(
						AGENTS_WIDGET_KEY,
						(tui, theme) => {
							this.widgetTui = tui;
							const comp: Component & { dispose?: () => void } = {
								render: (width: number) => this.renderAgentsWidgetLines(width, theme),
								invalidate: () => {
									// Theme changed: rebuild the factory so it captures the fresh theme.
									this.widgetNeedsRemount = true;
									this.scheduleRefresh();
								},
								dispose: () => {
									// If `@gotgenes/pi-subagents` overwrote `"agents"`, reclaim it on the next microtask.
									if (!this.selfUpdatingWidget) {
										this.widgetRegistered = false;
										this.widgetTui = undefined;
										this.scheduleRefresh();
									}
								},
							};
							return comp;
						},
						{ placement: "aboveEditor" },
					);
					this.widgetRegistered = true;
					this.widgetNeedsRemount = false;
				} finally {
					this.selfUpdatingWidget = false;
				}
			} else {
				this.widgetTui?.requestRender();
			}
		} else if (this.widgetRegistered) {
			this.selfUpdatingWidget = true;
			try {
				ctx.ui.setWidget(AGENTS_WIDGET_KEY, undefined);
			} finally {
				this.selfUpdatingWidget = false;
			}
			this.widgetRegistered = false;
			this.widgetNeedsRemount = false;
			this.widgetTui = undefined;
		}

		if (anyActive) {
			if (!this.widgetTimer) {
				this.widgetTimer = setInterval(() => {
					this.spinnerFrame += 1;
					this.refreshLiveUI();
				}, WIDGET_TICK_MS);
				this.widgetTimer.unref?.();
			}
		} else {
			this.stopWidgetTimer();
		}
	}
}

interface CardView {
	args: Record<string, unknown>;
	isPartial: boolean;
	isError: boolean;
	expanded: boolean;
	executionStarted: boolean;
	durationMs: number | undefined;
	outputPad: number;
	expandHint: string;
}

interface CardRowState {
	view?: CardView;
	result?: {
		content: ReadonlyArray<{ type: string; text?: string }>;
		details?: AgentToolDetailsLike;
	};
	startedAt?: number;
	endedAt?: number;
	interval?: ReturnType<typeof setInterval>;
	lastRenderAt?: number;
	invalidate?: () => void;
	unsubscribeEvents?: () => void;
	version?: number;
}

function stopCardTimer(state: CardRowState): void {
	if (state.interval) {
		clearInterval(state.interval);
		state.interval = undefined;
	}
	if (state.unsubscribeEvents) {
		state.unsubscribeEvents();
		state.unsubscribeEvents = undefined;
	}
}

/**
 * Inline `subagent` tool entry matching the Guardian decision entry visual language:
 * a compact chevron header (`▸ ✔ 完成 [reviewer·bg] ...`) plus thin `│` accent detail lines.
 * No filled card background or box borders.
 */
class SubagentTimelineView implements Component {
	private readonly state: CardRowState;
	private theme: Theme;
	private readonly controller: SubagentPreviewController;
	private readonly getConfig: () => SubagentControlsConfig;
	private localExpanded: boolean | undefined;
	private lastGlobalExpanded: boolean | undefined;

	constructor(
		state: CardRowState,
		theme: Theme,
		controller: SubagentPreviewController,
		getConfig: () => SubagentControlsConfig,
	) {
		this.state = state;
		this.theme = theme;
		this.controller = controller;
		this.getConfig = getConfig;
	}

	invalidate(): void {
		// Live state is computed fresh on render so background polling stays in sync.
	}

	updateTheme(theme: Theme): void {
		this.theme = theme;
	}

	handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
		if (event.type !== "click" || event.button !== "left") return undefined;
		const globalExpanded = this.state.view?.expanded ?? false;
		const current = this.localExpanded ?? globalExpanded;
		this.localExpanded = !current;
		this.state.invalidate?.();
		return { handled: true };
	}

	private isExpanded(): boolean {
		const globalExpanded = this.state.view?.expanded ?? false;
		if (this.lastGlobalExpanded !== undefined && this.lastGlobalExpanded !== globalExpanded) {
			this.localExpanded = undefined;
		}
		this.lastGlobalExpanded = globalExpanded;
		return this.localExpanded ?? globalExpanded;
	}

	private resolveLiveState(): {
		phase: RunPhase;
		displayName: string;
		subagentType: string;
		description: string;
		prompt: string;
		isBackground: boolean;
		worktree: boolean;
		modelName?: string;
		thinking?: string;
		turnBudget?: SubagentTurnBudget;
		toolUses: number;
		tokens?: string;
		elapsedMs?: number;
		activity?: string;
		steps: TimelineToolStep[];
		latestUpdate?: string;
		agentId?: string;
		outputFile?: string;
		resultBody: string;
		errorText?: string;
		wrappedUp: boolean;
	} {
		const view = this.state.view!;
		const args = view.args;
		const details = this.state.result?.details;
		const rawType =
			(typeof details?.subagentType === "string" && details.subagentType) ||
			(typeof args.subagent_type === "string" && args.subagent_type) ||
			"general-purpose";
		const configured = this.controller.resolveConfiguredMeta(rawType);
		const displayName = details?.displayName || configured.displayName;
		const description =
			details?.description || (typeof args.description === "string" ? args.description : "");
		const prompt = typeof args.prompt === "string" ? args.prompt : "";
		const isBackground =
			details?.status === "background" ||
			(typeof args.run_in_background === "boolean"
				? args.run_in_background
				: Boolean(configured.runInBackground));

		const record = this.controller.findMatchingRecord(
			details?.agentId,
			rawType,
			description,
			!details?.agentId,
		);
		const eventStatus = this.controller.getEventStatus(record?.id ?? details?.agentId);

		const effectiveStatus = record?.status ?? eventStatus?.status ?? details?.status;
		const wrappedUp =
			(record?.turnBudget?.phase === "warned" ||
				eventStatus?.turnBudget?.phase === "warned" ||
				details?.turnBudget?.phase === "warned") &&
			effectiveStatus === "completed";

		let phase: RunPhase;
		if (view.isError || effectiveStatus === "error") phase = "error";
		else if (effectiveStatus === "aborted" || effectiveStatus === "stopped" || wrappedUp) phase = "warning";
		else if (effectiveStatus === "completed") phase = "success";
		else if (effectiveStatus === "queued") phase = "queued";
		else if (effectiveStatus === "running" || effectiveStatus === "background" || view.executionStarted) {
			phase = "running";
		} else {
			phase = "pending";
		}

		const shouldAnimate = phase === "running" || phase === "queued";
		if (!shouldAnimate && this.state.interval) {
			stopCardTimer(this.state);
		}

		const tail = record?.outputFile ? readTranscriptTailPreview(record.outputFile) : undefined;
		const steps = (tail?.steps ?? []).map((step) =>
			phase === "running" || phase === "queued"
				? step
				: step.status === "running"
					? { ...step, status: phase === "error" ? ("error" as const) : ("done" as const) }
					: step,
		);

		const agentId = record?.id ?? details?.agentId;
		const modelName =
			details?.modelName ||
			(typeof args.model === "string" && args.model.trim() ? args.model.trim() : configured.model);
		const thinkingFromTag = details?.tags
			?.find((t) => typeof t === "string" && t.startsWith("thinking:"))
			?.slice("thinking:".length)
			.trim();
		const thinking =
			thinkingFromTag ||
			(typeof args.thinking === "string" && args.thinking.trim() ? args.thinking.trim() : configured.thinking);

		const toolUses = Math.max(
			record?.toolUses ?? 0,
			eventStatus?.toolUses ?? 0,
			details?.toolUses ?? 0,
			steps.length,
		);
		const tokens = details?.tokens || formatTokenCount(record?.lifetimeUsage) || undefined;
		const turnBudget = record?.turnBudget ?? eventStatus?.turnBudget ?? details?.turnBudget;

		const startedAt = record?.startedAt ?? this.state.startedAt;
		const completedAt = record?.completedAt ?? eventStatus?.completedAt ?? this.state.endedAt;
		let elapsedMs: number | undefined;
		if (record) {
			elapsedMs = (record.completedAt ?? Date.now()) - record.startedAt;
		} else if (!view.isPartial && eventStatus?.completedAt && startedAt !== undefined) {
			elapsedMs = eventStatus.completedAt - startedAt;
		} else if (!view.isPartial && details?.durationMs && details.durationMs > 0) {
			elapsedMs = details.durationMs;
		} else if (!view.isPartial && view.durationMs !== undefined) {
			elapsedMs = view.durationMs;
		} else if (startedAt !== undefined) {
			elapsedMs = (completedAt ?? Date.now()) - startedAt;
		}

		const rawResultText = extractResultText(this.state.result?.content);
		const resultBody =
			record?.result?.trim() ||
			eventStatus?.result?.trim() ||
			(details?.status !== "background" && !view.isPartial ? extractBodyFromToolResultText(rawResultText) : "");

		const activity =
			phase === "queued"
				? "排队等待并发槽位…"
				: phase === "pending"
					? "准备派发子代理…"
					: details?.activity || tail?.latestText || (phase === "running" ? "thinking…" : undefined);

		return {
			phase,
			displayName: sanitizeSingleLine(displayName) || "Subagent",
			subagentType: sanitizeSingleLine(rawType) || "general-purpose",
			description: sanitizeSingleLine(description),
			prompt: sanitizeSingleLine(prompt),
			isBackground,
			worktree: configured.worktree,
			modelName: modelName ? sanitizeSingleLine(modelName) : undefined,
			thinking: thinking ? sanitizeSingleLine(thinking) : undefined,
			turnBudget,
			toolUses,
			tokens,
			elapsedMs,
			activity: activity ? sanitizeSingleLine(activity) : undefined,
			steps,
			latestUpdate: this.controller.getLatestUpdate(agentId),
			agentId: agentId ? sanitizeSingleLine(agentId) : undefined,
			outputFile: record?.outputFile,
			resultBody: sanitizeTerminalText(resultBody).replace(/\r\n?/g, "\n"),
			errorText:
				record?.error || eventStatus?.error || details?.error
					? sanitizeTerminalText(record?.error ?? eventStatus?.error ?? details?.error ?? "").replace(
							/\r\n?/g,
							"\n",
						)
					: undefined,
			wrappedUp,
		};
	}

	render(width: number): string[] {
		const view = this.state.view;
		if (!view || width < 16) return [];
		this.state.lastRenderAt = Date.now();

		const info = this.resolveLiveState();
		const cfg = this.getConfig();
		const theme = this.theme;
		const expanded = this.isExpanded();

		const padCount = Math.max(0, Math.min(view.outputPad, Math.floor((width - 10) / 2)));
		const margin = " ".repeat(padCount);
		const contentWidth = Math.max(10, width - padCount);
		const railColor = phaseRailColor(info.phase);
		const detailPrefix = `   ${theme.fg(railColor, "│")} `;
		const detailWidth = Math.max(8, contentWidth - 5);
		const pushRow = (rows: string[], content: string) => {
			rows.push(`${margin}${detailPrefix}${truncateToWidth(content, detailWidth, "…")}`);
		};

		const frameIdx =
			info.phase === "running"
				? Math.floor(Date.now() / CARD_TICK_MS) % SPINNER_FRAMES.length
				: 0;
		const spinner = SPINNER_FRAMES[frameIdx];

		const headIcon =
			info.phase === "running"
				? theme.fg("accent", spinner)
				: info.phase === "queued" || info.phase === "pending"
					? theme.fg("muted", "◌")
					: info.phase === "error"
						? theme.fg("error", "✘")
						: info.phase === "warning"
							? theme.fg("warning", "⚠")
							: theme.fg("success", "✔");

		const phaseLabel =
			info.phase === "running"
				? "运行中"
				: info.phase === "queued"
					? "排队"
					: info.phase === "pending"
						? "准备"
						: info.phase === "error"
							? "失败"
							: info.phase === "warning"
								? "已中止"
								: "完成";

		const flags: string[] = [];
		if (info.isBackground) flags.push("bg");
		if (info.worktree) flags.push("wt");
		const roleText =
			theme.fg(roleColor(info.subagentType), info.displayName) +
			(flags.length > 0 ? theme.fg("dim", `·${flags.join("·")}`) : "");
		const chevron = theme.fg("dim", expanded ? "▾" : "▸");
		const statusBadge = theme.bold(theme.fg(railColor, `${headIcon} ${phaseLabel}`));
		const titleLeft =
			` ${chevron} ${statusBadge} ${theme.fg("dim", "[")}${roleText}${theme.fg("dim", "]")}` +
			(info.description ? ` ${theme.fg("text", info.description)}` : "");

		const rightMetaParts: string[] = [];
		const isSettled = info.phase === "success" || info.phase === "warning" || info.phase === "error";
		const shortModel = shortModelLabel(info.modelName);
		if (shortModel) rightMetaParts.push(shortModel);
		if (!isSettled && info.thinking) rightMetaParts.push(info.thinking);
		if (!isSettled && info.turnBudget) rightMetaParts.push(formatTurnBudget(info.turnBudget));
		if (isSettled && info.toolUses > 0) rightMetaParts.push(`${info.toolUses} tool${info.toolUses === 1 ? "" : "s"}`);
		if (info.tokens) rightMetaParts.push(info.tokens);
		if (info.elapsedMs !== undefined) rightMetaParts.push(formatDuration(info.elapsedMs));
		const rightMeta = rightMetaParts.length > 0 ? theme.fg("dim", rightMetaParts.join(" · ")) : "";

		const rows: string[] = [];
		rows.push(`${margin}${truncateToWidth(renderSplitRow(titleLeft, rightMeta, contentWidth), contentWidth, "…")}`);

		// Minimal 2-line style (when user explicitly selects `minimal`)
		if (cfg.previewStyle === "minimal" && !expanded) {
			if (!isSettled) {
				const latestStep = info.steps.at(-1);
				const liveLine = latestStep
					? `${latestStep.name}${latestStep.target ? ` ${latestStep.target}` : ""}`
					: (info.activity ?? "thinking…");
				pushRow(rows, truncateToWidth(`${theme.fg("muted", liveLine)}`, detailWidth, "…"));
			} else if (info.errorText) {
				pushRow(rows, truncateToWidth(`${theme.fg("error", cleanSingleLine(info.errorText, 90))}`, detailWidth, "…"));
			} else {
				const summary = info.resultBody
					? cleanSingleLine(info.resultBody, 84)
					: info.wrappedUp
						? "已触及轮数上限并收尾"
						: info.phase === "warning"
							? "已中止"
							: "已完成";
				pushRow(
					rows,
					renderSplitRow(
						`  ${theme.fg("muted", summary)}`,
						theme.fg("dim", view.expandHint),
						detailWidth,
					),
				);
			}
			return rows;
		}

		// Task prompt context line (clean muted subtitle)
		const promptLine = info.prompt ? cleanSingleLine(info.prompt, 96) : "";
		if (promptLine && promptLine !== info.description.trim()) {
			pushRow(rows, truncateToWidth(`${theme.fg("muted", promptLine)}`, detailWidth, "…"));
		}

		if (!isSettled) {
			const maxSteps = expanded ? TIMELINE_EXPANDED_TOOLS : TIMELINE_RUNNING_TOOLS;
			const visibleSteps = info.steps.slice(-maxSteps);
			if (info.steps.length > visibleSteps.length) {
				pushRow(
					rows,
					theme.fg("dim", `  … ${info.steps.length - visibleSteps.length} earlier steps`),
				);
			}
			for (const step of visibleSteps) {
				pushRow(rows, renderStepContent(step, spinner, detailWidth, theme));
			}

			const hasRunningStep = visibleSteps.some((s) => s.status === "running");
			const showActivity =
				info.activity &&
				(!hasRunningStep || !/^(?:reading|searching|running command|finding files|listing|editing|writing)/.test(info.activity));
			if (showActivity || visibleSteps.length === 0) {
				const liveMsg = info.activity || "thinking…";
				pushRow(
					rows,
					truncateToWidth(`${theme.fg("dim", "·")} ${theme.fg("muted", liveMsg)}`, detailWidth, "…"),
				);
			}
			if (info.latestUpdate) {
				pushRow(
					rows,
					truncateToWidth(`${theme.fg("accent", "✦")} ${theme.fg("text", info.latestUpdate)}`, detailWidth, "…"),
				);
			}
			return rows;
		}

		// Settled state (collapsed): keep recent 3 tool steps + subtle hairline + 2~3 line conclusion
		if (!expanded) {
			const settledSteps = info.steps.slice(-TIMELINE_SETTLED_TOOLS);
			if (info.steps.length > settledSteps.length) {
				pushRow(
					rows,
					theme.fg("dim", `  … ${info.steps.length - settledSteps.length} earlier steps`),
				);
			}
			for (const step of settledSteps) {
				pushRow(rows, renderStepContent(step, spinner, detailWidth, theme));
			}

			const hasBody = Boolean(info.errorText || info.resultBody);
			if (settledSteps.length > 0 && hasBody) {
				const ruleLen = Math.max(8, detailWidth - 2);
				pushRow(rows, `  ${theme.fg("borderMuted", "─".repeat(ruleLen))}`);
			}

			if (info.errorText) {
				const errLines = info.errorText
					.replace(/\r\n?/g, "\n")
					.split("\n")
					.map((l) => l.trim())
					.filter((l) => l.length > 0)
					.slice(0, RESULT_SETTLED_PREVIEW_LINES);
				for (const line of errLines) {
					pushRow(rows, truncateToWidth(`${theme.fg("error", line)}`, detailWidth, "…"));
				}
			} else if (info.resultBody) {
				const bodyLines = info.resultBody
					.replace(/\r\n?/g, "\n")
					.split("\n")
					.map((l) => l.trimEnd())
					.filter((l) => l.trim().length > 0);
				const preview = bodyLines.slice(0, RESULT_SETTLED_PREVIEW_LINES);
				const hasMore = bodyLines.length > preview.length || info.steps.length > settledSteps.length;
				preview.forEach((line, idx) => {
					const isLast = idx === preview.length - 1;
					const textLine = `${theme.fg("toolOutput", line.trim())}`;
					if (isLast && hasMore) {
						pushRow(rows, renderSplitRow(textLine, theme.fg("dim", view.expandHint), detailWidth));
					} else {
						pushRow(rows, truncateToWidth(textLine, detailWidth, "…"));
					}
				});
				if (preview.length === 0) {
					pushRow(rows, `${theme.fg("dim", "已完成")}`);
				}
			} else {
				const fallback = info.wrappedUp
					? "已触及轮数上限并收尾"
					: info.phase === "warning"
						? "已中止"
						: "已完成";
				pushRow(rows, `${theme.fg("dim", fallback)}`);
			}
			return rows;
		}

		// Expanded view: full meta + tool trace + full conclusion
		const detailMeta = [
			info.modelName,
			info.thinking ? `thinking: ${info.thinking}` : "",
			formatTurnBudget(info.turnBudget),
			info.agentId ? `id:${info.agentId.slice(0, 8)}` : "",
		].filter(Boolean);
		if (detailMeta.length > 0) {
			pushRow(rows, theme.fg("dim", detailMeta.join(" · ")));
		}
		if (info.steps.length > 0) {
			for (const step of info.steps.slice(-TIMELINE_EXPANDED_TOOLS)) {
				pushRow(rows, renderStepContent(step, spinner, detailWidth, theme));
			}
		}
		if (info.errorText || info.resultBody) {
			const ruleLen = Math.max(8, detailWidth - 2);
			pushRow(rows, `  ${theme.fg("borderMuted", "─".repeat(ruleLen))}`);
		}
		if (info.errorText) {
			for (const line of wrapPlainText(info.errorText, Math.max(10, detailWidth - 2)).slice(0, 14)) {
				pushRow(rows, `${theme.fg("error", line)}`);
			}
		} else if (info.resultBody) {
			const rawLines = info.resultBody.replace(/\r\n?/g, "\n").split("\n");
			for (const line of rawLines.slice(0, RESULT_EXPANDED_LINES)) {
				for (const wrapped of wrapPlainText(line, Math.max(10, detailWidth - 2))) {
					pushRow(rows, `${theme.fg("toolOutput", wrapped)}`);
				}
			}
			if (rawLines.length > RESULT_EXPANDED_LINES) {
				pushRow(
					rows,
					`${theme.fg("muted", `… 还有 ${rawLines.length - RESULT_EXPANDED_LINES} 行未显示`)}`,
				);
			}
		}

		return rows;
	}
}

function tickCard(
	state: CardRowState,
	context: ToolRenderContext,
	controller: SubagentPreviewController,
): void {
	const now = Date.now();
	const details = state.result?.details;
	const isBgActive =
		details?.status === "background" &&
		(() => {
			const rec = controller.findMatchingRecord(details.agentId, details.subagentType, details.description, false);
			const ev = controller.getEventStatus(details.agentId);
			const status = rec?.status ?? ev?.status;
			return !status || status === "running" || status === "queued";
		})();
	const running =
		(context.executionStarted && context.isPartial && !context.isError) ||
		isBgActive;

	if (context.executionStarted && context.isPartial) state.startedAt ??= now;

	if (running) {
		if (!state.interval) {
			state.lastRenderAt = now;
			state.interval = setInterval(() => {
				const liveDetails = state.result?.details;
				const stillBgRunning =
					liveDetails?.status === "background" &&
					(() => {
						const rec = controller.findMatchingRecord(
							liveDetails.agentId,
							liveDetails.subagentType,
							liveDetails.description,
							false,
						);
						const ev = controller.getEventStatus(liveDetails.agentId);
						const status = rec?.status ?? ev?.status;
						return !status || status === "running" || status === "queued";
					})();
				if (stillBgRunning) {
					state.invalidate?.();
					return;
				}
				if (liveDetails?.status === "background") {
					state.invalidate?.();
					stopCardTimer(state);
					return;
				}
				if (Date.now() - (state.lastRenderAt ?? 0) > CARD_STALE_MS) {
					stopCardTimer(state);
				} else {
					state.invalidate?.();
				}
			}, CARD_TICK_MS);
			state.interval.unref?.();
		}
		if (!state.unsubscribeEvents && state.invalidate) {
			state.unsubscribeEvents = controller.registerCardInvalidator(state.invalidate);
		}
		return;
	}

	if (state.startedAt !== undefined && !context.isPartial) state.endedAt ??= now;
	stopCardTimer(state);
}

const EMPTY_COMPONENT: Component = {
	render: () => [],
	invalidate: () => {},
};

export function createSubagentToolRenderers(
	controller: SubagentPreviewController,
	getConfig: () => SubagentControlsConfig,
): ToolRenderers {
	return {
		renderShell: "self",
		renderCall(args, theme, context) {
			const state = context.state as CardRowState;
			state.view = {
				args: args && typeof args === "object" && !Array.isArray(args) ? (args as Record<string, unknown>) : {},
				isPartial: context.isPartial,
				isError: context.isError,
				expanded: context.expanded,
				executionStarted: context.executionStarted,
				durationMs: context.durationMs,
				outputPad: context.outputPad,
				expandHint: context.keyHint("app.tools.expand", "展开"),
			};
			state.invalidate = context.invalidate;
			state.version = (state.version ?? 0) + 1;
			tickCard(state, context, controller);
			if (context.lastComponent instanceof SubagentTimelineView) {
				context.lastComponent.updateTheme(theme);
				return context.lastComponent;
			}
			return new SubagentTimelineView(state, theme, controller, getConfig);
		},
		renderResult(result, _options, _theme, context) {
			const state = context.state as CardRowState;
			state.result = {
				content: result.content,
				details: result.details as AgentToolDetailsLike | undefined,
			};
			state.view = {
				args:
					context.args && typeof context.args === "object" && !Array.isArray(context.args)
						? (context.args as Record<string, unknown>)
						: {},
				isPartial: context.isPartial,
				isError: context.isError,
				expanded: context.expanded,
				executionStarted: context.executionStarted,
				durationMs: context.durationMs,
				outputPad: context.outputPad,
				expandHint: context.keyHint("app.tools.expand", "展开"),
			};
			state.invalidate = context.invalidate;
			state.version = (state.version ?? 0) + 1;
			tickCard(state, context, controller);
			return EMPTY_COMPONENT;
		},
	};
}

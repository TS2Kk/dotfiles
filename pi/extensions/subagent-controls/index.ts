import fs from "node:fs";
import path from "node:path";
import type { ExtensionAPI, ExtensionContext, ToolRenderers } from "@earendil-works/pi-coding-agent";
import {
	getSubagentArgumentCompletions,
	getSubagentModelArgumentCompletions,
	handleSubagentCommand,
	handleSubagentModelCommand,
} from "./command.ts";
import { atomicWriteFile, loadControlsConfig, resolveAgentDir } from "./config.ts";
import {
	type AgentToolDetailsLike,
	captureSubagentsService,
	createSubagentToolRenderers,
	getSubagentsService,
	SubagentPreviewController,
} from "./preview.ts";
import type { CostGuardSnapshot, SubagentControlsConfig } from "./types.ts";
import {
	billedUsageForFile,
	entryCost,
	ledgerDayCost,
	ledgerSliceCost,
	localDateString,
	parseSessionFileUsage,
	splitUsageKey,
	toPiUsage,
	type UsageTotals,
	usageDelta,
} from "./usage.ts";

interface MessageEvent {
	message?: {
		usage?: {
			cost?: {
				total?: unknown;
			};
		};
	};
}

interface ToolExecStartEvent {
	toolCallId?: string;
	toolName?: string;
	args?: Record<string, unknown>;
}

interface ToolExecUpdateEvent {
	toolCallId?: string;
	toolName?: string;
	partialResult?: {
		details?: AgentToolDetailsLike;
	};
}

interface ToolExecEndEvent {
	toolCallId?: string;
	toolName?: string;
	isError?: boolean;
	result?: {
		details?: AgentToolDetailsLike;
	};
}

const SUBAGENT_EVENT_CHANNELS = [
	"subagents:created",
	"subagents:started",
	"subagents:resuming",
	"subagents:update",
	"subagents:completed",
	"subagents:failed",
	"subagents:resumed",
	"subagents:compacted",
	"subagents:steered",
] as const;

export default function subagentControlsExtension(pi: ExtensionAPI): void {
	const agentDir = resolveAgentDir();
	let controlsConfig: SubagentControlsConfig = loadControlsConfig(agentDir);

	const preview = new SubagentPreviewController(agentDir, () => controlsConfig);

	// ---- Cost guard & usage billing state ----
	// Costs are read from the session ledger instead of accumulated from `message_end`:
	// the ledger also holds guardian/memory `usage` entries, compaction summaries and the
	// subagent usage this extension appends, so every billable LLM call is counted once.
	// Only a root session keeps the day ledger and bills subagents; child sessions run in
	// the same process with the same agentDir and must never touch the shared state file.
	const statePath = path.join(agentDir, "state", "cost-guard.json");
	const SESSION_FALLBACK_KEY = "__session__";
	let currentDate = localDateString();
	let sessionKey = SESSION_FALLBACK_KEY;
	let sessionOffsetUsd = 0;
	let rootSession = false;
	let sessionEpoch = 0;
	let costCtx: ExtensionContext | undefined;
	let turnStartIndex = 0;
	let turnWarned = false;
	let dayWarned = false;
	const pendingTimers = new Set<ReturnType<typeof setTimeout>>();

	interface SessionContribution {
		usd: number;
		offset?: number;
	}

	interface DayState {
		date: string;
		sessions: Record<string, SessionContribution>;
	}

	const sessionParent = (ctx: ExtensionContext | undefined): string | undefined => {
		try {
			const manager = ctx?.sessionManager as
				| { getHeader?: () => { parentSession?: unknown } | null }
				| undefined;
			const parent = manager?.getHeader?.()?.parentSession;
			return typeof parent === "string" && parent.trim() ? parent : undefined;
		} catch {
			return undefined;
		}
	};

	/** pi-subagents child sessions record the parent session id; /fork records a file path. */
	const isSubagentChildSession = (ctx: ExtensionContext | undefined): boolean => {
		const parent = sessionParent(ctx);
		if (!parent) return false;
		return !parent.includes("/") && !parent.includes("\\");
	};

	const isForkedSession = (ctx: ExtensionContext | undefined): boolean => {
		const parent = sessionParent(ctx);
		if (!parent) return false;
		return parent.includes("/") || parent.includes("\\");
	};

	const readDayState = (): DayState => {
		try {
			const parsed: unknown = JSON.parse(fs.readFileSync(statePath, "utf8"));
			if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
				return { date: currentDate, sessions: {} };
			}
			const record = parsed as Record<string, unknown>;
			if (record.date !== currentDate) return { date: currentDate, sessions: {} };
			const sessions: Record<string, SessionContribution> = {};
			const rawSessions = record.sessions;
			if (rawSessions !== null && typeof rawSessions === "object" && !Array.isArray(rawSessions)) {
				for (const [key, value] of Object.entries(rawSessions as Record<string, unknown>)) {
					if (value === null || typeof value !== "object" || Array.isArray(value)) continue;
					const entry = value as Record<string, unknown>;
					const usd = entry.usd;
					if (typeof usd !== "number" || !Number.isFinite(usd) || usd < 0) continue;
					const offset = entry.offset;
					sessions[key] = {
						usd,
						...(typeof offset === "number" && Number.isFinite(offset) && offset >= 0 ? { offset } : {}),
					};
				}
			}
			return { date: currentDate, sessions };
		} catch {
			return { date: currentDate, sessions: {} };
		}
	};

	/** Persist this session's contribution, merging other sessions from a fresh read. Returns today's total. */
	const writeSessionContribution = (contribution: number): number => {
		const state = readDayState();
		state.sessions[sessionKey] = {
			usd: Math.max(0, contribution),
			...(sessionOffsetUsd > 0 ? { offset: sessionOffsetUsd } : {}),
		};
		let total = 0;
		for (const entry of Object.values(state.sessions)) total += entry.usd;
		try {
			atomicWriteFile(
				statePath,
				`${JSON.stringify({ date: currentDate, totalUsd: total, sessions: state.sessions })}\n`,
				0o600,
			);
		} catch {
			// Ignore persistence failures
		}
		return total;
	};

	const otherSessionsUsd = (): number => {
		const state = readDayState();
		let total = 0;
		for (const [key, entry] of Object.entries(state.sessions)) {
			if (key === sessionKey) continue;
			total += entry.usd;
		}
		return total;
	};

	const ledgerEntries = (): unknown[] => {
		try {
			const manager = costCtx?.sessionManager as { getEntries?: () => unknown[] } | undefined;
			return typeof manager?.getEntries === "function" ? manager.getEntries() : [];
		} catch {
			return [];
		}
	};

	const clearPendingTimers = (): void => {
		for (const timer of pendingTimers) clearTimeout(timer);
		pendingTimers.clear();
	};

	const scheduleAfter = (delayMs: number, task: () => void): void => {
		const epoch = sessionEpoch;
		const timer = setTimeout(() => {
			pendingTimers.delete(timer);
			if (epoch !== sessionEpoch) return;
			task();
		}, delayMs);
		timer.unref?.();
		pendingTimers.add(timer);
	};

	const syncDate = (): void => {
		const today = localDateString();
		if (today === currentDate) return;
		currentDate = today;
		sessionOffsetUsd = 0;
		turnWarned = false;
		dayWarned = false;
		turnStartIndex = ledgerEntries().length;
	};

	const refreshCostGuard = (
		ctx: ExtensionContext | undefined = costCtx,
		pendingCost = 0,
		notify = false,
	): void => {
		syncDate();
		if (ctx && !isSubagentChildSession(ctx)) costCtx = ctx;
		if (!rootSession) return;
		const extra = pendingCost > 0 && Number.isFinite(pendingCost) ? pendingCost : 0;
		const entries = ledgerEntries();
		const sessionToday = ledgerDayCost(entries, currentDate);
		// Persist only ledger-backed cost: a pending `message_end` cost is not in the
		// session file yet, so a crash must not leave it counted as persisted spend.
		const total = writeSessionContribution(Math.max(0, sessionToday - sessionOffsetUsd));
		const turnUsd = ledgerSliceCost(entries, turnStartIndex) + extra;
		const dayUsd = total + extra;
		if (!notify) return;
		if (!controlsConfig.costGuardEnabled) return;
		if (!ctx || ctx.mode !== "tui" || !ctx.hasUI) return;

		if (!turnWarned && turnUsd > controlsConfig.costWarnTurnUsd) {
			turnWarned = true;
			ctx.ui.notify(
				`本轮费用已达 $${turnUsd.toFixed(2)}，超过单轮提醒阈值 $${controlsConfig.costWarnTurnUsd.toFixed(2)}（未中断运行）。`,
				"warning",
			);
		}

		if (!dayWarned && dayUsd > controlsConfig.costWarnDayUsd) {
			dayWarned = true;
			ctx.ui.notify(
				`今日累计费用已达 $${dayUsd.toFixed(2)}，超过单日提醒阈值 $${controlsConfig.costWarnDayUsd.toFixed(2)}（未中断运行）。`,
				"warning",
			);
		}
	};

	const initCostSession = (ctx: ExtensionContext | undefined): void => {
		if (isSubagentChildSession(ctx)) {
			// A child session that fires in this instance (production children load their own
			// extension copy) must not disturb the root session already being served.
			if (rootSession) return;
			sessionEpoch += 1;
			clearPendingTimers();
			rootSession = false;
			costCtx = undefined;
			sessionOffsetUsd = 0;
			turnStartIndex = 0;
			return;
		}
		sessionEpoch += 1;
		clearPendingTimers();
		rootSession = true;
		costCtx = ctx;
		currentDate = localDateString();
		turnWarned = false;
		dayWarned = false;
		const manager = ctx?.sessionManager as { getSessionId?: () => string } | undefined;
		const id = typeof manager?.getSessionId === "function" ? manager.getSessionId() : undefined;
		sessionKey = id && id.trim() ? id : SESSION_FALLBACK_KEY;
		const entries = ledgerEntries();
		turnStartIndex = entries.length;
		const sessionToday = ledgerDayCost(entries, currentDate);
		const state = readDayState();
		const existing = state.sessions[sessionKey];
		if (existing) {
			sessionOffsetUsd = existing.offset ?? 0;
		} else if (isForkedSession(ctx)) {
			// A fork copies the parent ledger; its inherited spend is already counted under the parent.
			sessionOffsetUsd = sessionToday;
		} else {
			sessionOffsetUsd = 0;
		}
		writeSessionContribution(Math.max(0, sessionToday - sessionOffsetUsd));
	};

	const getCostSnapshot = (): CostGuardSnapshot => {
		syncDate();
		// Read-side flush: a finished subagent's spend may not be billed until the next event.
		billFinishedSubagents(false);
		billTaskDirectorySubagents(false);
		const entries = ledgerEntries();
		const sessionToday = ledgerDayCost(entries, currentDate);
		const contribution = Math.max(0, sessionToday - sessionOffsetUsd);
		return {
			date: currentDate,
			turnUsd: ledgerSliceCost(entries, turnStartIndex),
			dayUsd: rootSession ? otherSessionsUsd() + contribution : 0,
			warnTurnUsd: controlsConfig.costWarnTurnUsd,
			warnDayUsd: controlsConfig.costWarnDayUsd,
			enabled: controlsConfig.costGuardEnabled,
		};
	};

	// ---- Subagent usage billing ----
	// Child sessions keep their own JSONL ledger; bill their cumulative spend into the parent
	// ledger as `usage` entries (`kind: "subagent"`, `note: outputFile`) and only append deltas
	// so resumed runs and parent reloads never double count.
	const subagentUsageCache = new Map<string, { size: number; mtimeMs: number; usage: Map<string, UsageTotals> }>();

	const readSubagentUsage = (outputFile: string): Map<string, UsageTotals> => {
		try {
			const stat = fs.statSync(outputFile);
			const cached = subagentUsageCache.get(outputFile);
			if (cached && cached.size === stat.size && cached.mtimeMs === stat.mtimeMs) return cached.usage;
			const usage = parseSessionFileUsage(outputFile);
			subagentUsageCache.set(outputFile, { size: stat.size, mtimeMs: stat.mtimeMs, usage });
			return usage;
		} catch {
			return new Map();
		}
	};

	const billOutputFiles = (outputFiles: Iterable<string>, notify: boolean): boolean => {
		if (!rootSession) return false;
		if (typeof pi.appendUsage !== "function") return false;
		let appended = false;
		for (const outputFile of outputFiles) {
			const cumulative = readSubagentUsage(outputFile);
			if (cumulative.size === 0) continue;
			const billed = billedUsageForFile(ledgerEntries(), outputFile);
			for (const [key, totals] of cumulative) {
				const delta = usageDelta(totals, billed.get(key));
				if (!delta) continue;
				const { provider, model } = splitUsageKey(key);
				try {
					pi.appendUsage({ kind: "subagent", provider, model, usage: toPiUsage(delta), note: outputFile });
					appended = true;
				} catch {
					// Never let cost accounting break subagent completion.
				}
			}
		}
		if (appended) refreshCostGuard(costCtx, 0, notify);
		return appended;
	};

	const recordOutputFiles = (records: Iterable<{ id: string; outputFile?: string }>): string[] => {
		const files: string[] = [];
		for (const record of records) {
			if (record.outputFile) files.push(record.outputFile);
		}
		return files;
	};

	const billSubagentRuns = (agentId: string, notify = true): boolean => {
		const service = getSubagentsService();
		if (!service) return false;
		return billOutputFiles(
			recordOutputFiles(service.listAgents().filter((record) => record.id === agentId)),
			notify,
		);
	};

	const billFinishedSubagents = (notify = true): boolean => {
		const service = getSubagentsService();
		if (!service) return false;
		return billOutputFiles(
			recordOutputFiles(service.listAgents().filter((record) => record.status !== "running" && record.status !== "queued")),
			notify,
		);
	};

	/** Child sessions of this parent live under `<parent-session-dir>/<parent-basename>/tasks/`. */
	const billTaskDirectorySubagents = (notify = false): boolean => {
		if (!rootSession) return false;
		let files: string[];
		try {
			const manager = costCtx?.sessionManager as { getSessionFile?: () => string | undefined } | undefined;
			const parentFile = typeof manager?.getSessionFile === "function" ? manager.getSessionFile() : undefined;
			if (!parentFile) return false;
			const tasksDir = path.join(path.dirname(parentFile), path.basename(parentFile, ".jsonl"), "tasks");
			const names = fs.readdirSync(tasksDir);
			files = names.filter((name) => name.endsWith(".jsonl")).map((name) => path.join(tasksDir, name));
		} catch {
			return false;
		}
		if (files.length === 0) return false;
		return billOutputFiles(files, notify);
	};

	const scheduleSubagentBilling = (agentId: string): void => {
		billSubagentRuns(agentId, true);
		// Re-check after the child's final ledger flush: a completion event can arrive
		// before the last usage entry is written to the child session file.
		scheduleAfter(60, () => {
			if (!billSubagentRuns(agentId, true)) billFinishedSubagents(true);
		});
	};

	const reloadControlsConfig = (): void => {
		controlsConfig = loadControlsConfig(agentDir);
	};

	pi.events.on("conversation:control-settings", reloadControlsConfig);

	// ---- Rich live subagent tool renderer ----
	if (typeof pi.registerToolRenderer === "function") {
		let cachedRenderers: ToolRenderers | undefined;
		pi.registerToolRenderer((toolName, next) => {
			if (toolName === "subagent" && controlsConfig.livePreview) {
				cachedRenderers ??= createSubagentToolRenderers(preview, () => controlsConfig);
				return cachedRenderers;
			}
			return next();
		});
	}

	// ---- Session & subagent lifecycle hooks ----
	// Pi 1.11.0 emits `session_start` for new/resume/fork/reload/switch; there is no `session_switch` event.
	pi.on("session_start", (_event: unknown, ctx: ExtensionContext) => {
		reloadControlsConfig();
		initCostSession(ctx);
		// A child session firing in this instance (production children load their own copy)
		// must not touch the root session's preview widget/status.
		if (isSubagentChildSession(ctx)) return;
		// Root TUI sessions refresh the captured service (e.g. after /reload).
		if (ctx?.mode === "tui" && ctx.hasUI) captureSubagentsService(true);
		else captureSubagentsService();
		preview.restoreBranch(ctx);
		preview.attachContext(ctx);
		// pi-subagents rebuilds its records in its own `session_start` handler, which runs after
		// ours (local extensions load first), so backfill billing on the next tick. The task
		// directory scan also picks up child sessions from before a restart / missed events.
		scheduleAfter(0, () => {
			billFinishedSubagents(true);
			billTaskDirectorySubagents(false);
		});
	});

	pi.on("session_tree", (_event: unknown, ctx: ExtensionContext) => {
		if (!isSubagentChildSession(ctx)) preview.restoreBranch(ctx);
	});

	pi.on("session_shutdown", (_event: unknown, ctx?: ExtensionContext) => {
		if (isSubagentChildSession(ctx)) return;
		sessionEpoch += 1;
		clearPendingTimers();
		if (rootSession) {
			billFinishedSubagents(false);
			billTaskDirectorySubagents(false);
			refreshCostGuard(costCtx, 0, false);
		}
		preview.detach();
		costCtx = undefined;
		rootSession = false;
	});

	pi.on("turn_start", (_event: unknown, ctx: ExtensionContext) => {
		if (isSubagentChildSession(ctx)) return;
		preview.onTurnStart(ctx);
	});

	pi.on("tool_execution_start", (event: ToolExecStartEvent, ctx: ExtensionContext) => {
		if (isSubagentChildSession(ctx)) return;
		if (event?.toolName !== "subagent" || !event.toolCallId) return;
		preview.attachContext(ctx);
		preview.onToolExecutionStart(event.toolCallId, event.args ?? {}, ctx?.cwd);
	});

	pi.on("tool_execution_update", (event: ToolExecUpdateEvent, ctx: ExtensionContext) => {
		if (isSubagentChildSession(ctx)) return;
		if (event?.toolName !== "subagent" || !event.toolCallId) return;
		preview.attachContext(ctx);
		preview.onToolExecutionUpdate(event.toolCallId, event.partialResult?.details);
	});

	pi.on("tool_execution_end", (event: ToolExecEndEvent, ctx: ExtensionContext) => {
		if (isSubagentChildSession(ctx)) return;
		if (event?.toolName !== "subagent" || !event.toolCallId) return;
		preview.attachContext(ctx);
		preview.onToolExecutionEnd(event.toolCallId, Boolean(event.isError), event.result?.details);
	});

	for (const channel of SUBAGENT_EVENT_CHANNELS) {
		pi.events.on(channel, (payload: unknown) => {
			preview.onSubagentEvent(channel, payload);
			if (
				channel === "subagents:completed" ||
				channel === "subagents:failed" ||
				channel === "subagents:resumed" ||
				channel === "subagents:compacted"
			) {
				const agentId =
					payload && typeof payload === "object" && typeof (payload as { id?: unknown }).id === "string"
						? (payload as { id: string }).id
						: undefined;
				if (agentId) scheduleSubagentBilling(agentId);
				else billFinishedSubagents(true);
			}
		});
	}

	// ---- Cost guard hooks ----
	pi.on("agent_start", (_event: unknown, ctx: ExtensionContext) => {
		if (!rootSession || isSubagentChildSession(ctx)) return;
		if (ctx) costCtx = ctx;
		turnStartIndex = ledgerEntries().length;
		turnWarned = false;
		syncDate();
	});

	pi.on("message_end", (event: MessageEvent, ctx: ExtensionContext) => {
		if (!rootSession || isSubagentChildSession(ctx)) return;
		// The extension event fires before the message is persisted to the session ledger, so
		// count the finalized message's cost as pending and let the ledger carry it next time.
		// `entryCost` keeps the same component fallback as ledger accounting.
		const pending = entryCost({ type: "message", message: event?.message });
		refreshCostGuard(ctx, pending, true);
	});

	pi.on("agent_settled", (_event: unknown, ctx: ExtensionContext) => {
		if (!rootSession || isSubagentChildSession(ctx)) return;
		if (ctx) costCtx = ctx;
		billFinishedSubagents(false);
		billTaskDirectorySubagents(false);
		refreshCostGuard(ctx, 0, true);
	});

	// ---- Unified commands ----
	const hooks = {
		agentDir,
		preview,
		getControlsConfig: () => controlsConfig,
		setControlsConfig: (next: SubagentControlsConfig) => {
			if (
				(controlsConfig.predictNext && !next.predictNext) ||
				controlsConfig.predictionModel !== next.predictionModel ||
				controlsConfig.predictionThinking !== next.predictionThinking
			) {
				pi.events.emit("conversation:hide-prediction", {});
			}
			controlsConfig = next;
		},
		reloadControlsConfig,
		getCostSnapshot,
	};

	pi.registerCommand("subagent", {
		description: "子代理统一设置面板（模型/思考/轮数/Worktree/派发预览/运行状态与策略）",
		getArgumentCompletions: (prefix) => getSubagentArgumentCompletions(prefix, agentDir),
		handler: async (args, ctx) => {
			await handleSubagentCommand(args, ctx, hooks);
		},
	});

	pi.registerCommand("subagent-model", {
		description: "快速切换子代理模型（打开统一底部模型选择器，无需手动输入模型 ID）",
		getArgumentCompletions: (prefix) => getSubagentModelArgumentCompletions(prefix, agentDir),
		handler: async (args, ctx) => {
			await handleSubagentModelCommand(args, ctx, hooks);
		},
	});
}

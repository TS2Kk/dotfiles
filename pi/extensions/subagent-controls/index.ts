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
	SubagentPreviewController,
} from "./preview.ts";
import type { CostGuardSnapshot, SubagentControlsConfig } from "./types.ts";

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

function localDateString(date = new Date()): string {
	const year = date.getFullYear();
	const month = String(date.getMonth() + 1).padStart(2, "0");
	const day = String(date.getDate()).padStart(2, "0");
	return `${year}-${month}-${day}`;
}

export default function subagentControlsExtension(pi: ExtensionAPI): void {
	const agentDir = resolveAgentDir();
	let controlsConfig: SubagentControlsConfig = loadControlsConfig(agentDir);

	const preview = new SubagentPreviewController(agentDir, () => controlsConfig);

	// ---- Cost guard state ----
	const statePath = path.join(agentDir, "state", "cost-guard.json");
	let currentDate = localDateString();
	let dayUsd = 0;
	let turnUsd = 0;
	let turnWarned = false;
	let dayWarned = false;

	const loadDayState = (): void => {
		const today = localDateString();
		currentDate = today;
		try {
			const raw = fs.readFileSync(statePath, "utf8");
			const parsed: unknown = JSON.parse(raw);
			if (
				typeof parsed === "object" &&
				parsed !== null &&
				"date" in parsed &&
				"totalUsd" in parsed &&
				parsed.date === today &&
				typeof parsed.totalUsd === "number" &&
				Number.isFinite(parsed.totalUsd) &&
				parsed.totalUsd >= 0
			) {
				dayUsd = parsed.totalUsd;
			} else {
				dayUsd = 0;
			}
		} catch {
			dayUsd = 0;
		}
	};

	const saveDayState = (): void => {
		try {
			atomicWriteFile(
				statePath,
				`${JSON.stringify({ date: currentDate, totalUsd: dayUsd })}\n`,
				0o600,
			);
		} catch {
			// Ignore persistence failures
		}
	};

	const syncDate = (): void => {
		const today = localDateString();
		if (today !== currentDate) {
			currentDate = today;
			dayUsd = 0;
			dayWarned = false;
			loadDayState();
		}
	};

	loadDayState();

	const getCostSnapshot = (): CostGuardSnapshot => {
		syncDate();
		return {
			date: currentDate,
			turnUsd,
			dayUsd,
			warnTurnUsd: controlsConfig.costWarnTurnUsd,
			warnDayUsd: controlsConfig.costWarnDayUsd,
			enabled: controlsConfig.costGuardEnabled,
		};
	};

	const reloadControlsConfig = (): void => {
		controlsConfig = loadControlsConfig(agentDir);
	};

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
		// Root TUI sessions refresh the captured service (e.g. after /reload); child
		// sessions run in `print` mode without a UI and must not replace the parent's.
		if (ctx?.mode === "tui" && ctx.hasUI) captureSubagentsService(true);
		else captureSubagentsService();
		preview.attachContext(ctx);
	});

	pi.on("session_shutdown", () => {
		preview.detach();
	});

	pi.on("turn_start", (_event: unknown, ctx: ExtensionContext) => {
		preview.onTurnStart(ctx);
	});

	pi.on("tool_execution_start", (event: ToolExecStartEvent, ctx: ExtensionContext) => {
		if (event?.toolName !== "subagent" || !event.toolCallId) return;
		preview.attachContext(ctx);
		preview.onToolExecutionStart(event.toolCallId, event.args ?? {}, ctx?.cwd);
	});

	pi.on("tool_execution_update", (event: ToolExecUpdateEvent, ctx: ExtensionContext) => {
		if (event?.toolName !== "subagent" || !event.toolCallId) return;
		preview.attachContext(ctx);
		preview.onToolExecutionUpdate(event.toolCallId, event.partialResult?.details);
	});

	pi.on("tool_execution_end", (event: ToolExecEndEvent, ctx: ExtensionContext) => {
		if (event?.toolName !== "subagent" || !event.toolCallId) return;
		preview.attachContext(ctx);
		preview.onToolExecutionEnd(event.toolCallId, Boolean(event.isError), event.result?.details);
	});

	for (const channel of SUBAGENT_EVENT_CHANNELS) {
		pi.events.on(channel, (payload: unknown) => {
			preview.onSubagentEvent(channel, payload);
		});
	}

	// ---- Cost guard hooks ----
	pi.on("agent_start", () => {
		turnUsd = 0;
		turnWarned = false;
		syncDate();
	});

	pi.on("message_end", (event: MessageEvent, ctx: ExtensionContext) => {
		const rawCost = event?.message?.usage?.cost?.total;
		if (typeof rawCost !== "number" || !Number.isFinite(rawCost) || rawCost <= 0) {
			return;
		}

		syncDate();
		turnUsd += rawCost;
		dayUsd += rawCost;
		saveDayState();

		if (!controlsConfig.costGuardEnabled) return;
		if (ctx.mode !== "tui" || !ctx.hasUI) return;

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
	});

	// ---- Unified commands ----
	const hooks = {
		agentDir,
		preview,
		getControlsConfig: () => controlsConfig,
		setControlsConfig: (next: SubagentControlsConfig) => {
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

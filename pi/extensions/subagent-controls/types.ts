import type { PanelThinkingLevel } from "../shared/bottom-panel.ts";

export type SubagentPreviewStyle = "timeline" | "minimal";

export interface SubagentControlsConfig {
	predictNext: boolean;
	predictionModel?: string;
	predictionThinking: PanelThinkingLevel;
	livePreview: boolean;
	previewStyle: SubagentPreviewStyle;
	dockBar: boolean;
	costGuardEnabled: boolean;
	costWarnTurnUsd: number;
	costWarnDayUsd: number;
}

export interface SubagentRuntimeSettings {
	maxConcurrent: number;
	defaultMaxTurns: number; // 0 = unlimited
	wrapUpTurns: number;
	consumedSessionRetentionMinutes: number;
	unconsumedSessionRetentionMinutes: number;
	abortAllOnInterrupt: boolean;
	midRunUpdates: boolean;
	excludedExtensionPackages?: string[];
	promptInheritance?: Record<string, string>;
}

export type AgentSourceKind = "global" | "project" | "builtin";

export interface AgentProfile {
	name: string;
	displayName: string;
	description: string;
	source: AgentSourceKind;
	globalPath: string;
	globalExists: boolean;
	projectPath?: string;
	hasProjectOverride: boolean;
	model?: string;
	thinking?: PanelThinkingLevel;
	maxTurns?: number;
	runInBackground?: boolean;
	inheritContext?: boolean;
	promptMode: "append" | "replace";
	enabled: boolean;
	worktree: boolean;
	tools?: string;
	locked?: string;
}

export interface AgentFrontmatterPatch {
	model?: string | null;
	thinking?: PanelThinkingLevel | null;
	max_turns?: number | null;
	run_in_background?: boolean | null;
	inherit_context?: boolean | null;
	enabled?: boolean | null;
}

export interface SubagentLifetimeUsage {
	input: number;
	output: number;
	cacheWrite: number;
}

export interface SubagentTurnBudget {
	used: number;
	maxTurns?: number;
	phase?: "normal" | "warned" | "exhausted";
}

export interface SubagentServiceRecord {
	id: string;
	type: string;
	description: string;
	status: "queued" | "running" | "completed" | "aborted" | "stopped" | "error";
	isBackground: boolean;
	result?: string;
	pendingQuestion?: string;
	error?: string;
	toolUses: number;
	turnBudget?: SubagentTurnBudget;
	startedAt: number;
	completedAt?: number;
	lifetimeUsage?: SubagentLifetimeUsage;
	compactionCount?: number;
	outputFile?: string;
	resumeRefusal?: string;
}

export interface SubagentsServiceLike {
	listAgents(): SubagentServiceRecord[];
	getRecord(id: string): SubagentServiceRecord | undefined;
	abort(id: string): boolean;
	steer?(id: string, message: string): Promise<boolean>;
	hasRunning?(): boolean;
}

export interface LiveSubagentSnapshot {
	key: string;
	id?: string;
	toolCallId?: string;
	type: string;
	displayName: string;
	description: string;
	prompt?: string;
	status: "pending" | "queued" | "running" | "completed" | "aborted" | "stopped" | "error";
	isBackground: boolean;
	worktree: boolean;
	modelName?: string;
	thinking?: string;
	toolUses: number;
	tokens?: string;
	turnBudget?: SubagentTurnBudget;
	startedAt: number;
	completedAt?: number;
	activity?: string;
	latestTool?: string;
	latestUpdate?: string;
	outputPreview?: string[];
	error?: string;
	outputFile?: string;
}

export interface CostGuardSnapshot {
	date: string;
	turnUsd: number;
	dayUsd: number;
	warnTurnUsd: number;
	warnDayUsd: number;
	enabled: boolean;
}

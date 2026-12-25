import type { PanelThinkingLevel } from "../shared/bottom-panel.ts";

export type MemoryScope = "global" | "project";
export type MemoryThinkingLevel = PanelThinkingLevel;

export type ConsolidationTrigger =
	| "agent_settled"
	| "before_switch"
	| "shutdown"
	| "soft_limit"
	| "manual";

export type ConsolidationMode = "extract" | "compact-only";

export interface DualMemoryConfig {
	/** Enable background automatic memory extraction from conversation turns. */
	autoTitle: boolean;
	titleModel?: string;
	titleThinking: PanelThinkingLevel;
	autoExtract: boolean;
	/** Enable background automatic compaction when a memory file reaches softCompactRatio. */
	autoCompact: boolean;
	/** Optional consolidation model provider (e.g. "rainyun"). Omit to follow active session model. */
	provider?: string;
	/** Optional consolidation model ID (e.g. "deepseek-v4.1-flash-1214"). Omit to follow active session model. */
	model?: string;
	/** Thinking/reasoning effort level for the consolidation model. */
	thinkingLevel: MemoryThinkingLevel;
	/** Hard character limit for global MEMORY.md (also injection cap). */
	globalMaxChars: number;
	/** Hard character limit for project MEMORY.md (also injection cap). */
	projectMaxChars: number;
	/** Soft threshold ratio (0.5..0.95) at which background compaction is scheduled. */
	softCompactRatio: number;
	/** Target fill ratio (0.4..0.9) that consolidation aims to stay under. */
	compactTargetRatio: number;
	/** Minimum new human user turns since watermark before idle background extraction triggers. */
	minNewUserTurns: number;
	/** Minimum cooldown between idle background extractions (ms). */
	cooldownMs: number;
	/** LLM consolidation call timeout (ms). */
	timeoutMs: number;
	/** Number of rolling pre-overwrite backups retained per scope. */
	maxBackups: number;
}

export interface MemoryFileStatus {
	scope: MemoryScope;
	path: string;
	exists: boolean;
	chars: number;
	lines: number;
	maxChars: number;
	ratio: number;
	overLimit: boolean;
	needsSoftCompact: boolean;
	hash: string;
	mtimeMs: number;
}

export interface BackupEntry {
	fileName: string;
	path: string;
	scope: MemoryScope;
	scopeKey: string;
	timestamp: string;
	reason: string;
	chars: number;
	mtimeMs: number;
}

export interface ScopeChangeSummary {
	scope: MemoryScope;
	beforeChars: number;
	afterChars: number;
	maxChars: number;
	applied: boolean;
	backupPath?: string;
	rejectedReason?: string;
	proposedContent?: string;
}

export interface ConsolidationResult {
	status: "updated" | "noop" | "skipped" | "error";
	trigger: ConsolidationTrigger;
	mode: ConsolidationMode;
	dryRun: boolean;
	summary: string;
	changes: ScopeChangeSummary[];
	durationMs: number;
	modelId?: string;
	thinkingLevel?: MemoryThinkingLevel;
	retries?: number;
}

export interface ConsolidationAuditEntry {
	timestamp: string;
	trigger: ConsolidationTrigger;
	mode: ConsolidationMode;
	status: ConsolidationResult["status"];
	dryRun: boolean;
	summary: string;
	scopes: Array<{
		scope: MemoryScope;
		beforeChars: number;
		afterChars: number;
		maxChars: number;
		applied: boolean;
		rejectedReason?: string;
	}>;
	durationMs: number;
	modelId?: string;
	thinkingLevel?: MemoryThinkingLevel;
}

export interface MemoryStats {
	runs: number;
	updated: number;
	noops: number;
	skipped: number;
	errors: number;
	lastRun?: ConsolidationAuditEntry;
	recent: ConsolidationAuditEntry[];
}

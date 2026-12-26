export type ReviewerMode = "auto" | "user";

export type GuardianProfile = "local" | "telegram";

export type GuardianThinkingLevel =
	| "off"
	| "minimal"
	| "low"
	| "medium"
	| "high"
	| "xhigh"
	| "max";

export type RiskLevel = "low" | "medium" | "high" | "critical";

export type UserAuthorization = "high" | "medium" | "low" | "none";

export type ExecPolicyDecision = "allow" | "allow-net" | "prompt" | "deny";

export type ExecPolicyScope = "sandbox" | "permission" | "all";

export interface ExecPolicyRule {
	/**
	 * Prefix token pattern (Codex `prefix_rule` semantics).
	 * Each slot matches the token at that index: a literal/glob string or an array of alternatives.
	 */
	pattern: ReadonlyArray<string | ReadonlyArray<string>>;
	/**
	 * Optional argument matchers that must appear anywhere AFTER the matched prefix
	 * (useful for order-independent flags such as `-f` / `--force` or `-n` / `--net`).
	 */
	matchAnyArg?: ReadonlyArray<string>;
	decision: ExecPolicyDecision;
	justification?: string;
	/** Restrict rule to sandbox escalations, permission-system asks, or both (default: "all"). */
	scope?: ExecPolicyScope;
}

export type GuardianPolicyFailure = "missing" | "unreadable" | "invalid";

type GuardianPolicyStatus =
	| { kind: "managed" | "legacy" }
	| { kind: "fault"; failure: GuardianPolicyFailure; reason: string };

export interface GuardianConfig {
	/** Source of the loaded policy, including faults that prevent Guardian approval. */
	policy?: GuardianPolicyStatus;
	/** Codex `approvals_reviewer`: "auto" (Guardian Auto-Review) or "user" (manual confirmation). */
	reviewer: ReviewerMode;
	/** Policy profile: "local" (interactive dev/CTF) or "telegram" (conservative headless remote). */
	profile: GuardianProfile;
	/** Optional review model provider (e.g. "opencode-go"). Omit to use the active session model. */
	provider?: string;
	/** Optional review model id (e.g. "deepseek-v4.1-flash-fast"). Omit to use the active session model. */
	model?: string;
	/** Reasoning/thinking level for Guardian LLM review (clamped to model capabilities; default: "low"). */
	thinkingLevel: GuardianThinkingLevel;
	/** Maximum risk level eligible for automatic approval. High and critical are ALWAYS denied. */
	maxAutoApproveRisk: "low" | "medium";
	/** Minimum trusted user authorization required to auto-approve medium-risk actions. */
	minAuthorizationForMedium: "medium" | "high";
	/** Per-review LLM timeout in milliseconds. */
	timeoutMs: number;
	/**
	 * When true (strict Codex Auto-Review), high/critical/uncertain/failed reviews are denied
	 * fail-closed with teaching rationale instead of popping up a human dialog.
	 */
	strictAutoReview: boolean;
	/** Optional operator policy instructions appended to the Guardian system prompt. */
	instructions?: string;
	/** Codex-style static prefix rules evaluated before LLM review (most restrictive wins). */
	rules: ExecPolicyRule[];
}

export type GuardianRequestSource =
	| "sandbox-explicit"
	| "sandbox-preflight-net"
	| "sandbox-retry-net"
	| "sandbox-retry-fs"
	| "external-write"
	| "permission-system";

export interface GuardianEvidenceItem {
	label: string;
	text: string;
	detail?: string | null;
}

export interface GuardianRequest {
	requestId?: string;
	/** The permission chain cannot accept an allow for this file request. */
	delegationCapped?: boolean;
	source: GuardianRequestSource;
	surface: string;
	toolName?: string | null;
	command?: string;
	value: string;
	justification?: string;
	cwd: string;
	sandboxMode?: string;
	sandboxError?: string;
	forwarded?: boolean;
	requesterAgentName?: string | null;
	evidence?: ReadonlyArray<GuardianEvidenceItem>;
}

export type GuardianOutcome = "allow" | "allow-net" | "deny" | "defer-to-user";

export type GuardianSessionGrantOutcome = "allow" | "allow-net";

export type GuardianDecisionSource =
	| "execpolicy"
	| "guardian-llm"
	| "static"
	| "mode-user"
	| "session-grant"
	| "fail-closed"
	| "circuit-breaker";

export interface GuardianDecision {
	outcome: GuardianOutcome;
	source: GuardianDecisionSource;
	riskLevel: RiskLevel;
	riskScore: number;
	userAuthorization: UserAuthorization;
	rationale: string;
	matchedRule?: ExecPolicyRule;
	durationMs: number;
	modelId?: string;
	thinkingLevel?: GuardianThinkingLevel;
}

export interface GuardianAuditEntry {
	timestamp: string;
	source: GuardianRequestSource;
	surface: string;
	value: string;
	outcome: GuardianOutcome;
	decisionSource: GuardianDecisionSource;
	riskLevel: RiskLevel;
	riskScore: number;
	userAuthorization: UserAuthorization;
	rationale: string;
	durationMs: number;
	modelId?: string;
	thinkingLevel?: GuardianThinkingLevel;
}

export interface GuardianDecisionEntryData {
	outcome: Exclude<GuardianOutcome, "defer-to-user">;
	decisionSource: GuardianDecisionSource;
	requestSource: GuardianRequestSource;
	surface: string;
	toolName?: string | null;
	target: string;
	riskLevel: RiskLevel;
	riskScore: number;
	userAuthorization: UserAuthorization;
	rationale: string;
	durationMs: number;
	modelId?: string;
	thinkingLevel?: GuardianThinkingLevel;
	matchedPattern?: string;
	delegationCapped?: boolean;
	timestamp: string;
}

export interface GuardianStats {
	allowed: number;
	allowedNet: number;
	denied: number;
	deferred: number;
	execpolicyHits: number;
	llmReviews: number;
	modelCalls: number;
	modelFailures: number;
	modelMs: number;
	usageReports: number;
	inputTokens: number;
	outputTokens: number;
	cacheRead: number;
	cacheWrite: number;
	afterModelDeferred: number;
	delegated: number;
	cappedAfterModel: number;
	prompts: number;
	merged: number;
	repeatedDenials: number;
	reused: number;
	lastDecision?: GuardianAuditEntry;
	recent: GuardianAuditEntry[];
}

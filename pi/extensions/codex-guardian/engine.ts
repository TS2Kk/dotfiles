import { appendFileSync, chmodSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import type { AssistantMessage, Context, Model, Tool } from "@earendil-works/pi-ai";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { resolveAgentDir, resolveEffectiveThinkingLevel } from "./config.ts";
import { evaluateExecPolicy, formatPattern, isSingleSimpleCommand } from "./execpolicy.ts";
import {
	buildGuardianSystemPrompt,
	buildGuardianUserPrompt,
	forcedToolChoice,
	GUARDIAN_VERDICT_TOOL,
	parseGuardianMessage,
	resolveGuardianOutcome,
} from "./prompt.ts";
import { readTrustedTranscript } from "./transcript.ts";
import type {
	ExecPolicyScope,
	GuardianAuditEntry,
	GuardianConfig,
	GuardianDecision,
	GuardianRequest,
	GuardianStats,
	GuardianThinkingLevel,
	ReviewerMode,
} from "./types.ts";

const MAX_RECENT_AUDIT = 30;
const BREAKER_FAILURE_THRESHOLD = 3;
const BREAKER_COOLDOWN_MS = 30_000;

export type GuardianCompleteFn = (
	model: Model<any>,
	context: Context,
	options?: {
		signal?: AbortSignal;
		sessionId?: string;
		toolChoice?: string;
		reasoning?: GuardianThinkingLevel;
	},
) => Promise<AssistantMessage>;

export interface GuardianEngineDeps {
	agentDir?: string;
	complete?: GuardianCompleteFn;
	now?: () => number;
	writeAuditFile?: boolean;
	onUsage?: (record: { provider: string; model: string; usage: AssistantMessage["usage"] }) => void;
}

class SimpleCircuitBreaker {
	private consecutiveFailures = 0;
	private openUntil = 0;
	private readonly now: () => number;

	constructor(now: () => number) {
		this.now = now;
	}

	remainingMs(): number {
		const left = this.openUntil - this.now();
		return left > 0 ? left : 0;
	}

	recordSuccess(): void {
		this.consecutiveFailures = 0;
		this.openUntil = 0;
	}

	recordFailure(): void {
		this.consecutiveFailures += 1;
		if (this.consecutiveFailures >= BREAKER_FAILURE_THRESHOLD) {
			this.openUntil = this.now() + BREAKER_COOLDOWN_MS;
		}
	}

	reset(): void {
		this.consecutiveFailures = 0;
		this.openUntil = 0;
	}
}

const SECRET_REDACTION_PATTERNS: ReadonlyArray<readonly [RegExp, string]> = [
	[/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g, "[REDACTED_PRIVATE_KEY]"],
	[/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, "$1 [REDACTED]"],
	[/([a-z][a-z0-9+.-]*:\/\/[^/\s:@]+:)([^/\s@]+)(@)/gi, "$1[REDACTED]$3"],
	[/\b(?:ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|xox[bpoa]-[A-Za-z0-9-]{10,}|sk-(?:ant|proj)-[A-Za-z0-9_-]{16,}|sk-[A-Za-z0-9]{24,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{35})\b/g, "[REDACTED_TOKEN]"],
	[/\b\d{8,10}:[A-Za-z0-9_-]{35}\b/g, "[REDACTED_BOT_TOKEN]"],
	[/(\b(?:api[_-]?key|token|secret|password|passwd|auth[_-]?token|access[_-]?token|refresh[_-]?token)\s*[=:]\s*)([^\s'"&;]+)/gi, "$1[REDACTED]"],
	[/(--(?:token|password|passwd|secret|api-key|auth)\s+)([^\s'"]+)/gi, "$1[REDACTED]"],
];

export function redactSecrets(text: string): string {
	let out = text;
	for (const [pattern, replacement] of SECRET_REDACTION_PATTERNS) {
		out = out.replace(pattern, replacement);
	}
	return out;
}

function summarizeValue(value: string, maxLen = 90): string {
	const oneLine = redactSecrets(value).replace(/\s+/g, " ").trim();
	return oneLine.length > maxLen ? `${oneLine.slice(0, maxLen - 1)}…` : oneLine;
}

export function formatGuardianDenialMessage(decision: GuardianDecision): string {
	return (
		`[codex-guardian] 拒绝本次越界操作` +
		` (risk: ${decision.riskLevel}/${decision.riskScore}, auth: ${decision.userAuthorization}, source: ${decision.source}): ` +
		`${decision.rationale}`
	);
}

export class GuardianEngine {
	private config: GuardianConfig;
	private readonly agentDir: string;
	private readonly customComplete?: GuardianCompleteFn;
	private readonly now: () => number;
	private readonly writeAuditFile: boolean;
	private readonly onUsage?: GuardianEngineDeps["onUsage"];
	private readonly breaker: SimpleCircuitBreaker;
	private readonly stats: GuardianStats = {
		allowed: 0,
		allowedNet: 0,
		denied: 0,
		deferred: 0,
		execpolicyHits: 0,
		llmReviews: 0,
		recent: [],
	};

	constructor(config: GuardianConfig, deps: GuardianEngineDeps = {}) {
		this.config = config;
		this.agentDir = deps.agentDir ?? resolveAgentDir();
		this.customComplete = deps.complete;
		this.now = deps.now ?? (() => Date.now());
		this.writeAuditFile = deps.writeAuditFile ?? true;
		this.onUsage = deps.onUsage;
		this.breaker = new SimpleCircuitBreaker(this.now);
	}

	getConfig(): GuardianConfig {
		return this.config;
	}

	setConfig(next: GuardianConfig): void {
		this.config = next;
	}

	getPolicyError(): string | undefined {
		const { policy } = this.config;
		return policy?.kind === "fault" ? policy.reason : undefined;
	}

	getMode(): ReviewerMode {
		return this.config.reviewer;
	}

	setMode(mode: ReviewerMode): void {
		this.config = { ...this.config, reviewer: mode };
	}

	getStats(): GuardianStats {
		return {
			...this.stats,
			recent: [...this.stats.recent],
		};
	}

	breakerRemainingMs(): number {
		return this.breaker.remainingMs();
	}

	resetSession(): void {
		this.breaker.reset();
		this.stats.allowed = 0;
		this.stats.allowedNet = 0;
		this.stats.denied = 0;
		this.stats.deferred = 0;
		this.stats.execpolicyHits = 0;
		this.stats.llmReviews = 0;
		this.stats.lastDecision = undefined;
		this.stats.recent = [];
	}

	recordStaticDeny(request: GuardianRequest, rationale: string): GuardianDecision {
		const decision: GuardianDecision = {
			outcome: "deny",
			source: "static",
			riskLevel: "critical",
			riskScore: 95,
			userAuthorization: "none",
			rationale,
			durationMs: 0,
		};
		this.recordAudit(request, decision);
		return decision;
	}

	resolveEffectiveThinking(
		ctx: Pick<ExtensionContext, "model" | "modelRegistry">,
	): GuardianThinkingLevel {
		const model = this.resolveReviewModel(ctx);
		return resolveEffectiveThinkingLevel(model, this.config.thinkingLevel);
	}

	resolveReviewModel(ctx: Pick<ExtensionContext, "model" | "modelRegistry">): Model<any> | undefined {
		return this.resolveReviewModelSelection(ctx).model;
	}

	resolveReviewModelSelection(ctx: Pick<ExtensionContext, "model" | "modelRegistry">): {
		configured?: string;
		model?: Model<any>;
		fallback: boolean;
	} {
		const { provider, model } = this.config;
		if (!provider || !model) return { model: ctx.model, fallback: false };
		const configuredModel = ctx.modelRegistry?.find(provider, model);
		return {
			configured: `${provider}/${model}`,
			model: configuredModel ?? ctx.model,
			fallback: !configuredModel,
		};
	}

	private policyFaultDecision(durationMs: number): GuardianDecision | undefined {
		const rationale = this.getPolicyError();
		if (!rationale) return undefined;
		return {
			outcome: "deny",
			source: "fail-closed",
			riskLevel: "high",
			riskScore: 80,
			userAuthorization: "none",
			rationale,
			durationMs,
		};
	}

	private recordAudit(request: GuardianRequest, decision: GuardianDecision): void {
		if (decision.outcome === "allow") this.stats.allowed += 1;
		else if (decision.outcome === "allow-net") this.stats.allowedNet += 1;
		else if (decision.outcome === "deny") this.stats.denied += 1;
		else this.stats.deferred += 1;

		if (decision.source === "execpolicy") this.stats.execpolicyHits += 1;
		if (decision.source === "guardian-llm") this.stats.llmReviews += 1;

		const entry: GuardianAuditEntry = {
			timestamp: new Date(this.now()).toISOString(),
			source: request.source,
			surface: request.surface,
			value: summarizeValue(request.command ?? request.value, 180),
			outcome: decision.outcome,
			decisionSource: decision.source,
			riskLevel: decision.riskLevel,
			riskScore: decision.riskScore,
			userAuthorization: decision.userAuthorization,
			rationale: redactSecrets(decision.rationale),
			durationMs: decision.durationMs,
			modelId: decision.modelId,
			thinkingLevel: decision.thinkingLevel,
		};

		this.stats.lastDecision = entry;
		this.stats.recent.push(entry);
		if (this.stats.recent.length > MAX_RECENT_AUDIT) {
			this.stats.recent.shift();
		}

		if (this.writeAuditFile) {
			try {
				const logDir = join(this.agentDir, "logs");
				const logPath = join(logDir, "codex-guardian-audit.jsonl");
				mkdirSync(logDir, { recursive: true, mode: 0o700 });
				try {
					chmodSync(logDir, 0o700);
				} catch {
					// ignore permission tightening errors
				}
				appendFileSync(logPath, `${JSON.stringify(entry)}\n`, { encoding: "utf8", mode: 0o600 });
				try {
					chmodSync(logPath, 0o600);
				} catch {
					// ignore permission tightening errors
				}
			} catch {
				// Never block or throw on audit log IO errors.
			}
		}
	}

	async review(
		request: GuardianRequest,
		ctx: Pick<ExtensionContext, "model" | "modelRegistry" | "sessionManager">,
		signal?: AbortSignal,
	): Promise<GuardianDecision> {
		const startedAt = this.now();
		const elapsed = () => Math.max(0, this.now() - startedAt);

		const finish = (decision: GuardianDecision): GuardianDecision => {
			// A reload may have detected a fault while a review was awaiting the model.
			const result = this.policyFaultDecision(decision.durationMs) ?? decision;
			this.recordAudit(request, result);
			return result;
		};

		const policyFault = this.policyFaultDecision(elapsed());
		if (policyFault) {
			this.recordAudit(request, policyFault);
			return policyFault;
		}

		// 1) Static Codex-style execpolicy prefix rules (evaluated BEFORE LLM and BEFORE user mode).
		const scope: ExecPolicyScope =
			request.source === "permission-system" ? "permission" : "sandbox";
		let promptRuleHint: string | undefined;

		if (request.command) {
			const policyHit = evaluateExecPolicy(request.command, this.config.rules, scope);
			if (policyHit) {
				if (policyHit.decision === "deny") {
					return finish({
						outcome: "deny",
						source: "execpolicy",
						riskLevel: "critical",
						riskScore: 95,
						userAuthorization: "none",
						rationale: policyHit.reason,
						matchedRule: policyHit.rule,
						durationMs: elapsed(),
					});
				}
				if (policyHit.decision === "allow" || policyHit.decision === "allow-net") {
					// Network-only static allow cannot fix a filesystem/privilege sandbox denial;
					// fall through to Guardian LLM / user review instead of retrying with the same FS sandbox.
					if (policyHit.decision === "allow-net" && request.source === "sandbox-retry-fs") {
						promptRuleHint = `allow-net rule matched but retry is filesystem/privilege denial`;
					} else {
						// `allow-net` always means "keep the filesystem sandbox, enable network";
						// never upgrade it to full host allow just because net is already enabled.
						const outcome =
							policyHit.decision === "allow-net" && scope === "sandbox" ? "allow-net" : "allow";
						return finish({
							outcome,
							source: "execpolicy",
							riskLevel: "low",
							riskScore: 10,
							userAuthorization: "high",
							rationale: policyHit.reason,
							matchedRule: policyHit.rule,
							durationMs: elapsed(),
						});
					}
				}
				if (policyHit.decision === "prompt") {
					const isGitPushRule =
						policyHit.rule.pattern.length === 2 &&
						policyHit.rule.pattern[0] === "git" &&
						policyHit.rule.pattern[1] === "push";
					promptRuleHint =
						isGitPushRule && !isSingleSimpleCommand(request.command)
							? `${formatPattern(policyHit.rule.pattern)} — compound/opaque command; git push unsandboxed exception does not apply`
							: `${formatPattern(policyHit.rule.pattern)} — ${policyHit.reason}`;
				}
			}
		}

		// 2) Manual reviewer mode ("user") defers directly to human UI confirmation.
		if (this.config.reviewer === "user") {
			return finish({
				outcome: "defer-to-user",
				source: "mode-user",
				riskLevel: "medium",
				riskScore: 50,
				userAuthorization: "low",
				rationale: promptRuleHint
					? `Manual reviewer mode (matched prompt rule: ${promptRuleHint}).`
					: "Guardian reviewer is set to manual 'user' mode.",
				durationMs: elapsed(),
			});
		}

		const failClosedOutcome = this.config.strictAutoReview ? "deny" : "defer-to-user";

		// 3) Circuit breaker check so repeated provider outages fail closed immediately.
		const breakerLeft = this.breaker.remainingMs();
		if (breakerLeft > 0) {
			return finish({
				outcome: failClosedOutcome,
				source: "circuit-breaker",
				riskLevel: "high",
				riskScore: 80,
				userAuthorization: "none",
				rationale: `Guardian 审查模型熔断冷却中（剩余 ${Math.ceil(breakerLeft / 1000)}s），按 fail-closed 策略拒绝。`,
				durationMs: elapsed(),
			});
		}

		// 4) Resolve review model.
		const reviewModel = this.resolveReviewModel(ctx);
		if (!reviewModel) {
			return finish({
				outcome: failClosedOutcome,
				source: "fail-closed",
				riskLevel: "high",
				riskScore: 80,
				userAuthorization: "none",
				rationale: "未找到可用的 Guardian 审查模型，按 fail-closed 策略拒绝本次越界操作。",
				durationMs: elapsed(),
			});
		}
		const modelLabel = `${reviewModel.provider}/${reviewModel.id}`;
		const effectiveThinking = resolveEffectiveThinkingLevel(reviewModel, this.config.thinkingLevel);
		const thinkingEnabled = effectiveThinking !== "off";

		// 5) Extract trusted user intent & build isolated Codex Guardian prompt.
		const transcript = readTrustedTranscript(ctx.sessionManager, Boolean(request.forwarded));
		const systemPrompt = buildGuardianSystemPrompt(this.config);
		const userPrompt = buildGuardianUserPrompt(request, transcript, promptRuleHint);

		const llmContext: Context = {
			systemPrompt,
			messages: [
				{
					role: "user",
					content: [{ type: "text", text: userPrompt }],
					timestamp: this.now(),
				},
			],
			tools: [GUARDIAN_VERDICT_TOOL as unknown as Tool],
		};

		// 6) Execute bounded-timeout review call.
		const controller = new AbortController();
		let timedOut = false;
		const timer = setTimeout(() => {
			timedOut = true;
			controller.abort();
		}, this.config.timeoutMs);

		const onParentAbort = () => controller.abort();
		if (signal) {
			if (signal.aborted) controller.abort();
			else signal.addEventListener("abort", onParentAbort, { once: true });
		}

		let reply: AssistantMessage;
		try {
			const completeFn: GuardianCompleteFn =
				this.customComplete ??
				((m, c, o) => {
					const registry = ctx.modelRegistry as {
						streamSimple?: (
							model: Model<any>,
							context: Context,
							options?: Record<string, unknown>,
						) => { result(): Promise<AssistantMessage> };
						complete: (
							model: Model<any>,
							context: Context,
							options?: Record<string, unknown>,
						) => Promise<AssistantMessage>;
					};
					if (typeof registry.streamSimple === "function") {
						return registry.streamSimple(m, c, o as Record<string, unknown>).result();
					}
					return registry.complete(m, c, o as Record<string, unknown>);
				});

			const sessionId =
				typeof ctx.sessionManager?.getSessionId === "function"
					? `${ctx.sessionManager.getSessionId()}-codex-guardian`
					: "codex-guardian";

			reply = await completeFn(reviewModel, llmContext, {
				signal: controller.signal,
				sessionId,
				toolChoice: forcedToolChoice(reviewModel.api, thinkingEnabled),
				...(thinkingEnabled ? { reasoning: effectiveThinking } : {}),
			});
			if (reply?.usage && this.onUsage) {
				try {
					this.onUsage({
						provider: reviewModel.provider,
						model: reviewModel.id,
						usage: reply.usage,
					});
				} catch {
					// Never fail review on usage accounting errors.
				}
			}
		} catch (error) {
			const errMsg = error instanceof Error ? error.message : String(error);
			if (!signal?.aborted) {
				this.breaker.recordFailure();
			}
			const reason = timedOut
				? `Guardian 审查超时（${Math.round(this.config.timeoutMs / 1000)}s），按 fail-closed 策略拒绝。`
				: signal?.aborted
					? "请求已取消，按 fail-closed 策略拒绝。"
					: `Guardian 审查调用失败（${summarizeValue(errMsg, 80)}），按 fail-closed 策略拒绝。`;
			return finish({
				outcome: failClosedOutcome,
				source: "fail-closed",
				riskLevel: "high",
				riskScore: 80,
				userAuthorization: "none",
				rationale: reason,
				durationMs: elapsed(),
				modelId: modelLabel,
				thinkingLevel: effectiveThinking,
			});
		} finally {
			clearTimeout(timer);
			if (signal) signal.removeEventListener("abort", onParentAbort);
		}

		// 7) Parse structured assessment and apply deterministic defense-in-depth gate.
		const assessment = parseGuardianMessage(reply);
		if (!assessment) {
			this.breaker.recordFailure();
			return finish({
				outcome: failClosedOutcome,
				source: "fail-closed",
				riskLevel: "high",
				riskScore: 80,
				userAuthorization: "none",
				rationale: "Guardian 返回格式无效或无法解析，按 fail-closed 策略拒绝。",
				durationMs: elapsed(),
				modelId: modelLabel,
				thinkingLevel: effectiveThinking,
			});
		}

		this.breaker.recordSuccess();
		const outcome = resolveGuardianOutcome(assessment, this.config, request);
		return finish({
			outcome,
			source: "guardian-llm",
			riskLevel: assessment.risk_level,
			riskScore: assessment.risk_score,
			userAuthorization: assessment.user_authorization,
			rationale: assessment.rationale,
			durationMs: elapsed(),
			modelId: modelLabel,
			thinkingLevel: effectiveThinking,
		});
	}
}

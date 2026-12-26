import { createHash } from "node:crypto";
import { appendFileSync, chmodSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import type { AssistantMessage, Context, Model, Tool } from "@earendil-works/pi-ai";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { resolveAgentDir, resolveEffectiveThinkingLevel } from "./config.ts";
import { evaluateExecPolicy, formatPattern, isSingleSimpleCommand } from "./execpolicy.ts";
import { isPathInside } from "./external-write-gate.ts";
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
	GuardianSessionGrantOutcome,
	GuardianStats,
	GuardianThinkingLevel,
	ReviewerMode,
} from "./types.ts";

const MAX_RECENT_AUDIT = 30;
const BREAKER_FAILURE_THRESHOLD = 3;
const BREAKER_COOLDOWN_MS = 30_000;

function sessionCommandGrantKey(cwd: string, command: string): string {
	return JSON.stringify([cwd, command]);
}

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
	[/(\b(?:cookie|set-cookie)\s*:\s*)[^\r\n'"]+/gi, "$1[REDACTED]"],
	[/(\b(?:[a-z0-9]+_)*(?:api_?key|token|secret|password|passwd)\s*=\s*)(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s'"&;]+)/gi, "$1[REDACTED]"],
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

export function confirmationDetails(decision: GuardianDecision): string {
	if (decision.source === "mode-user") return "";
	const label = decision.source === "guardian-llm"
		? `人工确认 · 风险 ${decision.riskLevel}/${decision.riskScore} · 授权 ${decision.userAuthorization}`
		: "Guardian 未完成审查，请人工核对权限";
	return `${label}\n${summarizeValue(decision.rationale, 180)}\n`;
}

export function formatGuardianDenialMessage(decision: GuardianDecision): string {
	return (
		`[codex-guardian] 拒绝本次越界操作` +
		` (risk: ${decision.riskLevel}/${decision.riskScore}, auth: ${decision.userAuthorization}, source: ${decision.source}): ` +
		`${decision.rationale}`
	);
}

type ReviewContext = Pick<ExtensionContext, "model" | "modelRegistry" | "sessionManager"> &
	Partial<Pick<ExtensionContext, "mode" | "hasUI">>;

function emptyStats(): GuardianStats {
	return {
		allowed: 0, allowedNet: 0, denied: 0, deferred: 0, execpolicyHits: 0, llmReviews: 0,
		modelCalls: 0, modelFailures: 0, modelMs: 0, usageReports: 0,
		inputTokens: 0, outputTokens: 0, cacheRead: 0, cacheWrite: 0,
		afterModelDeferred: 0, repeatedDenials: 0, delegated: 0, cappedAfterModel: 0, prompts: 0, merged: 0, reused: 0, recent: [],
	};
}

export class GuardianEngine {
	private config: GuardianConfig;
	private readonly agentDir: string;
	private readonly customComplete?: GuardianCompleteFn;
	private readonly now: () => number;
	private readonly writeAuditFile: boolean;
	private readonly onUsage?: GuardianEngineDeps["onUsage"];
	private readonly breaker: SimpleCircuitBreaker;
	private stats = emptyStats();
	private turn = 0;
	private lastDenial?: { key: string; until: number; decision: GuardianDecision };
	private readonly pending = new Map<string, { signal?: AbortSignal; result: Promise<GuardianDecision> }>();
	private readonly sessionCommandGrants = new Map<string, GuardianSessionGrantOutcome>();
	private readonly sessionPathGrants = new Map<string, { recursive: boolean }>();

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

	endTurn(): void {
		this.turn++;
		this.lastDenial = undefined;
		this.pending.clear();
	}

	setConfig(next: GuardianConfig): void {
		const hadPolicyFault = Boolean(this.getPolicyError());
		this.endTurn();
		this.config = next;
		if (hadPolicyFault || this.getPolicyError()) this.clearSessionGrants();
	}

	getPolicyError(): string | undefined {
		const { policy } = this.config;
		return policy?.kind === "fault" ? policy.reason : undefined;
	}

	getMode(): ReviewerMode {
		return this.config.reviewer;
	}

	setMode(mode: ReviewerMode): void {
		this.setConfig({ ...this.config, reviewer: mode });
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
		this.endTurn();
		this.stats = emptyStats();
		this.clearSessionGrants();
	}

	recordSessionCommandGrant(
		command: string,
		cwd: string,
		outcome: GuardianSessionGrantOutcome,
	): void {
		if (!command.trim() || this.getPolicyError()) return;
		this.sessionCommandGrants.set(sessionCommandGrantKey(cwd, command), outcome);
	}

	recordSessionPathGrant(path: string, recursive = false): void {
		if (!path || this.getPolicyError()) return;
		const existing = this.sessionPathGrants.get(path);
		if (!existing || (recursive && !existing.recursive)) {
			this.sessionPathGrants.set(path, { recursive });
		}
	}

	hasSessionPathGrant(candidate: string): boolean {
		if (!candidate) return false;
		for (const [root, info] of this.sessionPathGrants) {
			if (candidate === root || (info.recursive && isPathInside(candidate, root))) return true;
		}
		return false;
	}

	clearSessionGrants(): void {
		this.sessionCommandGrants.clear();
		this.sessionPathGrants.clear();
	}

	recordPrompt(): void {
		this.stats.prompts++;
	}

	recordCappedAllow(): void {
		this.stats.cappedAfterModel++;
	}

	recordGrantReuse(): void {
		this.stats.reused++;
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

	async review(request: GuardianRequest, ctx: ReviewContext, signal?: AbortSignal): Promise<GuardianDecision> {
		// Share only the same live request, never a completed allow or a similar-looking command.
		const session = ctx.sessionManager?.getSessionId?.();
		const leaf = ctx.sessionManager?.getLeafId?.();
		if (!request.requestId || !session || !leaf || request.forwarded || signal?.aborted) {
			return this.reviewOnce(request, ctx, signal);
		}
		const key = createHash("sha256").update(JSON.stringify([
			session, leaf, request, ctx.mode, ctx.hasUI, ctx.model?.provider, ctx.model?.id,
		])).digest("hex");
		const active = this.pending.get(key);
		if (active && active.signal === signal) {
			this.stats.merged++;
			return { ...await active.result };
		}
		const result = this.reviewOnce(request, ctx, signal);
		this.pending.set(key, { signal, result });
		try {
			return await result;
		} finally {
			if (this.pending.get(key)?.result === result) this.pending.delete(key);
		}
	}

	private async reviewOnce(request: GuardianRequest, ctx: ReviewContext, signal?: AbortSignal): Promise<GuardianDecision> {
		const stats = this.stats;
		const config = this.config;
		const turn = this.turn;
		const startedAt = this.now();
		let modelCalled = false;
		const elapsed = () => Math.max(0, this.now() - startedAt);

		const finish = (decision: GuardianDecision): GuardianDecision => {
			// A reload may have detected a fault while a review was awaiting the model.
			const obsolete = stats !== this.stats || config !== this.config || turn !== this.turn;
			const result = this.policyFaultDecision(decision.durationMs) ?? (signal?.aborted || obsolete
				? { ...decision, outcome: "deny" as const, rationale: obsolete ? "会话或策略已变更，旧裁决失效。" : "请求已取消。" }
				: decision);
			if (modelCalled && result.outcome === "defer-to-user") stats.afterModelDeferred++;
			if (stats === this.stats) this.recordAudit(request, result);
			return result;
		};

		const policyFault = this.policyFaultDecision(elapsed());
		if (policyFault) {
			this.recordAudit(request, policyFault);
			return policyFault;
		}

		if (signal?.aborted) return finish({
			outcome: "deny", source: "static", riskLevel: "low", riskScore: 0,
			userAuthorization: "none", rationale: "请求已取消。", durationMs: elapsed(),
		});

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

		// 1b) Reuse explicit human session grants within the same conversation.
		if (!request.forwarded && !signal?.aborted) {
			if (request.source === "external-write" && request.value) {
				if (this.hasSessionPathGrant(request.value)) {
					this.recordGrantReuse();
					return finish({
						outcome: "allow",
						source: "session-grant",
						riskLevel: "low",
						riskScore: 5,
						userAuthorization: "high",
						rationale: "本会话此前已人工允许此路径，跳过审查。",
						durationMs: elapsed(),
					});
				}
			} else if (request.command) {
				const grant = this.sessionCommandGrants.get(
					sessionCommandGrantKey(request.cwd, request.command),
				);
				if (grant && !(grant === "allow-net" && request.source === "sandbox-retry-fs")) {
					this.recordGrantReuse();
					return finish({
						outcome: grant,
						source: "session-grant",
						riskLevel: "low",
						riskScore: 5,
						userAuthorization: "high",
						rationale: grant === "allow-net"
							? "本会话此前已人工允许此命令仅联网重试，跳过审查。"
							: "本会话此前已人工允许此命令，跳过审查。",
						durationMs: elapsed(),
					});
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

		// Keep the permission system's own decision chain in charge of non-delegable file asks.
		if (request.source === "permission-system" && request.delegationCapped && !request.command &&
			!request.forwarded && !request.requesterAgentName && this.config.profile === "local" &&
			ctx.mode === "tui" && ctx.hasUI) {
			stats.delegated++;
			return finish({
				outcome: "defer-to-user", source: "static", riskLevel: "medium", riskScore: 50,
				userAuthorization: "none", rationale: "路径权限不能由 AI 放行，交回权限系统，未调用模型。",
				durationMs: elapsed(),
			});
		}

		// Only direct interactive callers prompt on defer. Permission authorizers may delegate instead.
		const canConfirm = this.config.profile === "local" && ctx.mode === "tui" && ctx.hasUI &&
			!request.forwarded && (request.source === "external-write" || request.source === "sandbox-explicit" ||
				request.source === "sandbox-retry-net" || request.source === "sandbox-retry-fs");
		const transcript = readTrustedTranscript(ctx.sessionManager, Boolean(request.forwarded));
		const interactive = canConfirm && transcript.available;
		const failClosedOutcome = this.config.strictAutoReview && !interactive ? "deny" : "defer-to-user";

		// 3) Circuit breaker check so repeated provider outages fail closed immediately.
		const breakerLeft = this.breaker.remainingMs();
		if (breakerLeft > 0) {
			return finish({
				outcome: failClosedOutcome,
				source: "circuit-breaker",
				riskLevel: "high",
				riskScore: 80,
				userAuthorization: "none",
				rationale: `Guardian 审查模型熔断冷却中（剩余 ${Math.ceil(breakerLeft / 1000)}s）。`,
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
				rationale: "未找到可用的 Guardian 审查模型。",
				durationMs: elapsed(),
			});
		}
		const modelLabel = `${reviewModel.provider}/${reviewModel.id}`;
		const effectiveThinking = resolveEffectiveThinkingLevel(reviewModel, this.config.thinkingLevel);
		const thinkingEnabled = effectiveThinking !== "off";

		// 5) Build isolated Codex Guardian prompt.
		// A repeated, unchanged refusal need not trigger a second paid review.
		// Only keep the last model denial for this turn. Never replay grants or provider failures.
		const denialKey = interactive && request.source === "sandbox-explicit" && request.toolName === "bash"
			? createHash("sha256").update(JSON.stringify([
				ctx.sessionManager.getSessionId(), modelLabel, { ...request, requestId: undefined }, transcript,
			])).digest("hex") : undefined;
		if (denialKey && this.lastDenial?.key === denialKey && this.now() < this.lastDenial.until) {
			stats.repeatedDenials++;
			return finish({ ...this.lastDenial.decision, source: "static", durationMs: elapsed(),
				rationale: "本轮相同请求刚被拒绝，未重复调用模型。" + this.lastDenial.decision.rationale });
		}
		const systemPrompt = buildGuardianSystemPrompt(this.config);
		// Redact before field truncation and XML escaping. Keep the original input for local rules and identity.
		const userPrompt = buildGuardianUserPrompt({
			...request,
			cwd: redactSecrets(request.cwd),
			value: redactSecrets(request.value),
			command: request.command && redactSecrets(request.command),
			justification: request.justification && redactSecrets(request.justification),
			sandboxError: request.sandboxError && redactSecrets(request.sandboxError),
			evidence: request.evidence?.map(item => ({
				label: redactSecrets(item.label), text: redactSecrets(item.text),
				detail: item.detail && redactSecrets(item.detail),
			})),
		}, { ...transcript, messages: transcript.messages.map(redactSecrets) }, promptRuleHint);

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

		const modelStart = this.now();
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

			stats.modelCalls++;
			modelCalled = true;
			reply = await completeFn(reviewModel, llmContext, {
				signal: controller.signal,
				sessionId,
				toolChoice: forcedToolChoice(reviewModel.api, thinkingEnabled),
				...(thinkingEnabled ? { reasoning: effectiveThinking } : {}),
			});
			if (reply?.usage) {
				stats.usageReports++;
				stats.inputTokens += reply.usage.input ?? 0;
				stats.outputTokens += reply.usage.output ?? 0;
				stats.cacheRead += reply.usage.cacheRead ?? 0;
				stats.cacheWrite += reply.usage.cacheWrite ?? 0;
			}
			if (reply?.usage && this.onUsage && stats === this.stats) {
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
			if (!signal?.aborted && stats === this.stats && config === this.config) {
				if (modelCalled) stats.modelFailures++;
				this.breaker.recordFailure();
			}
			const reason = timedOut
				? `Guardian 审查超时（${Math.round(this.config.timeoutMs / 1000)}s）。`
				: signal?.aborted
					? "请求已取消，按 fail-closed 策略拒绝。"
					: `Guardian 审查调用失败（${summarizeValue(errMsg, 80)}）。`;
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
			if (modelCalled) stats.modelMs += Math.max(0, this.now() - modelStart);
			clearTimeout(timer);
			if (signal) signal.removeEventListener("abort", onParentAbort);
		}

		// 7) Parse structured assessment and apply deterministic defense-in-depth gate.
		const assessment = timedOut ? null : parseGuardianMessage(reply);
		if (!assessment) {
			if (stats === this.stats && config === this.config && !signal?.aborted) {
				stats.modelFailures++;
				this.breaker.recordFailure();
			}
			return finish({
				outcome: failClosedOutcome,
				source: "fail-closed",
				riskLevel: "high",
				riskScore: 80,
				userAuthorization: "none",
				rationale: timedOut ? "Guardian 审查超时。" : "Guardian 返回格式无效或无法解析。",
				durationMs: elapsed(),
				modelId: modelLabel,
				thinkingLevel: effectiveThinking,
			});
		}

		if (stats === this.stats && config === this.config && !signal?.aborted) this.breaker.recordSuccess();
		const outcome = resolveGuardianOutcome(assessment, this.config, request);
		const askUser = interactive && outcome === "deny" &&
			(assessment.user_authorization === "medium" || assessment.user_authorization === "high") &&
			((assessment.risk_level === "low" && assessment.risk_score <= 25) ||
				(assessment.risk_level === "medium" && this.config.maxAutoApproveRisk === "medium" &&
					assessment.risk_score >= 26 && assessment.risk_score <= 55));
		const decision = finish({
			outcome: askUser ? "defer-to-user" : outcome,
			source: "guardian-llm",
			riskLevel: assessment.risk_level,
			riskScore: assessment.risk_score,
			userAuthorization: assessment.user_authorization,
			rationale: askUser && assessment.recommended_scope !== "deny"
				? "自动放行条件未满足，请核对完整操作与授权范围。"
				: redactSecrets(assessment.rationale),
			durationMs: elapsed(),
			modelId: modelLabel,
			thinkingLevel: effectiveThinking,
		});
		if (denialKey && turn === this.turn && !signal?.aborted && decision.source === "guardian-llm") {
			this.lastDenial = decision.outcome === "deny"
				? { key: denialKey, until: this.now() + 30_000, decision: { ...decision } } : undefined;
		}
		return decision;
	}
}

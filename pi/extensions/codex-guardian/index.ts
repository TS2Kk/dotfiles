import { createHash } from "node:crypto";
import { dirname, sep } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { getGuardianArgumentCompletions, handleGuardianCommand } from "./command.ts";
import { loadGuardianConfig, resolveAgentDir, saveGlobalGuardianPatch } from "./config.ts";
import { confirmationDetails, formatGuardianDenialMessage, GuardianEngine, redactSecrets } from "./engine.ts";
import {
	createGuardianEntryRenderer,
	formatCompactDecisionLine,
	GUARDIAN_DECISION_ENTRY_TYPE,
} from "./entry-renderer.ts";
import { formatPattern } from "./execpolicy.ts";
import {
	assessExternalWriteTarget,
	isFileWriteTool,
} from "./external-write-gate.ts";
import {
	getPermissionsServiceFromGlobal,
	type GuardianService,
	type PermissionSystemAuthorizerVerdict,
	type PermissionSystemPromptDetails,
	publishGuardianService,
	SESSION_ALLOW_FILE_LABEL,
	unpublishGuardianService,
} from "./service.ts";
import type {
	GuardianDecision,
	GuardianDecisionEntryData,
	GuardianRequest,
	ReviewerMode,
} from "./types.ts";

export const AUTHORIZER_NAME = "codex-guardian";
export const STATUS_KEY = "codex-guardian";
const PERMISSIONS_READY_CHANNEL = "permissions:ready";

/**
 * `@gotgenes/pi-permission-system` caps any authorizer `allow` on the `path`
 * and `external_directory` surface families to `defer` unless the ask carries
 * the `nothing-on-disk` delegation license. Detect that so TUI notices
 * do not misleadingly claim automatic approval right before the human prompt.
 */
export function isDelegationCappedAllow(details: PermissionSystemPromptDetails): boolean {
	const surface = details.accessIntent?.surface ?? details.surface ?? undefined;
	if (!surface) return true;
	if (surface === "path" || surface.startsWith("path_")) return true;
	if (surface === "external_directory" || surface.startsWith("external_directory_")) {
		return details.accessIntent?.delegationLicense !== "nothing-on-disk";
	}
	return false;
}

function buildRequestFromPermissionDetails(
	details: PermissionSystemPromptDetails,
	cwd: string,
): GuardianRequest {
	const facts = details.payload?.request;
	const surface =
		details.accessIntent?.surface ??
		facts?.surface ??
		details.surface ??
		details.toolName ??
		"unknown";
	const toolName = facts?.toolName ?? details.toolName ?? null;
	const value =
		facts?.value ??
		details.command ??
		details.path ??
		details.target ??
		details.value ??
		surface;
	const isShellSurface =
		surface === "bash" ||
		toolName === "bash" ||
		toolName === "interactive_shell";
	const command = isShellSurface
		? (details.command ?? facts?.executedUnit ?? facts?.value ?? value)
		: undefined;
	const forwarded = Boolean(details.forwarding || facts?.requester?.forwarded);
	const requesterAgentName =
		details.forwarding?.requesterAgentName ??
		facts?.requester?.agentName ??
		details.agentName ??
		null;

	return {
		requestId: details.requestId,
		delegationCapped: Boolean(details.accessIntent?.surface && isDelegationCappedAllow(details) &&
			!details.command && !facts?.executedUnit && !details.ruleFloor &&
			(toolName === "read" || toolName === "write" || toolName === "edit") &&
			(!details.toolName || details.toolName === toolName) &&
			(!facts?.invokedToolName || facts.invokedToolName === toolName)),
		source: "permission-system",
		surface,
		toolName,
		command,
		value,
		cwd,
		forwarded,
		requesterAgentName,
		evidence: details.payload?.evidence,
	};
}

export function buildDecisionEntryData(
	request: GuardianRequest,
	decision: GuardianDecision,
	delegationCapped = false,
): GuardianDecisionEntryData | null {
	if (decision.outcome === "defer-to-user") return null;
	return {
		outcome: decision.outcome,
		decisionSource: decision.source,
		requestSource: request.source,
		surface: request.surface,
		toolName: request.toolName ?? null,
		target: redactSecrets(request.command ?? request.value),
		riskLevel: decision.riskLevel,
		riskScore: decision.riskScore,
		userAuthorization: decision.userAuthorization,
		rationale: redactSecrets(decision.rationale),
		durationMs: decision.durationMs,
		modelId: decision.modelId,
		thinkingLevel: decision.thinkingLevel,
		matchedPattern: decision.matchedRule ? formatPattern(decision.matchedRule.pattern) : undefined,
		delegationCapped: delegationCapped || undefined,
		timestamp: new Date().toISOString(),
	};
}

export default function codexGuardianExtension(pi: ExtensionAPI): void {
	const agentDir = resolveAgentDir();
	let activeCtx: ExtensionContext | undefined;
	let activeSessionId: string | undefined;
	let disposeAuthorizer: (() => void) | undefined;
	let managedPolicyExpected = false;
	let turnGrants = new Map<string, ReturnType<GuardianEngine["getConfig"]>>();
	const clearTurn = () => {
		turnGrants = new Map();
		engine.endTurn();
	};
	pi.on("agent_end", clearTurn);
	pi.on("input", clearTurn);
	pi.on("message_start", (event) => {
		if (event.message.role === "user") clearTurn();
	});

	const loadConfig = (ctx?: ExtensionContext) => {
		const config = loadGuardianConfig({
			agentDir,
			cwd: ctx?.cwd,
			projectTrusted: ctx?.isProjectTrusted?.() === true,
			managedPolicyExpected,
		});
		const { policy } = config;
		if (policy?.kind === "managed" || (policy?.kind === "fault" && policy.failure !== "missing")) {
			managedPolicyExpected = true;
		}
		return config;
	};

	const engine = new GuardianEngine(loadConfig(), {
		agentDir,
		onUsage: ({ provider, model, usage }) => {
			if (typeof pi.appendUsage === "function") {
				pi.appendUsage({ kind: "guardian", provider, model, usage });
			}
		},
	});

	if (typeof pi.registerEntryRenderer === "function") {
		pi.registerEntryRenderer<GuardianDecisionEntryData>(
			GUARDIAN_DECISION_ENTRY_TYPE,
			createGuardianEntryRenderer(),
		);
	}

	const reloadConfig = (ctx: ExtensionContext): void => {
		turnGrants.clear();
		engine.setConfig(loadConfig(ctx));
		const policyError = engine.getPolicyError();
		if (policyError) {
			if (ctx.hasUI) ctx.ui.notify(policyError, "error");
			else console.warn(`[codex-guardian] ${policyError}`);
		}
	};

	const refreshStatus = (ctx: ExtensionContext | undefined = activeCtx): void => {
		if (!ctx || ctx.mode !== "tui" || !ctx.hasUI) return;
		const mode = engine.getMode();
		const stats = engine.getStats();
		const totalAuto = stats.allowed + stats.allowedNet;
		const counts: string[] = [];
		if (totalAuto > 0) counts.push(`✓${totalAuto}`);
		if (stats.denied > 0) counts.push(`✗${stats.denied}`);
		const counter = counts.length > 0 ? ` ${counts.join(" ")}` : "";
		if (engine.getPolicyError()) {
			ctx.ui.setStatus(STATUS_KEY, ctx.ui.theme.fg("error", `✗ guardian:policy${counter}`));
		} else if (mode === "auto") {
			ctx.ui.setStatus(
				STATUS_KEY,
				ctx.ui.theme.fg("accent", `❖ guardian:auto${counter}`),
			);
		} else {
			ctx.ui.setStatus(
				STATUS_KEY,
				ctx.ui.theme.fg("muted", `◇ guardian:user${counter}`),
			);
		}
	};

	const emitDecisionNotice = (
		ctx: Pick<ExtensionContext, "mode" | "hasUI" | "ui"> | undefined,
		request: GuardianRequest,
		decision: GuardianDecision,
		delegationCapped = false,
	): void => {
		if (!ctx || ctx.mode !== "tui" || !ctx.hasUI) return;
		const entryData = buildDecisionEntryData(request, decision, delegationCapped);
		if (!entryData) return;

		if (typeof pi.appendEntry === "function") {
			pi.appendEntry(GUARDIAN_DECISION_ENTRY_TYPE, entryData);
			return;
		}
		ctx.ui.notify(
			formatCompactDecisionLine(entryData),
			entryData.outcome === "deny" ? "warning" : "info",
		);
	};

	const service: GuardianService = {
		async review(request, ctx, signal) {
			const decision = await engine.review(request, ctx, signal);
			refreshStatus(activeCtx);
			emitDecisionNotice(ctx, request, decision);
			return decision;
		},
		getMode() {
			return engine.getMode();
		},
		setMode(mode: ReviewerMode, persist = false) {
			engine.setMode(mode);
			if (persist) {
				try {
					saveGlobalGuardianPatch({ reviewer: mode }, agentDir);
				} catch {
					// ignore
				}
			}
			refreshStatus(activeCtx);
		},
		getConfig() {
			return engine.getConfig();
		},
		recordPrompt() {
			engine.recordPrompt();
		},
		recordSessionCommandGrant(command, cwd, outcome) {
			engine.recordSessionCommandGrant(command, cwd, outcome);
		},
		recordSessionPathGrant(path, recursive = false) {
			engine.recordSessionPathGrant(path, recursive);
		},
		getStats() {
			return engine.getStats();
		},
	};

	const registerWithPermissionSystem = (sessionId: string | undefined): void => {
		if (disposeAuthorizer || !sessionId) return;
		const permService = getPermissionsServiceFromGlobal(sessionId);
		if (!permService) return;

		try {
			disposeAuthorizer = permService.registerAuthorizer(
				AUTHORIZER_NAME,
				async (details, _query, log): Promise<PermissionSystemAuthorizerVerdict> => {
					const ctx = activeCtx;
					if (!ctx) {
						const policyError = engine.getPolicyError();
						return policyError || engine.getConfig().strictAutoReview
							? { kind: "deny", reason: `[codex-guardian] ${policyError ?? "无活动会话上下文，按 fail-closed 策略拒绝。"}` }
							: { kind: "defer" };
					}

					const req = buildRequestFromPermissionDetails(details, ctx.cwd);
					// Keep the normal review path for uncertain or protected targets.
					if (req.delegationCapped) {
						const target = assessExternalWriteTarget(details.path ?? req.value, ctx.cwd);
						if (target.hardDenied || target.boundaryReason?.startsWith("Unable")) req.delegationCapped = false;
					}
					const decision = await engine.review(req, ctx, ctx.signal);
					const delegationCapped = isDelegationCappedAllow(details) &&
						(decision.outcome === "allow" || decision.outcome === "allow-net" ||
							(decision.outcome === "defer-to-user" && decision.source === "static"));
					refreshStatus(ctx);
					if (delegationCapped && decision.source === "guardian-llm" &&
						(decision.outcome === "allow" || decision.outcome === "allow-net")) engine.recordCappedAllow();
					emitDecisionNotice(ctx, req, decision, delegationCapped);

					log.review("codex_guardian_decision", {
						requestId: details.requestId,
						outcome: decision.outcome,
						source: decision.source,
						riskLevel: decision.riskLevel,
						riskScore: decision.riskScore,
						userAuthorization: decision.userAuthorization,
						rationale: decision.rationale,
						durationMs: decision.durationMs,
						modelId: decision.modelId,
						thinkingLevel: decision.thinkingLevel,
						delegationCapped,
					});

					if (decision.outcome === "allow" || decision.outcome === "allow-net") {
						return { kind: "allow" };
					}
					if (decision.outcome === "deny") {
						return { kind: "deny", reason: formatGuardianDenialMessage(decision) };
					}
					return { kind: "defer" };
				},
			);
		} catch (error) {
			const msg = error instanceof Error ? error.message : String(error);
			console.warn(`[codex-guardian] failed to register authorizer: ${msg}`);
		}
	};

	const activateSession = (ctx: ExtensionContext): void => {
		if (activeSessionId && activeSessionId !== ctx.sessionManager.getSessionId()) {
			unpublishGuardianService(activeSessionId, service);
			disposeAuthorizer?.();
			disposeAuthorizer = undefined;
			engine.resetSession();
		}
		activeCtx = ctx;
		activeSessionId = ctx.sessionManager.getSessionId();
		reloadConfig(ctx);
		publishGuardianService(activeSessionId, service);
		registerWithPermissionSystem(activeSessionId);
		refreshStatus(ctx);
	};

	// Codex-style authoritative external-write gate for host file tools (`write` / `edit`)
	// that do not run inside `codex-sandbox`'s bubblewrap kernel sandbox.
	pi.on("tool_call", async (event, ctx) => {
		if (!isFileWriteTool(event.toolName)) return undefined;
		const inputObj = event.input as { path?: unknown; content?: unknown } | undefined;
		const rawPath = typeof inputObj?.path === "string" ? inputObj.path : "";
		if (!rawPath.trim()) return undefined;

		const check = assessExternalWriteTarget(rawPath, ctx.cwd);
		if (check.hardDenied) {
			const reasonText = check.hardDenyReason ?? "受保护路径禁止写入。";
			const req: GuardianRequest = {
				requestId: event.toolCallId,
				source: "external-write",
				surface: "external_directory_write",
				toolName: event.toolName,
				value: check.canonicalPath,
				cwd: ctx.cwd,
			};
			const decision = engine.recordStaticDeny(req, reasonText);
			refreshStatus(ctx);
			emitDecisionNotice(ctx, req, decision);
			return { block: true, reason: `[codex-guardian] 拒绝写入受保护路径: ${reasonText}` };
		}
		if (!check.needsReview) return undefined;

		// An explicit exact grant is local to this user turn. Do not retain file contents.
		const config = engine.getConfig();
		const currentTurn = turnGrants;
		const exactKey = ctx.mode === "tui" && ctx.hasUI && config.profile === "local" &&
			check.lexicalPath === check.canonicalPath && !check.boundaryReason?.startsWith("Unable") &&
			((event.toolName === "write" && typeof inputObj?.content === "string") ||
				(event.toolName === "edit" && Array.isArray((event.input as { edits?: unknown }).edits)))
			? createHash("sha256").update(JSON.stringify([
				ctx.sessionManager.getSessionId(), ctx.cwd, event.toolName, check.canonicalPath, event.input,
			])).digest("hex") : undefined;
		if (!engine.getPolicyError() && !ctx.signal?.aborted) {
			if (exactKey && turnGrants.get(exactKey) === config) {
				engine.recordGrantReuse();
				return undefined;
			}
			if (engine.hasSessionPathGrant(check.canonicalPath)) {
				engine.recordGrantReuse();
				return undefined;
			}
		}

		const evidence: Array<{ label: string; text: string; detail?: string }> = [
			{ label: "tool", text: event.toolName },
			{ label: "resolved_path", text: check.canonicalPath },
		];
		if (check.lexicalPath !== check.canonicalPath) {
			evidence.push({
				label: "lexical_path",
				text: check.lexicalPath,
				detail: "symlink resolved",
			});
		}
		if (check.boundaryReason) {
			evidence.push({ label: "boundary", text: check.boundaryReason });
		}
		if (event.toolName === "write" && typeof inputObj?.content === "string") {
			evidence.push({
				label: "content_bytes",
				text: `${Buffer.byteLength(inputObj.content, "utf8")} bytes`,
			});
		}

		const req: GuardianRequest = {
			// Include all edit/write arguments in the in-flight identity without sending them to the reviewer.
			requestId: event.toolCallId && createHash("sha256")
				.update(JSON.stringify([event.toolCallId, event.input])).digest("hex"),
			source: "external-write",
			surface: "external_directory_write",
			toolName: event.toolName,
			value: check.canonicalPath,
			cwd: ctx.cwd,
			evidence,
		};

		const decision = await engine.review(req, ctx, ctx.signal);
		refreshStatus(ctx);
		emitDecisionNotice(ctx, req, decision);

		if (decision.outcome === "allow" || decision.outcome === "allow-net") {
			return undefined;
		}
		if (decision.outcome === "deny") {
			return { block: true, reason: formatGuardianDenialMessage(decision) };
		}

		// Manual mode or an interactive review fallback.
		if (!ctx.hasUI) {
			return {
				block: true,
				reason: "[codex-guardian] 外部路径写入需要交互确认（当前无 UI）。",
			};
		}
		const targetDir = dirname(check.canonicalPath);
		const title = `${confirmationDetails(decision)}External file write (${event.toolName})\n${check.canonicalPath}`;
		const allowExact = "Allow identical input for this file until next user message or turn end";
		const options: string[] = ["Allow once"];
		if (exactKey) options.push(allowExact);
		if (targetDir && targetDir !== sep) {
			options.push(`Allow writes under "${targetDir}/*" for this session`);
		}
		options.push(SESSION_ALLOW_FILE_LABEL, "Deny");
		engine.recordPrompt();
		const choice = await ctx.ui.select(title, options, {
			signal: ctx.signal,
			blockedKind: "permission",
		});
		const policyError = engine.getPolicyError();
		if (policyError) return { block: true, reason: `[codex-guardian] ${policyError}` };
		if (currentTurn !== turnGrants || config !== engine.getConfig() || ctx.signal?.aborted || !choice || !options.includes(choice) || choice === "Deny") {
			return { block: true, reason: "User denied external file write." };
		}
		if (choice === allowExact && exactKey) turnGrants.set(exactKey, config);
		if (choice === SESSION_ALLOW_FILE_LABEL) {
			engine.recordSessionPathGrant(check.canonicalPath, false);
		}
		if (choice.startsWith("Allow writes under ")) {
			engine.recordSessionPathGrant(targetDir, true);
		}
		return undefined;
	});

	pi.events.on(PERMISSIONS_READY_CHANNEL, (event: unknown) => {
		const sessionId = (event as { sessionId?: unknown } | undefined)?.sessionId;
		if (typeof sessionId === "string" && sessionId.length > 0 && sessionId === activeSessionId) {
			registerWithPermissionSystem(sessionId);
		}
	});

	pi.on("session_start", (_event, ctx) => {
		activateSession(ctx);
	});

	pi.on("session_switch", (_event, ctx) => {
		activateSession(ctx);
	});

	pi.on("model_select", (_event, ctx) => {
		activeCtx = ctx;
		refreshStatus(ctx);
	});

	pi.on("session_shutdown", () => {
		if (activeCtx?.mode === "tui" && activeCtx.hasUI) {
			activeCtx.ui.setStatus(STATUS_KEY, undefined);
		}
		disposeAuthorizer?.();
		disposeAuthorizer = undefined;
		unpublishGuardianService(activeSessionId, service);
		activeSessionId = undefined;
		clearTurn();
		activeCtx = undefined;
		engine.resetSession();
	});

	pi.registerCommand("guardian", {
		description: "Codex Guardian 自动审批设置与控制",
		getArgumentCompletions: getGuardianArgumentCompletions,
		handler: async (args, ctx) => {
			await handleGuardianCommand(args, ctx, {
				engine,
				agentDir,
				reloadConfig: (c) => reloadConfig(c),
				refreshStatus: (c) => refreshStatus(c),
			});
		},
	});
}

import { dirname, sep } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { handleGuardianCommand } from "./command.ts";
import { loadGuardianConfig, resolveAgentDir, saveGlobalGuardianPatch } from "./config.ts";
import { formatGuardianDenialMessage, GuardianEngine } from "./engine.ts";
import {
	assessExternalWriteTarget,
	isFileWriteTool,
	isPathInside,
} from "./external-write-gate.ts";
import {
	getPermissionsServiceFromGlobal,
	type GuardianService,
	type PermissionSystemAuthorizerVerdict,
	type PermissionSystemPromptDetails,
	publishGuardianService,
	unpublishGuardianService,
} from "./service.ts";
import type { GuardianDecision, GuardianRequest, ReviewerMode } from "./types.ts";

export const AUTHORIZER_NAME = "codex-guardian";
export const STATUS_KEY = "codex-guardian";
const PERMISSIONS_READY_CHANNEL = "permissions:ready";

function shortCmd(text: string, maxLen = 64): string {
	const oneLine = text.replace(/\s+/g, " ").trim();
	return oneLine.length > maxLen ? `${oneLine.slice(0, maxLen - 1)}…` : oneLine;
}

/**
 * `@gotgenes/pi-permission-system` caps any authorizer `allow` on the `path`
 * and `external_directory` surface families to `defer` unless the ask carries
 * the `nothing-on-disk` delegation license. Detect that so TUI notifications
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

export default function codexGuardianExtension(pi: ExtensionAPI): void {
	const agentDir = resolveAgentDir();
	let activeCtx: ExtensionContext | undefined;
	let activeSessionId: string | undefined;
	let disposeAuthorizer: (() => void) | undefined;
	const sessionAllowedExternalWriteDirs = new Set<string>();

	const engine = new GuardianEngine(loadGuardianConfig({ agentDir }), { agentDir });

	const isProjectTrusted = (ctx: ExtensionContext | undefined): boolean =>
		typeof ctx?.isProjectTrusted === "function" ? ctx.isProjectTrusted() : false;

	const reloadConfig = (ctx: ExtensionContext | undefined): void => {
		const next = loadGuardianConfig({
			agentDir,
			cwd: ctx?.cwd,
			projectTrusted: isProjectTrusted(ctx),
		});
		engine.setConfig(next);
	};

	const refreshStatus = (ctx: ExtensionContext | undefined = activeCtx): void => {
		if (!ctx || ctx.mode !== "tui" || !ctx.hasUI) return;
		const mode = engine.getMode();
		const stats = engine.getStats();
		const totalAuto = stats.allowed + stats.allowedNet;
		const counter =
			totalAuto > 0 || stats.denied > 0 ? ` ✓${totalAuto} ✗${stats.denied}` : "";
		if (mode === "auto") {
			ctx.ui.setStatus(
				STATUS_KEY,
				ctx.ui.theme.fg("accent", `⛨ guardian:auto${counter}`),
			);
		} else {
			ctx.ui.setStatus(
				STATUS_KEY,
				ctx.ui.theme.fg("muted", `⛨ guardian:user${counter}`),
			);
		}
	};

	const notifyDecision = (
		ctx: Pick<ExtensionContext, "mode" | "hasUI" | "ui"> | undefined,
		request: GuardianRequest,
		decision: GuardianDecision,
		delegationCapped = false,
	): void => {
		if (!ctx || ctx.mode !== "tui" || !ctx.hasUI) return;
		if (decision.outcome === "defer-to-user") return;
		const target = shortCmd(request.command ?? request.value);
		if (delegationCapped && (decision.outcome === "allow" || decision.outcome === "allow-net")) {
			ctx.ui.notify(
				`Guardian 预审通过 [${decision.riskLevel}/${decision.riskScore} · ${decision.source}]（外部/受保护路径需人工确认）: ${target}`,
				"info",
			);
		} else if (decision.outcome === "allow-net") {
			ctx.ui.notify(
				`Guardian 自动放行 [仅联网 · ${decision.riskLevel}/${decision.riskScore} · ${decision.source}]: ${target}`,
				"info",
			);
		} else if (decision.outcome === "allow") {
			ctx.ui.notify(
				`Guardian 自动放行 [${decision.riskLevel}/${decision.riskScore} · ${decision.source}]: ${target}`,
				"info",
			);
		} else if (decision.outcome === "deny") {
			ctx.ui.notify(
				`Guardian 拦截 [${decision.riskLevel}/${decision.riskScore} · ${decision.source}]: ${target} — ${decision.rationale}`,
				"warning",
			);
		}
	};

	const service: GuardianService = {
		async review(request, ctx, signal) {
			const decision = await engine.review(request, ctx, signal);
			refreshStatus(activeCtx);
			notifyDecision(ctx, request, decision);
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
						return engine.getConfig().strictAutoReview
							? { kind: "deny", reason: "[codex-guardian] 无活动会话上下文，按 fail-closed 策略拒绝。" }
							: { kind: "defer" };
					}

					const req = buildRequestFromPermissionDetails(details, ctx.cwd);
					const decision = await engine.review(req, ctx, ctx.signal);
					const delegationCapped =
						(decision.outcome === "allow" || decision.outcome === "allow-net") &&
						isDelegationCappedAllow(details);
					refreshStatus(ctx);
					notifyDecision(ctx, req, decision, delegationCapped);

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
			sessionAllowedExternalWriteDirs.clear();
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
			const msg = `[codex-guardian] 拒绝写入受保护路径: ${check.hardDenyReason}`;
			if (ctx.mode === "tui" && ctx.hasUI) {
				ctx.ui.notify(
					`Guardian 拦截 [critical · static]: ${shortCmd(check.canonicalPath)} — ${check.hardDenyReason}`,
					"warning",
				);
			}
			return { block: true, reason: msg };
		}
		if (!check.needsReview) return undefined;

		for (const allowedDir of sessionAllowedExternalWriteDirs) {
			if (isPathInside(check.canonicalPath, allowedDir)) {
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
			requestId: event.toolCallId,
			source: "external-write",
			surface: "external_directory_write",
			toolName: event.toolName,
			value: check.canonicalPath,
			cwd: ctx.cwd,
			evidence,
		};

		const decision = await engine.review(req, ctx, ctx.signal);
		refreshStatus(ctx);
		notifyDecision(ctx, req, decision);

		if (decision.outcome === "allow" || decision.outcome === "allow-net") {
			return undefined;
		}
		if (decision.outcome === "deny") {
			return { block: true, reason: formatGuardianDenialMessage(decision) };
		}

		// outcome === "defer-to-user" (manual /guardian user mode)
		if (!ctx.hasUI) {
			return {
				block: true,
				reason: "[codex-guardian] 外部路径写入需要交互确认（当前无 UI）。",
			};
		}
		const targetDir = dirname(check.canonicalPath);
		const title = `External file write (${event.toolName})\n${check.canonicalPath}`;
		const options =
			targetDir && targetDir !== sep
				? [
						"Allow once",
						`Allow writes under "${targetDir}/*" for this session`,
						"Deny",
					]
				: ["Allow once", "Deny"];
		const choice = await ctx.ui.select(title, options, {
			signal: ctx.signal,
			blockedKind: "permission",
		});
		if (!choice || choice === "Deny") {
			return { block: true, reason: "User denied external file write." };
		}
		if (choice.startsWith("Allow writes under ")) {
			sessionAllowedExternalWriteDirs.add(targetDir);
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
		activeCtx = undefined;
		sessionAllowedExternalWriteDirs.clear();
		engine.resetSession();
	});

	pi.registerCommand("guardian", {
		description: "Codex Guardian 自动审批控制 (auto | user | status | model | risk | check | log | reload)",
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

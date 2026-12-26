import { spawn } from "node:child_process";
import { constants as osConstants } from "node:os";
import {
	type BashOperations,
	createBashToolDefinition,
	createLocalBashOperations,
	type ExtensionAPI,
	type ExtensionContext,
	getShellConfig,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { confirmationDetails, formatGuardianDenialMessage, redactSecrets } from "./codex-guardian/engine.ts";
import {
	getGuardianService,
	guardianPromptStateChanged,
	SESSION_ALLOW_COMMAND_NETWORK_LABEL,
	SESSION_ALLOW_COMMAND_UNSANDBOXED_LABEL,
} from "./codex-guardian/service.ts";
import {
	buildBwrapArgs,
	buildSanitizedEnv,
	detectBwrapPath,
	isStandaloneOfflineCtfrunCommand,
} from "./shared/bwrap.ts";
import { classifySandboxFailure, shouldPreflightAllowNet } from "./shared/sandbox-policy.ts";

type SandboxMode = "workspace-write" | "workspace-write-net" | "off";

const sandboxBashSchema = Type.Object({
	command: Type.String({ description: "Shell command to execute" }),
	timeout: Type.Optional(Type.Number({ description: "Timeout in seconds (optional, no default timeout)" })),
	unsandboxed: Type.Optional(
		Type.Boolean({
			description:
				"Set true ONLY when the command genuinely needs host access outside the workspace-write sandbox (external network such as git push/curl/package install, writing outside the workspace+/tmp, or sudo). Reviewed by Codex Guardian auto-approval (or user prompt in manual mode).",
		}),
	),
	justification: Type.Optional(
		Type.String({
			description: "Short one-sentence reason why unsandboxed host execution is required (used with unsandboxed=true).",
		}),
	),
});

function createBwrapBashOperations(bwrapPath: string, allowNetwork: () => boolean): BashOperations {
	return {
		exec: async (command, cwd, { onData, signal, timeout, env }) => {
			if (signal?.aborted) {
				throw new Error("aborted");
			}
			const shellConfig = getShellConfig();
			const net = allowNetwork();
			const bwrapArgs = buildBwrapArgs(cwd, net);
			const transport = shellConfig.commandTransport ?? "argv";
			const commandFromStdin = transport === "stdin";
			const shellArgs = transport === "argv" ? [...shellConfig.args, command] : [...shellConfig.args];
			const childEnv = buildSanitizedEnv(env, net);

			const child = spawn(bwrapPath, [...bwrapArgs, shellConfig.shell, ...shellArgs], {
				cwd,
				detached: true,
				env: childEnv,
				stdio: [commandFromStdin ? "pipe" : "ignore", "pipe", "pipe"],
				windowsHide: true,
			});

			if (commandFromStdin) {
				child.stdin?.on("error", () => {});
				child.stdin?.end(command);
			}

			let timedOut = false;
			let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
			const killTree = () => {
				if (!child.pid) return;
				try {
					process.kill(-child.pid, "SIGKILL");
				} catch {
					try {
						child.kill("SIGKILL");
					} catch {
						// ignore
					}
				}
			};
			const onAbort = () => killTree();

			if (timeout !== undefined && Number.isFinite(timeout) && timeout > 0) {
				timeoutHandle = setTimeout(() => {
					timedOut = true;
					killTree();
				}, timeout * 1000);
			}
			if (signal) {
				if (signal.aborted) onAbort();
				else signal.addEventListener("abort", onAbort, { once: true });
			}

			child.stdout?.on("data", onData);
			child.stderr?.on("data", onData);

			try {
				const exitCode = await new Promise<number | null>((resolveExit, rejectExit) => {
					child.once("error", rejectExit);
					child.once("close", (code, sig) => {
						if (code !== null) {
							resolveExit(code);
						} else if (sig) {
							const sigNum = (osConstants.signals as Record<string, number>)[sig] ?? 0;
							resolveExit(128 + sigNum);
						} else {
							resolveExit(1);
						}
					});
				});

				if (signal?.aborted) throw new Error("aborted");
				if (timedOut) throw new Error(`timeout:${timeout}`);
				return { exitCode };
			} finally {
				if (timeoutHandle) clearTimeout(timeoutHandle);
				if (signal) signal.removeEventListener("abort", onAbort);
			}
		},
	};
}

function extractResultText(result: { content: ReadonlyArray<{ type: string; text?: string }> }): string {
	return result.content
		.filter((c) => c.type === "text" && typeof c.text === "string")
		.map((c) => c.text as string)
		.join("\n");
}

export default function codexSandboxExtension(pi: ExtensionAPI): void {
	const bwrapPath = detectBwrapPath();
	let mode: SandboxMode = bwrapPath ? "workspace-write" : "off";

	const updateStatus = (ctx: ExtensionContext | undefined): void => {
		if (!ctx || ctx.mode !== "tui" || !ctx.hasUI) return;
		if (!bwrapPath) {
			ctx.ui.setStatus("codex-sandbox", ctx.ui.theme.fg("warning", "⚠ no-bwrap"));
			return;
		}
		if (mode === "workspace-write") {
			ctx.ui.setStatus("codex-sandbox", ctx.ui.theme.fg("success", "⛨ sandbox"));
		} else if (mode === "workspace-write-net") {
			ctx.ui.setStatus("codex-sandbox", ctx.ui.theme.fg("warning", "⛨ sandbox+net"));
		} else {
			ctx.ui.setStatus("codex-sandbox", ctx.ui.theme.fg("error", "⚠ sandbox:off"));
		}
	};

	const hostOps = createLocalBashOperations();
	const sandboxOfflineOps = bwrapPath ? createBwrapBashOperations(bwrapPath, () => false) : hostOps;
	const sandboxNetOps = bwrapPath ? createBwrapBashOperations(bwrapPath, () => true) : hostOps;

	const baseCwd = process.cwd();
	const hostTool = createBashToolDefinition(baseCwd, { operations: hostOps });
	const sandboxOfflineTool = createBashToolDefinition(baseCwd, { operations: sandboxOfflineOps });
	const sandboxNetTool = createBashToolDefinition(baseCwd, { operations: sandboxNetOps });

	pi.registerTool({
		name: "bash",
		label: "Bash",
		description:
			`${hostTool.description} Runs inside a Linux bubblewrap kernel sandbox by default (workspace-write: filesystem read-only except cwd and /tmp, host secrets masked, external network disabled). Set unsandboxed=true with a brief justification ONLY when external network, writing outside cwd, or privileged host actions are genuinely required.`,
		promptSnippet: "Execute bash commands inside a Codex-style kernel sandbox (workspace-write, offline by default)",
		promptGuidelines: [
			"bash commands execute inside a Linux bubblewrap (bwrap) kernel sandbox by default: '/' is read-only, only the current workspace (with .git/hooks, .git/config, and .pi kept read-only) and a private tmpfs /tmp are writable, /run sockets & host secrets (~/.ssh, ~/.aws, auth.json, .env) are hidden, PID/IPC namespaces are isolated, and external network is disabled (localhost works).",
			"Run normal local dev, build, test, script, git read/local, and offline binary analysis commands directly without asking for permission.",
			"Only set unsandboxed=true (with a concise justification) when a command genuinely needs external network access (git push, curl/download, package install, remote target), writing outside the workspace, or privileged host commands (sudo). Boundary crossings are evaluated by Codex Guardian (or manual approval when /guardian user is active).",
		],
		parameters: sandboxBashSchema,
		outputSchema: hostTool.outputSchema,
		constrainedSampling: hostTool.constrainedSampling,
		renderCall: hostTool.renderCall,
		renderResult: hostTool.renderResult,
		async execute(toolCallId, params, signal, onUpdate, ctx) {
			const execParams = { command: params.command, timeout: params.timeout };

			// 1) Sandbox disabled or bwrap missing -> run directly on host.
			if (!bwrapPath || mode === "off") {
				return hostTool.execute(toolCallId, execParams, signal, onUpdate, ctx);
			}

			// 2) Standalone offline ctfrun/ctfdbg uses SUID firejail (cannot nest in bwrap no_new_privs)
			//    and is already its own strict offline sandbox.
			if (!params.unsandboxed && isStandaloneOfflineCtfrunCommand(params.command)) {
				return hostTool.execute(toolCallId, execParams, signal, onUpdate, ctx);
			}

			// 3) Model explicitly requested unsandboxed execution (Codex on-request escalation).
			if (params.unsandboxed) {
				let details = "";
				const sessionId = ctx.sessionManager?.getSessionId?.();
				const guardian = getGuardianService(sessionId);
				if (guardian) {
					const decision = await guardian.review(
						{
							requestId: toolCallId,
							source: "sandbox-explicit",
							surface: "bash",
							toolName: "bash",
							command: params.command,
							value: params.command,
							justification: params.justification,
							cwd: ctx.cwd,
							sandboxMode: mode,
						},
						ctx,
						signal,
					);
					if (decision.outcome === "allow-net") {
						return sandboxNetTool.execute(toolCallId, execParams, signal, onUpdate, ctx);
					}
					if (decision.outcome === "allow") {
						return hostTool.execute(toolCallId, execParams, signal, onUpdate, ctx);
					}
					if (decision.outcome === "deny") {
						throw new Error(formatGuardianDenialMessage(decision));
					}
					details = confirmationDetails(decision);
				}

				if (!ctx.hasUI) {
					throw new Error("Unsandboxed execution requires interactive approval (no UI available).");
				}
				const reason = params.justification?.trim() ? ` — ${redactSecrets(params.justification.trim())}` : "";
				const title = `${details}Sandbox escalation${reason}\n$ ${redactSecrets(params.command)}`;
				const options =
					mode === "workspace-write"
						? [
								"Allow once (unsandboxed)",
								"Allow with network only (once, keep file sandbox)",
								SESSION_ALLOW_COMMAND_UNSANDBOXED_LABEL,
								SESSION_ALLOW_COMMAND_NETWORK_LABEL,
								"Enable network for session (workspace-write-net)",
								"Disable sandbox for session (off)",
								"Deny",
							]
						: [
								"Allow once (unsandboxed)",
								SESSION_ALLOW_COMMAND_UNSANDBOXED_LABEL,
								"Disable sandbox for session (off)",
								"Deny",
							];
				const configBefore = guardian?.getConfig();
				guardian?.recordPrompt?.();
				const choice = await ctx.ui.select(title, options, {
					signal,
					blockedKind: "permission",
				});
				if (signal?.aborted || !choice || !options.includes(choice) || choice === "Deny" ||
					guardianPromptStateChanged(guardian, configBefore, sessionId,
						ctx.sessionManager?.getSessionId?.())) {
					throw new Error("User denied unsandboxed execution.");
				}
				if (choice.startsWith("Allow with network only")) {
					return sandboxNetTool.execute(toolCallId, execParams, signal, onUpdate, ctx);
				}
				if (choice === SESSION_ALLOW_COMMAND_UNSANDBOXED_LABEL) {
					guardian?.recordSessionCommandGrant?.(params.command, ctx.cwd, "allow");
					return hostTool.execute(toolCallId, execParams, signal, onUpdate, ctx);
				}
				if (choice === SESSION_ALLOW_COMMAND_NETWORK_LABEL) {
					guardian?.recordSessionCommandGrant?.(params.command, ctx.cwd, "allow-net");
					return sandboxNetTool.execute(toolCallId, execParams, signal, onUpdate, ctx);
				}
				if (choice.startsWith("Enable network for session")) {
					mode = "workspace-write-net";
					updateStatus(ctx);
					return sandboxNetTool.execute(toolCallId, execParams, signal, onUpdate, ctx);
				}
				if (choice.startsWith("Disable sandbox")) {
					mode = "off";
					updateStatus(ctx);
					return hostTool.execute(toolCallId, execParams, signal, onUpdate, ctx);
				}
				return hostTool.execute(toolCallId, execParams, signal, onUpdate, ctx);
			}

			// 4) Default: execute inside bwrap kernel sandbox (0 prompts, 0 judge latency).
			//    Static sandbox-scope allow-net rules (e.g. git fetch/pull/ls-remote) preflight
			//    through Guardian's deterministic execpolicy path (audited, no LLM) and start
			//    directly in the network-enabled sandbox instead of failing offline first.
			const sessionId = ctx.sessionManager?.getSessionId?.();
			const guardian = getGuardianService(sessionId);
			let preflightNet = false;
			if (
				mode === "workspace-write" &&
				guardian &&
				shouldPreflightAllowNet(params.command, guardian.getConfig())
			) {
				const decision = await guardian.review(
					{
						requestId: toolCallId,
						source: "sandbox-preflight-net",
						surface: "bash",
						toolName: "bash",
						command: params.command,
						value: params.command,
						cwd: ctx.cwd,
						sandboxMode: mode,
					},
					ctx,
					signal,
				);
				if (decision.outcome === "deny") {
					throw new Error(formatGuardianDenialMessage(decision));
				}
				preflightNet = decision.outcome === "allow-net";
			}
			const netEnabled = mode === "workspace-write-net" || preflightNet;
			const activeTool = netEnabled ? sandboxNetTool : sandboxOfflineTool;
			const result = await activeTool.execute(toolCallId, execParams, signal, onUpdate, ctx);
			const isFailed = Boolean((result as { isError?: boolean }).isError);
			if (!isFailed) {
				return result;
			}

			// 5) Automatic Codex-style escalation when sandbox kernel blocks network or write/priv.
			const outText = extractResultText(result);
			const denialKind = classifySandboxFailure(outText);
			if (!denialKind || signal?.aborted) {
				return result;
			}
			// Network was already enabled in this run: a network error is a real failure,
			// not a sandbox network denial. Never retry or escalate to the host.
			let retryDetails = "";
			if (denialKind === "network" && netEnabled) {
				return result;
			}

			if (guardian) {
				const decision = await guardian.review(
					{
						requestId: toolCallId,
						source: denialKind === "network" ? "sandbox-retry-net" : "sandbox-retry-fs",
						surface: "bash",
						toolName: "bash",
						command: params.command,
						value: params.command,
						cwd: ctx.cwd,
						sandboxMode: mode,
						sandboxError: outText.slice(-1500),
					},
					ctx,
					signal,
				);
				if (decision.outcome === "allow-net") {
					if (netEnabled) return result;
					return sandboxNetTool.execute(toolCallId, execParams, signal, onUpdate, ctx);
				}
				if (decision.outcome === "allow") {
					return hostTool.execute(toolCallId, execParams, signal, onUpdate, ctx);
				}
				if (decision.outcome === "deny") {
					return {
						...result,
						content: [
							{
								type: "text",
								text: `${outText}\n\n${formatGuardianDenialMessage(decision)}`,
							},
						],
					};
				}
				retryDetails = confirmationDetails(decision);
			}

			if (!ctx.hasUI) {
				return result;
			}

			const label = denialKind === "network" ? "network blocked" : "write/privilege blocked";
			const promptTitle = `${retryDetails}Sandbox (${label}) — retry?\n$ ${redactSecrets(params.command)}`;
			const options =
				denialKind === "network" && mode === "workspace-write"
					? [
							"Retry with network (once, keep file sandbox)",
							SESSION_ALLOW_COMMAND_NETWORK_LABEL,
							"Allow network for session (workspace-write-net)",
							"Retry fully unsandboxed (once)",
							SESSION_ALLOW_COMMAND_UNSANDBOXED_LABEL,
							"Keep blocked result",
						]
					: [
							"Retry unsandboxed (once)",
							SESSION_ALLOW_COMMAND_UNSANDBOXED_LABEL,
							"Disable sandbox for session (off)",
							"Keep blocked result",
						];

			const configBefore = guardian?.getConfig();
			guardian?.recordPrompt?.();
			const choice = await ctx.ui.select(promptTitle, options, {
				signal,
				blockedKind: "permission",
			});

			if (signal?.aborted || !choice || !options.includes(choice) || choice === "Keep blocked result" ||
				guardianPromptStateChanged(guardian, configBefore, sessionId,
					ctx.sessionManager?.getSessionId?.())) {
				const hint =
					denialKind === "network"
						? `\n\n[sandbox: blocked by ${mode} (--unshare-net); retry with unsandboxed=true if external network is required]`
						: `\n\n[sandbox: blocked by ${mode} (read-only outside workspace+/tmp); retry with unsandboxed=true if host access is required]`;
				return {
					...result,
					content: [{ type: "text", text: `${outText}${hint}` }],
				};
			}
			if (choice.startsWith("Retry with network")) {
				return sandboxNetTool.execute(toolCallId, execParams, signal, onUpdate, ctx);
			}
			if (choice === SESSION_ALLOW_COMMAND_NETWORK_LABEL) {
				guardian?.recordSessionCommandGrant?.(params.command, ctx.cwd, "allow-net");
				return sandboxNetTool.execute(toolCallId, execParams, signal, onUpdate, ctx);
			}
			if (choice === SESSION_ALLOW_COMMAND_UNSANDBOXED_LABEL) {
				guardian?.recordSessionCommandGrant?.(params.command, ctx.cwd, "allow");
				return hostTool.execute(toolCallId, execParams, signal, onUpdate, ctx);
			}
			if (choice.startsWith("Allow network for session")) {
				mode = "workspace-write-net";
				updateStatus(ctx);
				return sandboxNetTool.execute(toolCallId, execParams, signal, onUpdate, ctx);
			}
			if (choice.startsWith("Disable sandbox")) {
				mode = "off";
				updateStatus(ctx);
				return hostTool.execute(toolCallId, execParams, signal, onUpdate, ctx);
			}
			return hostTool.execute(toolCallId, execParams, signal, onUpdate, ctx);
		},
	});

	pi.registerCommand("sandbox", {
		description: "View or switch Codex-style bwrap sandbox mode (workspace-write | net | off)",
		handler: async (args, ctx) => {
			const arg = (args ?? "").trim().toLowerCase();
			if (!bwrapPath) {
				ctx.ui.notify("bubblewrap (/usr/bin/bwrap) not found; sandbox unavailable.", "error");
				return;
			}
			if (arg === "workspace-write" || arg === "ro" || arg === "on" || arg === "offline") {
				mode = "workspace-write";
			} else if (arg === "workspace-write-net" || arg === "net" || arg === "online") {
				mode = "workspace-write-net";
			} else if (arg === "off" || arg === "none" || arg === "unsandboxed") {
				mode = "off";
			} else if (arg === "status") {
				const guardian = getGuardianService(ctx.sessionManager?.getSessionId?.());
				const guardianInfo = guardian ? `, guardian: ${guardian.getMode()}` : "";
				ctx.ui.notify(`Sandbox mode: ${mode} (bwrap: ${bwrapPath}${guardianInfo})`, "info");
				return;
			} else if (ctx.hasUI) {
				const picked = await ctx.ui.select(`Sandbox mode (current: ${mode})`, [
					"workspace-write — read-only host, write cwd+/tmp, offline, secrets hidden (default)",
					"workspace-write-net — read-only host, write cwd+/tmp, network allowed, secrets hidden",
					"off — unsandboxed host execution",
				]);
				if (!picked) return;
				if (picked.startsWith("workspace-write-net")) mode = "workspace-write-net";
				else if (picked.startsWith("workspace-write")) mode = "workspace-write";
				else if (picked.startsWith("off")) mode = "off";
			}
			updateStatus(ctx);
			ctx.ui.notify(`Sandbox mode: ${mode}`, "info");
		},
	});

	pi.on("session_start", (_event, ctx) => {
		updateStatus(ctx);
	});

	pi.on("session_switch", (_event, ctx) => {
		updateStatus(ctx);
	});
}

export { buildBwrapArgs, extractResultText };

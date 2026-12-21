import { spawn, spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { constants as osConstants, homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import {
	type BashOperations,
	createBashToolDefinition,
	createLocalBashOperations,
	type ExtensionAPI,
	type ExtensionContext,
	getShellConfig,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { formatGuardianDenialMessage } from "./codex-guardian/engine.ts";
import { getGuardianService } from "./codex-guardian/service.ts";

type SandboxMode = "workspace-write" | "workspace-write-net" | "off";

const SECRET_DIRS = [
	".ssh",
	".gnupg",
	".pam-gnupg",
	".password-store",
	".config/gh",
	".aws",
	".kube",
	".thunderbird",
	".omp/agent",
	".hermes",
	".pi/telegram",
	".local/share/keyrings",
];

const SECRET_FILES = [
	".config/environment.d/99-agent-secrets.conf",
	".pi/agent/auth.json",
	".pi/agent/telegram.json",
	".pi/agent/web-search.json",
	".netrc",
	".git-credentials",
];

const SAFE_ENV_TEMPLATE_RE = /^\.env\.(?:example|sample|template)$/i;
const SENSITIVE_ENV_KEY_RE =
	/(?:_API_KEY$|_TOKEN$|_SECRET$|_PASSWORD$|_PRIVATE_KEY$|^OPENAI_|^ANTHROPIC_|^GEMINI_|^GOOGLE_API|^DEEPSEEK_|^GH_TOKEN$|^GITHUB_TOKEN$|^AWS_ACCESS|^AWS_SECRET|^TYPESAFE_)/i;
const IPC_AND_HOST_ENV_KEYS = new Set([
	"TMUX",
	"TMUX_PANE",
	"DBUS_SESSION_BUS_ADDRESS",
	"HYPRLAND_INSTANCE_SIGNATURE",
	"HYPRLAND_CMD",
	"WAYLAND_DISPLAY",
	"DISPLAY",
	"XAUTHORITY",
	"KITTY_LISTEN_ON",
	"KITTY_WINDOW_ID",
	"KITTY_PID",
	"KITTY_PUBLIC_KEY",
	"ALACRITTY_SOCKET",
	"ALACRITTY_WINDOW_ID",
	"SSH_AUTH_SOCK",
	"SSH_AGENT_PID",
	"GPG_AGENT_INFO",
	"NOTIFY_SOCKET",
	"XDG_RUNTIME_DIR",
]);
const PROXY_ENV_KEYS = new Set([
	"http_proxy",
	"https_proxy",
	"all_proxy",
	"HTTP_PROXY",
	"HTTPS_PROXY",
	"ALL_PROXY",
]);

const NETWORK_DENIAL_RE =
	/(?:Network is unreachable|Temporary failure in name resolution|Could not resolve host|Name or service not known|No route to host|getaddrinfo EAI_AGAIN|ENOTFOUND|ENETUNREACH|EAI_NONAME|dial tcp: lookup)/i;
const FS_OR_PRIV_DENIAL_RE =
	/(?:Read-only file system|EROFS|Operation not permitted|newuidmap|firejail.*(?:setuid|SUID|capabilities)|effective uid is not 0|sudo:.*(?:no new privileges|effective uid))/i;

// Standalone offline ctfrun/ctfdbg invocation (no -n/--net, no shell chaining/redirection).
const STANDALONE_OFFLINE_CTFRUN_RE =
	/^\s*(?:ctfrun|ctfdbg)(?:\s+(?!--net\b)(?!-n\b)[^;&|`$<>()\n]+)*\s*$/;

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

let cachedBwrapPath: string | null | undefined;

function detectBwrapPath(): string | null {
	if (cachedBwrapPath !== undefined) return cachedBwrapPath;
	if (process.platform !== "linux") {
		cachedBwrapPath = null;
		return null;
	}
	const candidates = ["/usr/bin/bwrap", "/bin/bwrap"];
	for (const p of candidates) {
		if (existsSync(p)) {
			cachedBwrapPath = p;
			return p;
		}
	}
	const probe = spawnSync("which", ["bwrap"], { encoding: "utf8", timeout: 1000 });
	const found = probe.status === 0 ? probe.stdout.trim() : "";
	cachedBwrapPath = found && existsSync(found) ? found : null;
	return cachedBwrapPath;
}

function safeRealpath(p: string): string {
	try {
		return realpathSync(p);
	} catch {
		return resolve(p);
	}
}

/**
 * If cwd is a git worktree whose `.git` file points outside cwd (e.g., to parent repo's
 * `.git/worktrees/<name>`), return the parent `.git` root so git commands can lock/update refs.
 */
function resolveExternalGitDir(cwd: string): string | undefined {
	const dotGit = join(cwd, ".git");
	try {
		const st = statSync(dotGit);
		if (!st.isFile()) return undefined;
		const content = readFileSync(dotGit, "utf8");
		const match = /^gitdir:\s*(.+)\s*$/m.exec(content);
		if (!match?.[1]) return undefined;
		const rawTarget = match[1].trim();
		const target = isAbsolute(rawTarget) ? rawTarget : resolve(cwd, rawTarget);
		const realTarget = safeRealpath(target);
		// For `.git/worktrees/<name>`, bind the common `.git` directory so refs/objects work.
		const worktreesMarker = `${join("", ".git", "worktrees")}/`;
		const idx = realTarget.indexOf(worktreesMarker);
		const root = idx !== -1 ? realTarget.slice(0, idx + 4) : realTarget;
		return existsSync(root) ? root : undefined;
	} catch {
		return undefined;
	}
}

function collectWorkspaceEnvFiles(cwd: string): string[] {
	const results: string[] = [];
	try {
		for (const name of readdirSync(cwd)) {
			if (name !== ".env" && !name.startsWith(".env.")) continue;
			if (SAFE_ENV_TEMPLATE_RE.test(name)) continue;
			const full = join(cwd, name);
			try {
				if (statSync(full).isFile()) results.push(full);
			} catch {
				// ignore unreadable entries
			}
		}
	} catch {
		// ignore unreadable directory
	}
	return results;
}

function buildSanitizedEnv(
	baseEnv: NodeJS.ProcessEnv | undefined,
	allowNetwork: boolean,
): NodeJS.ProcessEnv {
	const out: NodeJS.ProcessEnv = {};
	const source = baseEnv ?? process.env;
	for (const [key, val] of Object.entries(source)) {
		if (val === undefined) continue;
		if (SENSITIVE_ENV_KEY_RE.test(key)) continue;
		if (IPC_AND_HOST_ENV_KEYS.has(key)) continue;
		if (!allowNetwork && PROXY_ENV_KEYS.has(key)) continue;
		out[key] = val;
	}
	out.TMPDIR = "/tmp";
	out.PI_SANDBOX = allowNetwork ? "workspace-write-net" : "workspace-write";
	return out;
}

function appendProtectedWorkspacePaths(args: string[], gitRoot: string | undefined, realCwd: string): void {
	const protectedPaths: string[] = [join(realCwd, ".pi")];
	const directGitDir = join(realCwd, ".git");
	if (existsSync(directGitDir)) {
		try {
			if (statSync(directGitDir).isDirectory()) {
				protectedPaths.push(join(directGitDir, "hooks"), join(directGitDir, "config"));
			}
		} catch {
			// ignore
		}
	}
	if (gitRoot) {
		protectedPaths.push(join(gitRoot, "hooks"), join(gitRoot, "config"));
	}
	const seen = new Set<string>();
	for (const target of protectedPaths) {
		if (seen.has(target) || !existsSync(target)) continue;
		seen.add(target);
		args.push("--ro-bind", target, target);
	}
}

export function buildBwrapArgs(cwd: string, allowNetwork: boolean): string[] {
	const home = safeRealpath(homedir());
	const realCwd = safeRealpath(cwd);
	const args: string[] = [
		"--ro-bind",
		"/",
		"/",
		"--dev",
		"/dev",
		"--proc",
		"/proc",
		// Private tmpfs for /tmp and /run: blocks access to host tmux/X11/Wayland/Hyprland/D-Bus/agent sockets.
		"--tmpfs",
		"/tmp",
		"--tmpfs",
		"/run",
	];

	// Preserve DNS config if /etc/resolv.conf symlinks into /run (e.g., systemd-resolved / NetworkManager).
	try {
		const realResolv = realpathSync("/etc/resolv.conf");
		if (realResolv.startsWith("/run/") && existsSync(realResolv) && statSync(realResolv).isFile()) {
			args.push("--ro-bind", realResolv, realResolv);
		}
	} catch {
		// ignore if absent
	}

	// Only mount cwd writable when it is NOT `/` or `$HOME` itself.
	let extGitDir: string | undefined;
	if (realCwd !== "/" && realCwd !== home && existsSync(realCwd)) {
		args.push("--bind", realCwd, realCwd);
		extGitDir = resolveExternalGitDir(realCwd);
		if (extGitDir && extGitDir !== "/" && extGitDir !== home && !extGitDir.startsWith(`${realCwd}/`)) {
			args.push("--bind", extGitDir, extGitDir);
		}
		// Codex-style carve-outs: keep .git/hooks, .git/config, and .pi read-only inside writable workspace.
		appendProtectedWorkspacePaths(args, extGitDir, realCwd);
	}

	// Mask sensitive host directories & files LAST so they stay hidden even inside/under home.
	for (const rel of SECRET_DIRS) {
		const full = join(home, rel);
		try {
			if (existsSync(full) && statSync(full).isDirectory()) {
				args.push("--tmpfs", full);
			}
		} catch {
			// skip inaccessible paths
		}
	}
	for (const rel of SECRET_FILES) {
		const full = join(home, rel);
		try {
			if (existsSync(full) && statSync(full).isFile()) {
				args.push("--ro-bind", "/dev/null", full);
			}
		} catch {
			// skip inaccessible paths
		}
	}
	for (const envFile of collectWorkspaceEnvFiles(realCwd)) {
		args.push("--ro-bind", "/dev/null", envFile);
	}

	args.push("--unshare-pid", "--unshare-ipc");
	if (!allowNetwork) {
		args.push("--unshare-net");
	}
	args.push("--new-session", "--die-with-parent", "--chdir", realCwd, "--");
	return args;
}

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

function classifySandboxFailure(text: string): "network" | "fs" | null {
	if (NETWORK_DENIAL_RE.test(text)) return "network";
	if (FS_OR_PRIV_DENIAL_RE.test(text)) return "fs";
	return null;
}

function summarizeCmd(command: string, maxLen = 72): string {
	const single = command.replace(/\s+/g, " ").trim();
	return single.length > maxLen ? `${single.slice(0, maxLen - 1)}…` : single;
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
			if (!params.unsandboxed && STANDALONE_OFFLINE_CTFRUN_RE.test(params.command)) {
				return hostTool.execute(toolCallId, execParams, signal, onUpdate, ctx);
			}

			// 3) Model explicitly requested unsandboxed execution (Codex on-request escalation).
			if (params.unsandboxed) {
				const sessionId = ctx.sessionManager?.getSessionId?.();
				const guardian = getGuardianService(sessionId);
				if (guardian) {
					const decision = await guardian.review(
						{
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
					// outcome === "defer-to-user" -> fall through to interactive confirmation below
				}

				if (!ctx.hasUI) {
					throw new Error("Unsandboxed execution requires interactive approval (no UI available).");
				}
				const reason = params.justification?.trim() ? ` — ${params.justification.trim()}` : "";
				const title = `Sandbox escalation${reason}\n$ ${summarizeCmd(params.command)}`;
				const options =
					mode === "workspace-write"
						? [
								"Allow once (unsandboxed)",
								"Allow with network only (once, keep file sandbox)",
								"Enable network for session (workspace-write-net)",
								"Disable sandbox for session (off)",
								"Deny",
							]
						: [
								"Allow once (unsandboxed)",
								"Disable sandbox for session (off)",
								"Deny",
							];
				const choice = await ctx.ui.select(title, options, {
					signal,
					blockedKind: "permission",
				});
				if (!choice || choice === "Deny") {
					throw new Error("User denied unsandboxed execution.");
				}
				if (choice.startsWith("Allow with network only")) {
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
			const activeTool = mode === "workspace-write-net" ? sandboxNetTool : sandboxOfflineTool;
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

			const sessionId = ctx.sessionManager?.getSessionId?.();
			const guardian = getGuardianService(sessionId);
			if (guardian) {
				const decision = await guardian.review(
					{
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
				// outcome === "defer-to-user" -> fall through to interactive UI below
			}

			if (!ctx.hasUI) {
				return result;
			}

			const label = denialKind === "network" ? "network blocked" : "write/privilege blocked";
			const promptTitle = `Sandbox (${label}) — retry?\n$ ${summarizeCmd(params.command)}`;
			const options =
				denialKind === "network" && mode === "workspace-write"
					? [
							"Retry with network (once, keep file sandbox)",
							"Allow network for session (workspace-write-net)",
							"Retry fully unsandboxed (once)",
							"Keep blocked result",
						]
					: [
							"Retry unsandboxed (once)",
							"Disable sandbox for session (off)",
							"Keep blocked result",
						];

			const choice = await ctx.ui.select(promptTitle, options, {
				signal,
				blockedKind: "permission",
			});

			if (!choice || choice === "Keep blocked result") {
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

export { extractResultText };

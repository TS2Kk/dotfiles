import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { confirmationDetails, formatGuardianDenialMessage, redactSecrets } from "./codex-guardian/engine.ts";
import { assessExternalWriteTarget } from "./codex-guardian/external-write-gate.ts";
import {
	getGuardianService,
	guardianPromptStateChanged,
	SESSION_ALLOW_COMMAND_NETWORK_LABEL,
	SESSION_ALLOW_COMMAND_UNSANDBOXED_LABEL,
	SESSION_ALLOW_CWD_LABEL,
} from "./codex-guardian/service.ts";
import {
	buildInteractiveStartArgv,
	detectBwrapPath,
	isStandaloneOfflineCtfrunCommand,
} from "./shared/bwrap.ts";

const TMUX_SOCKET = "pi-shell";
const DEFAULT_COLS = 120;
const DEFAULT_ROWS = 36;
const DEFAULT_LINES = 80;
const MAX_LINES = 400;
const MAX_WAIT_MS = 30_000;
const MAX_SESSIONS = 12;

const BLOCKED_CMD_PATTERNS = [
	/\brm\s+-[a-zA-Z]*(?:r[a-zA-Z]*f|f[a-zA-Z]*r)[a-zA-Z]*\s+\/(?:\*|\.|\/|\s|$)/,
	/\brm\s+-[a-zA-Z]*(?:r[a-zA-Z]*f|f[a-zA-Z]*r)[a-zA-Z]*\s+(?:~|\$HOME|\$\{HOME\})(?:\/\*|\/|\s|$)/,
	/\brm\s+-[a-zA-Z]*(?:r[a-zA-Z]*f|f[a-zA-Z]*r)[a-zA-Z]*\s+\/tmp\/\.\./,
	/\bmkfs(?:\.[a-z0-9]+)?\b/,
	/\b(?:shutdown|reboot|poweroff|halt)\b/,
];

interface ManagedSession {
	id: string;
	command: string;
	cwd: string;
	sandbox: "workspace-write" | "workspace-write-net" | "host";
	startedAt: number;
}

interface ExecResult {
	ok: boolean;
	stdout: string;
	stderr: string;
	code: number;
}

function runTmux(args: string[], timeoutMs = 5000): Promise<ExecResult> {
	return new Promise((resolve) => {
		execFile(
			"tmux",
			["-L", TMUX_SOCKET, ...args],
			{ timeout: timeoutMs, maxBuffer: 2 * 1024 * 1024 },
			(err, stdout, stderr) => {
				if (!err) {
					resolve({ ok: true, stdout: stdout ?? "", stderr: stderr ?? "", code: 0 });
					return;
				}
				const code = typeof (err as { code?: unknown }).code === "number"
					? ((err as { code: number }).code)
					: 1;
				resolve({
					ok: false,
					stdout: stdout ?? "",
					stderr: stderr || err.message,
					code,
				});
			},
		);
	});
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
	return new Promise((resolve) => {
		if (signal?.aborted) {
			resolve();
			return;
		}
		const timer = setTimeout(() => {
			signal?.removeEventListener("abort", onAbort);
			resolve();
		}, ms);
		const onAbort = () => {
			clearTimeout(timer);
			resolve();
		};
		signal?.addEventListener("abort", onAbort, { once: true });
	});
}

function sanitizeSessionName(raw: string | undefined): string {
	const suffix = randomBytes(3).toString("hex");
	if (!raw?.trim()) return `sh-${suffix}`;
	const clean = raw
		.trim()
		.toLowerCase()
		.replace(/[^a-z0-9_-]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, 20);
	return clean ? `${clean}-${suffix}` : `sh-${suffix}`;
}

function isValidSessionId(id: string): boolean {
	return /^[a-z0-9][a-z0-9_-]{1,36}$/i.test(id);
}

function trimBlankTail(text: string): string {
	const lines = text.replace(/\r\n/g, "\n").split("\n");
	while (lines.length > 0) {
		const last = lines[lines.length - 1].trim();
		if (last === "" || /^Pane is dead \(.+\)$/.test(last)) {
			lines.pop();
		} else {
			break;
		}
	}
	return lines.join("\n");
}

function formatDuration(ms: number): string {
	const sec = Math.max(0, Math.floor(ms / 1000));
	if (sec < 60) return `${sec}s`;
	const m = Math.floor(sec / 60);
	const s = sec % 60;
	return `${m}m${s}s`;
}

async function getPaneState(id: string): Promise<{ exists: boolean; dead: boolean; exitStatus?: number }> {
	const res = await runTmux(["list-panes", "-t", id, "-F", "#{pane_dead}\t#{pane_dead_status}"]);
	if (!res.ok) return { exists: false, dead: true };
	const firstLine = res.stdout.trim().split("\n")[0] ?? "";
	const [deadStr, statusStr] = firstLine.split("\t");
	const dead = deadStr === "1";
	const parsedStatus = statusStr !== undefined && statusStr !== "" ? Number(statusStr) : undefined;
	return {
		exists: true,
		dead,
		exitStatus: Number.isFinite(parsedStatus) ? parsedStatus : undefined,
	};
}

async function capturePane(id: string, maxLines: number): Promise<string> {
	const lines = Math.max(10, Math.min(MAX_LINES, Math.round(maxLines)));
	const res = await runTmux(["capture-pane", "-t", id, "-p", "-J", "-S", `-${lines}`]);
	if (!res.ok) return "";
	return trimBlankTail(res.stdout);
}

async function waitForOutput(
	id: string,
	waitMs: number,
	waitForPattern: string | undefined,
	maxLines: number,
	signal?: AbortSignal,
): Promise<{ output: string; matched: boolean; state: { exists: boolean; dead: boolean; exitStatus?: number } }> {
	const boundedWait = Math.max(0, Math.min(MAX_WAIT_MS, Math.round(waitMs)));
	let regex: RegExp | undefined;
	if (waitForPattern) {
		try {
			regex = new RegExp(waitForPattern, "m");
		} catch {
			// Invalid regex falls back to literal substring check
		}
	}

	const checkMatch = (text: string): boolean => {
		if (!waitForPattern) return false;
		return regex ? regex.test(text) : text.includes(waitForPattern);
	};

	const deadline = Date.now() + boundedWait;
	let output = "";
	let state = await getPaneState(id);
	let lastOutput = "";
	let stableCount = 0;

	while (true) {
		output = await capturePane(id, maxLines);
		state = await getPaneState(id);

		if (waitForPattern && checkMatch(output)) {
			return { output, matched: true, state };
		}
		if (!state.exists || state.dead) {
			// Give tmux one brief tick to flush trailing buffer on exit
			await sleep(80, signal);
			output = await capturePane(id, maxLines);
			return { output, matched: checkMatch(output), state };
		}
		if (Date.now() >= deadline || signal?.aborted) {
			return { output, matched: checkMatch(output), state };
		}

		// When no explicit waitFor pattern is given and output has stabilized with non-empty text
		// for >= 350ms past initial 250ms, return early so interactive turns stay snappy.
		if (!waitForPattern) {
			if (output.length > 0 && output === lastOutput) {
				stableCount++;
				if (stableCount >= 3 && Date.now() >= deadline - Math.max(0, boundedWait - 450)) {
					return { output, matched: false, state };
				}
			} else {
				stableCount = 0;
				lastOutput = output;
			}
		}

		await sleep(120, signal);
	}
}

async function killTmuxSession(id: string): Promise<void> {
	// Send SIGHUP to pane process group first, then kill the tmux session
	const pidRes = await runTmux(["list-panes", "-t", id, "-F", "#{pane_pid}"]);
	if (pidRes.ok) {
		for (const rawPid of pidRes.stdout.trim().split("\n")) {
			const pid = Number(rawPid.trim());
			if (Number.isInteger(pid) && pid > 1) {
				try {
					process.kill(-pid, "SIGTERM");
				} catch {
					try {
						process.kill(pid, "SIGTERM");
					} catch {
						// already exited
					}
				}
			}
		}
	}
	await runTmux(["kill-session", "-t", id]);
}

const ToolParams = Type.Object({
	action: Type.Union(
		[
			Type.Literal("start"),
			Type.Literal("send"),
			Type.Literal("read"),
			Type.Literal("list"),
			Type.Literal("kill"),
		],
		{
			description:
				"start: launch an interactive PTY session (detached tmux on private socket, no fullscreen overlay); send: send text/keys to a session; read: capture latest pane output; list: list managed sessions; kill: terminate and clean up a session.",
		},
	),
	command: Type.Optional(
		Type.String({
			description: "Shell command to run (required for action='start', e.g. 'ctfdbg ./pwn', 'python3 -i').",
		}),
	),
	name: Type.Optional(
		Type.String({
			description: "Optional short session name prefix for action='start' (e.g. 'ctfdbg', 'repl').",
		}),
	),
	cwd: Type.Optional(
		Type.String({
			description: "Working directory for action='start' (defaults to Pi's current cwd).",
		}),
	),
	sessionId: Type.Optional(
		Type.String({
			description: "Session ID returned by action='start' (required for send, read, kill).",
		}),
	),
	input: Type.Optional(
		Type.String({
			description: "Literal text to send to the session (for action='send').",
		}),
	),
	submit: Type.Optional(
		Type.Boolean({
			description: "Press Enter after sending input (default: true when input is provided).",
		}),
	),
	keys: Type.Optional(
		Type.Array(Type.String(), {
			description: "Special tmux key names to send (e.g. ['C-c'], ['C-d'], ['Escape'], ['Enter']).",
		}),
	),
	waitMs: Type.Optional(
		Type.Number({
			description: "Milliseconds to wait for output after start/send (default: 1000 for start, 800 for send; max 30000).",
		}),
	),
	waitFor: Type.Optional(
		Type.String({
			description: "Optional regex/substring to wait for in captured output (e.g. 'pwndbg>' or '>>>').",
		}),
	),
	lines: Type.Optional(
		Type.Number({
			description: "Number of terminal lines to capture (default: 80, max: 400).",
		}),
	),
	cols: Type.Optional(Type.Number({ description: "Terminal width in columns (default: 120)." })),
	rows: Type.Optional(Type.Number({ description: "Terminal height in rows (default: 36)." })),
	unsandboxed: Type.Optional(
		Type.Boolean({
			description:
				"Set true ONLY for action='start' when the interactive session genuinely needs host network, host sockets, or writing outside workspace+/tmp (e.g., ssh, remote REPL). Evaluated by Codex Guardian / user approval.",
		}),
	),
	justification: Type.Optional(
		Type.String({
			description: "Short one-sentence reason why unsandboxed host execution is required (used with unsandboxed=true).",
		}),
	),
});

export default function tmuxShellExtension(pi: ExtensionAPI): void {
	const bwrapPath = detectBwrapPath();
	const sessions = new Map<string, ManagedSession>();

	async function cleanupAll(): Promise<void> {
		const ids = [...sessions.keys()];
		sessions.clear();
		await Promise.all(ids.map((id) => killTmuxSession(id)));
	}

	pi.on("session_shutdown", async () => {
		await cleanupAll();
	});

	pi.registerTool({
		name: "interactive_shell",
		label: "Interactive Shell",
		description:
			"Run and drive persistent interactive PTY sessions (gdb/pwndbg/ctfdbg, REPLs, SSH, interactive CLIs) inline without opening a fullscreen overlay. Sessions run inside the bubblewrap workspace-write offline kernel sandbox by default (except standalone offline ctfrun/ctfdbg which uses its own firejail sandbox); pass unsandboxed=true with a justification when host access/network is needed. Sessions stay alive across tool calls until explicitly killed or Pi exits — never auto-backgrounded.",
		parameters: ToolParams,
		async execute(_toolCallId, params, signal, _onUpdate, ctx) {
			const maxLines = params.lines ?? DEFAULT_LINES;

			if (params.action === "list") {
				if (sessions.size === 0) {
					return {
						content: [{ type: "text", text: "No active interactive_shell sessions." }],
						details: { sessions: [] },
					};
				}
				const rows: string[] = [];
				const detailsList: Array<Record<string, unknown>> = [];
				for (const sess of sessions.values()) {
					const st = await getPaneState(sess.id);
					const statusLabel = !st.exists
						? "gone"
						: st.dead
							? `exited(${st.exitStatus ?? "?"})`
							: "running";
					const age = formatDuration(Date.now() - sess.startedAt);
					rows.push(`${sess.id}  [${statusLabel}, ${age}]  ${sess.command}`);
					detailsList.push({ ...sess, status: statusLabel, exitStatus: st.exitStatus });
				}
				return {
					content: [{ type: "text", text: rows.join("\n") }],
					details: { sessions: detailsList },
				};
			}

			if (params.action === "start") {
				const cmd = params.command?.trim();
				if (!cmd) {
					return {
						content: [{ type: "text", text: "Error: 'command' is required for action='start'." }],
						isError: true,
					};
				}
				for (const pat of BLOCKED_CMD_PATTERNS) {
					if (pat.test(cmd)) {
						return {
							content: [{ type: "text", text: `Blocked destructive command in interactive_shell: ${cmd}` }],
							isError: true,
						};
					}
				}
				if (sessions.size >= MAX_SESSIONS) {
					return {
						content: [
							{
								type: "text",
								text: `Too many active interactive_shell sessions (max ${MAX_SESSIONS}). Kill an existing session first.`,
							},
						],
						isError: true,
					};
				}

				const id = sanitizeSessionName(params.name);
				let cwd = ctx.cwd;
				let externalCwdNeedsReview = false;
				let externalCwdReason: string | undefined;
				if (params.cwd?.trim()) {
					const cwdAssessment = assessExternalWriteTarget(params.cwd.trim(), ctx.cwd);
					if (cwdAssessment.hardDenied) {
						return {
							content: [
								{
									type: "text",
									text: `Blocked interactive_shell cwd (${cwdAssessment.canonicalPath}): ${cwdAssessment.hardDenyReason}`,
								},
							],
							isError: true,
						};
					}
					cwd = cwdAssessment.canonicalPath;
					externalCwdNeedsReview = cwdAssessment.needsReview;
					externalCwdReason = cwdAssessment.boundaryReason;
				}
				const cols = Math.max(40, Math.min(240, Math.round(params.cols ?? DEFAULT_COLS)));
				const rows = Math.max(12, Math.min(100, Math.round(params.rows ?? DEFAULT_ROWS)));

				let desiredSandbox: "workspace-write" | "workspace-write-net" | "host" = bwrapPath
					? "workspace-write"
					: "host";
				if (!params.unsandboxed && !externalCwdNeedsReview && isStandaloneOfflineCtfrunCommand(cmd)) {
					desiredSandbox = "host";
				} else if (params.unsandboxed || externalCwdNeedsReview) {
					const sessionId = ctx.sessionManager?.getSessionId?.();
					const guardian = getGuardianService(sessionId);
					let resolved = false;
					let details = "";
					if (guardian) {
						const decision = await guardian.review(
							{
								requestId: _toolCallId,
								source: externalCwdNeedsReview && !params.unsandboxed ? "external-write" : "sandbox-explicit",
								surface: externalCwdNeedsReview && !params.unsandboxed ? "external_directory_write" : "bash",
								toolName: "interactive_shell",
								command: cmd,
								value: externalCwdNeedsReview && !params.unsandboxed ? cwd : cmd,
								justification: params.justification,
								cwd,
								sandboxMode: bwrapPath ? "workspace-write" : "off",
								evidence: externalCwdNeedsReview
									? [{ label: "requested_cwd", text: `${cwd} (${externalCwdReason ?? "outside workspace"})` }]
									: undefined,
							},
							ctx,
							signal,
						);
						if (decision.outcome === "defer-to-user") details = confirmationDetails(decision);
						if (decision.outcome === "allow-net" && !externalCwdNeedsReview) {
							desiredSandbox = bwrapPath ? "workspace-write-net" : "host";
							resolved = true;
						} else if (decision.outcome === "allow") {
							desiredSandbox = params.unsandboxed ? "host" : bwrapPath ? "workspace-write" : "host";
							resolved = true;
						} else if (decision.outcome === "deny" || decision.outcome === "allow-net") {
							return {
								content: [{ type: "text", text: formatGuardianDenialMessage(decision) }],
								isError: true,
							};
						}
					}
					if (!resolved) {
						if (!ctx.hasUI) {
							return {
								content: [
									{
										type: "text",
										text: "Escalated interactive_shell requires interactive approval (no UI available).",
									},
								],
								isError: true,
							};
						}
						const reason = params.justification?.trim() ? ` — ${redactSecrets(params.justification.trim())}` : "";
						const cwdNote = externalCwdNeedsReview ? `\ncwd: ${cwd}` : "";
						const options = externalCwdNeedsReview && !params.unsandboxed
							? ["Allow sandboxed session in external cwd", SESSION_ALLOW_CWD_LABEL, "Deny"]
							: [
									"Allow with network only (keep file sandbox)",
									"Allow unsandboxed on host",
									...(externalCwdNeedsReview ? [] : [SESSION_ALLOW_COMMAND_NETWORK_LABEL]),
									SESSION_ALLOW_COMMAND_UNSANDBOXED_LABEL,
									"Deny",
								];
						const configBefore = guardian?.getConfig();
						guardian?.recordPrompt?.();
						const choice = await ctx.ui.select(
							`${details}Interactive shell escalation${reason}${cwdNote}\n$ ${redactSecrets(cmd)}`,
							options,
							{ signal, blockedKind: "permission" },
						);
						if (signal?.aborted || !choice || !options.includes(choice) || choice === "Deny" ||
							guardianPromptStateChanged(guardian, configBefore, sessionId,
								ctx.sessionManager?.getSessionId?.())) {
							return {
								content: [{ type: "text", text: "User denied escalated interactive_shell session." }],
								isError: true,
							};
						}
						if (externalCwdNeedsReview && !params.unsandboxed) {
							if (choice === SESSION_ALLOW_CWD_LABEL) {
								guardian?.recordSessionPathGrant?.(cwd, false);
							}
							desiredSandbox = bwrapPath ? "workspace-write" : "host";
						} else if (choice === SESSION_ALLOW_COMMAND_NETWORK_LABEL) {
							guardian?.recordSessionCommandGrant?.(cmd, cwd, "allow-net");
							desiredSandbox = bwrapPath ? "workspace-write-net" : "host";
						} else if (choice === SESSION_ALLOW_COMMAND_UNSANDBOXED_LABEL) {
							guardian?.recordSessionCommandGrant?.(cmd, cwd, "allow");
							desiredSandbox = "host";
						} else {
							desiredSandbox = choice.startsWith("Allow with network") && bwrapPath
								? "workspace-write-net"
								: "host";
						}
					}
				}

				const { argv: startArgv, effectiveSandbox } = buildInteractiveStartArgv(
					cmd,
					cwd,
					desiredSandbox,
					bwrapPath,
				);

				const startRes = await runTmux([
					"start-server",
					";",
					"set-option",
					"-g",
					"remain-on-exit",
					"on",
					";",
					"set-option",
					"-g",
					"history-limit",
					"5000",
					";",
					"new-session",
					"-d",
					"-s",
					id,
					"-c",
					cwd,
					"-x",
					String(cols),
					"-y",
					String(rows),
					"--",
					...startArgv,
				]);
				if (!startRes.ok) {
					return {
						content: [{ type: "text", text: `Failed to start session: ${startRes.stderr.trim()}` }],
						isError: true,
					};
				}

				sessions.set(id, { id, command: cmd, cwd, sandbox: effectiveSandbox, startedAt: Date.now() });

				const waitMs = params.waitMs ?? (params.waitFor ? 8000 : 1200);
				const { output, matched, state } = await waitForOutput(id, waitMs, params.waitFor, maxLines, signal);
				const statusText = state.dead ? `exited (code ${state.exitStatus ?? "?"})` : "running";
				const header = `[sessionId=${id} | sandbox=${effectiveSandbox} | status=${statusText}${params.waitFor ? ` | matched=${matched}` : ""}]`;
				const body = output || "(no output yet)";

				return {
					content: [{ type: "text", text: `${header}\n${body}` }],
					details: { sessionId: id, sandbox: effectiveSandbox, status: statusText, exitStatus: state.exitStatus, matched },
				};
			}

			// Actions requiring sessionId: send, read, kill
			const id = params.sessionId?.trim();
			if (!id || !isValidSessionId(id) || !sessions.has(id)) {
				const activeIds = [...sessions.keys()].join(", ") || "none";
				return {
					content: [
						{
							type: "text",
							text: `Session '${id ?? ""}' not found. Active sessions: ${activeIds}`,
						},
					],
					isError: true,
				};
			}

			if (params.action === "kill") {
				await killTmuxSession(id);
				sessions.delete(id);
				return {
					content: [{ type: "text", text: `Killed session ${id}.` }],
					details: { sessionId: id, killed: true },
				};
			}

			if (params.action === "read") {
				const waitMs = params.waitMs ?? (params.waitFor ? 5000 : 0);
				const { output, matched, state } =
					waitMs > 0
						? await waitForOutput(id, waitMs, params.waitFor, maxLines, signal)
						: {
								output: await capturePane(id, maxLines),
								matched: false,
								state: await getPaneState(id),
							};
				const statusText = !state.exists
					? "gone"
					: state.dead
						? `exited (code ${state.exitStatus ?? "?"})`
						: "running";
				const header = `[sessionId=${id} | status=${statusText}${params.waitFor ? ` | matched=${matched}` : ""}]`;
				return {
					content: [{ type: "text", text: `${header}\n${output || "(empty)"}` }],
					details: { sessionId: id, status: statusText, exitStatus: state.exitStatus, matched },
				};
			}

			// action === "send"
			const preState = await getPaneState(id);
			if (!preState.exists || preState.dead) {
				const tail = await capturePane(id, maxLines);
				return {
					content: [
						{
							type: "text",
							text: `Session ${id} already exited (code ${preState.exitStatus ?? "?"}). Last output:\n${tail || "(empty)"}`,
						},
					],
					isError: true,
				};
			}

			if (params.input !== undefined && params.input.length > 0) {
				if (BLOCKED_CMD_PATTERNS.some((re) => re.test(params.input!))) {
					return {
						content: [
							{
								type: "text",
								text: "Refused to send potentially destructive input in interactive_shell.",
							},
						],
						isError: true,
					};
				}
				const sendLit = await runTmux(["send-keys", "-t", id, "-l", "--", params.input]);
				if (!sendLit.ok) {
					return {
						content: [{ type: "text", text: `Failed to send input: ${sendLit.stderr.trim()}` }],
						isError: true,
					};
				}
				if (params.submit !== false) {
					await runTmux(["send-keys", "-t", id, "Enter"]);
				}
			} else if (params.submit === true) {
				await runTmux(["send-keys", "-t", id, "Enter"]);
			}

			if (params.keys && params.keys.length > 0) {
				for (const key of params.keys) {
					await runTmux(["send-keys", "-t", id, key]);
				}
			}

			const waitMs = params.waitMs ?? (params.waitFor ? 8000 : 800);
			const { output, matched, state } = await waitForOutput(id, waitMs, params.waitFor, maxLines, signal);
			const statusText = state.dead ? `exited (code ${state.exitStatus ?? "?"})` : "running";
			const header = `[sessionId=${id} | status=${statusText}${params.waitFor ? ` | matched=${matched}` : ""}]`;
			return {
				content: [{ type: "text", text: `${header}\n${output || "(no output)"}` }],
				details: { sessionId: id, status: statusText, exitStatus: state.exitStatus, matched },
			};
		},
	});

	pi.registerCommand("shells", {
		description: "List or kill active interactive_shell PTY sessions",
		handler: async (_args, ctx: ExtensionContext) => {
			if (ctx.mode !== "tui") return;
			if (sessions.size === 0) {
				ctx.ui.notify("No active interactive_shell sessions", "info");
				return;
			}
			const list = [...sessions.values()];
			const labels: string[] = [];
			for (const s of list) {
				const st = await getPaneState(s.id);
				const tag = st.dead ? `exited:${st.exitStatus ?? "?"}` : "running";
				labels.push(`${s.id} [${tag}, ${formatDuration(Date.now() - s.startedAt)}] ${s.command}`);
			}
			labels.push("Kill ALL sessions");
			const picked = await ctx.ui.select("Interactive Shell Sessions (select to kill/inspect)", labels);
			if (!picked) return;
			if (picked === "Kill ALL sessions") {
				await cleanupAll();
				ctx.ui.notify("Killed all interactive_shell sessions", "info");
				return;
			}
			const idx = labels.indexOf(picked);
			const target = list[idx];
			if (!target) return;
			const action = await ctx.ui.select(`Session ${target.id}`, [
				"Kill session",
				`Copy attach command (tmux -L ${TMUX_SOCKET} attach -t ${target.id})`,
			]);
			if (action === "Kill session") {
				await killTmuxSession(target.id);
				sessions.delete(target.id);
				ctx.ui.notify(`Killed session ${target.id}`, "info");
			} else if (action) {
				ctx.ui.notify(`Run in another terminal: tmux -L ${TMUX_SOCKET} attach -t ${target.id}`, "info");
			}
		},
	});
}

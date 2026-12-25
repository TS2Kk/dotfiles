import { execFile, execFileSync } from "node:child_process";
import { openSync, closeSync, readFileSync, writeSync } from "node:fs";
import { basename } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

interface NotifyPayload {
	title?: unknown;
	body?: unknown;
	cancel?: boolean;
}

interface PermissionUiPromptPayload {
	requestId?: unknown;
	surface?: unknown;
	value?: unknown;
	agentName?: unknown;
	request?: {
		toolName?: unknown;
		surface?: unknown;
	};
}

interface TmuxClientInfo {
	tty: string;
	session: string;
	paneId: string;
	flags: string[];
	clientPid: number;
	termname: string;
}

function sanitize(value: unknown, fallback: string, maxLen = 140): string {
	if (typeof value !== "string") return fallback;
	const cleaned = value.replace(/[\u0000-\u001f\u007f;]+/g, " ").replace(/\s+/g, " ").trim();
	if (!cleaned) return fallback;
	return cleaned.length > maxLen ? `${cleaned.slice(0, maxLen - 1)}…` : cleaned;
}

function getAncestorPids(startPid: number): Set<number> {
	const pids = new Set<number>();
	let cur = startPid;
	for (let hop = 0; hop < 20 && Number.isInteger(cur) && cur > 1 && !pids.has(cur); hop++) {
		pids.add(cur);
		try {
			const stat = readFileSync(`/proc/${cur}/stat`, "utf8");
			const rparen = stat.lastIndexOf(")");
			if (rparen === -1) break;
			const fields = stat.slice(rparen + 2).split(" ");
			const ppid = Number.parseInt(fields[1] ?? "", 10);
			if (!Number.isInteger(ppid) || ppid <= 1) break;
			cur = ppid;
		} catch {
			break;
		}
	}
	return pids;
}

function getHyprlandActivePid(): { ok: true; pid: number | null } | { ok: false } {
	if (!process.env.HYPRLAND_INSTANCE_SIGNATURE) return { ok: false };
	try {
		const out = execFileSync("hyprctl", ["activewindow", "-j"], {
			encoding: "utf8",
			timeout: 300,
			stdio: ["ignore", "pipe", "ignore"],
		});
		const parsed = JSON.parse(out) as { pid?: unknown };
		const pid = typeof parsed.pid === "number" && parsed.pid > 0 ? parsed.pid : null;
		return { ok: true, pid };
	} catch {
		return { ok: false };
	}
}

function listTmuxClients(): TmuxClientInfo[] {
	try {
		const out = execFileSync(
			"tmux",
			["list-clients", "-F", "#{client_tty}\t#{session_name}\t#{pane_id}\t#{client_flags}\t#{client_pid}\t#{client_termname}"],
			{
				encoding: "utf8",
				timeout: 300,
				stdio: ["ignore", "pipe", "ignore"],
			},
		);
		const clients: TmuxClientInfo[] = [];
		for (const line of out.split("\n")) {
			if (!line) continue;
			const [tty = "", session = "", paneId = "", flagsRaw = "", clientPidRaw = "", termname = ""] = line.split("\t");
			if (!tty) continue;
			clients.push({
				tty,
				session,
				paneId,
				flags: flagsRaw.split(",").filter(Boolean),
				clientPid: Number.parseInt(clientPidRaw, 10) || 0,
				termname,
			});
		}
		return clients;
	} catch {
		return [];
	}
}

function getCurrentTmuxSession(): string | undefined {
	const pane = process.env.TMUX_PANE;
	if (!process.env.TMUX || !pane) return undefined;
	try {
		const out = execFileSync("tmux", ["display-message", "-p", "-t", pane, "#{session_name}"], {
			encoding: "utf8",
			timeout: 300,
			stdio: ["ignore", "pipe", "ignore"],
		});
		return out.trim() || undefined;
	} catch {
		return undefined;
	}
}

/**
 * Returns true only when the user is currently focused on THIS exact terminal window
 * (and, inside tmux, this exact pane in a focused attached client).
 */
function isTerminalPaneFocused(): boolean {
	const tmuxPane = process.env.TMUX_PANE;
	if (process.env.TMUX && tmuxPane) {
		const clients = listTmuxClients();
		if (clients.length === 0) return false;
		const hypr = getHyprlandActivePid();
		for (const client of clients) {
			if (client.paneId !== tmuxPane) continue;
			if (!client.flags.includes("focused")) continue;

			// Double-check against Hyprland active window when available so a stale
			// terminal focus flag cannot suppress notifications while another app or
			// empty workspace is active.
			if (hypr.ok) {
				if (hypr.pid === null) continue;
				if (client.clientPid > 0) {
					const ancestors = getAncestorPids(client.clientPid);
					if (!ancestors.has(hypr.pid)) continue;
				}
			}
			return true;
		}
		return false;
	}

	// Outside tmux: compare Hyprland active window PID against our ancestor process chain.
	const hypr = getHyprlandActivePid();
	if (hypr.ok) {
		if (hypr.pid === null) return false;
		const ancestors = getAncestorPids(process.pid);
		const kittyPid = Number.parseInt(process.env.KITTY_PID ?? "", 10);
		if (Number.isInteger(kittyPid) && kittyPid > 0) ancestors.add(kittyPid);
		return ancestors.has(hypr.pid);
	}

	return false;
}

function isKittyTerminal(): boolean {
	return Boolean(
		process.env.KITTY_WINDOW_ID ||
			process.env.KITTY_PID ||
			process.env.TERM === "xterm-kitty" ||
			process.env.TERM_PROGRAM?.toLowerCase() === "kitty",
	);
}

function wrapForTmux(sequence: string): string {
	if (!process.env.TMUX) return sequence;
	return `\x1bPtmux;${sequence.replaceAll("\x1b", "\x1b\x1b")}\x1b\\`;
}

function writeRawToTty(ttyPath: string, data: string): boolean {
	let fd: number | undefined;
	try {
		fd = openSync(ttyPath, "w");
		writeSync(fd, data, undefined, "utf8");
		return true;
	} catch {
		return false;
	} finally {
		if (fd !== undefined) {
			try {
				closeSync(fd);
			} catch {
				// ignore
			}
		}
	}
}

/**
 * Emit a native Kitty OSC 99 notification (`a=focus` so clicking the notification
 * jumps straight back to the Kitty window, matching OMP's UX).
 *
 * Inside tmux with `allow-passthrough on`, DCS passthrough on stdout is dropped for
 * background windows; in that case we write the zero-width OSC 99 sequence directly
 * to an attached Kitty client's TTY so background windows stay clickable too without
 * needing `allow-passthrough all` (which would leak background Kitty graphics).
 */
function sendKittyOsc99(title: string, body: string, id: string): boolean {
	const titleSeq = `\x1b]99;i=${id}:d=0:a=focus;${title}\x1b\\`;
	const bodySeq = `\x1b]99;i=${id}:d=1:p=body;${body}\x1b\\`;
	const raw = `${titleSeq}${bodySeq}`;

	if (!process.env.TMUX) {
		process.stdout.write(raw);
		return true;
	}

	const tmuxPane = process.env.TMUX_PANE;
	const clients = listTmuxClients();
	const isClientKitty = (c: TmuxClientInfo): boolean => c.termname.toLowerCase().includes("kitty");
	const visibleKittyClient = tmuxPane ? clients.find((c) => c.paneId === tmuxPane && isClientKitty(c)) : undefined;
	if (visibleKittyClient) {
		process.stdout.write(wrapForTmux(titleSeq));
		process.stdout.write(wrapForTmux(bodySeq));
		return true;
	}

	// Background tmux window/pane: deliver raw OSC 99 only to an attached Kitty client TTY.
	const kittyClients = clients.filter(isClientKitty);
	const mySession = getCurrentTmuxSession();
	const preferred =
		kittyClients.find((c) => mySession && c.session === mySession) ??
		kittyClients.find((c) => c.flags.includes("focused")) ??
		kittyClients[0];
	if (preferred?.tty && writeRawToTty(preferred.tty, raw)) {
		return true;
	}

	return false;
}

function sendDesktopNotification(
	title: string,
	body: string,
	id = "pi-prompt",
	urgency: "low" | "normal" | "critical" = "normal",
): void {
	const safeTitle = sanitize(title, "Pi", 80);
	const safeBody = sanitize(body, "Ready for input", 160);

	// Prefer native Kitty OSC 99 so clicking the notification focuses/jumps directly
	// to the Kitty terminal window (same click-to-focus UX as OMP).
	if (isKittyTerminal() && sendKittyOsc99(safeTitle, safeBody, id)) {
		return;
	}

	// Fallback for Alacritty or headless/detached sessions without an attached Kitty client.
	execFile("notify-send", ["-a", "Pi", "-u", urgency, "--", safeTitle, safeBody], () => {});
}

export default function smartNotifyExtension(pi: ExtensionAPI): void {
	let activeCtx: ExtensionContext | undefined;
	let lastPromptNotifyAt = 0;
	let lastPermissionRequestId: string | undefined;

	const sessionTitle = (suffix?: string): string => {
		const name = pi.getSessionName() || (activeCtx?.cwd ? basename(activeCtx.cwd) : "");
		const base = name ? `Pi (${name})` : "Pi";
		return suffix ? `${base} · ${suffix}` : base;
	};

	pi.on("session_start", (_event, ctx) => {
		activeCtx = ctx;
	});

	pi.on("session_switch", (_event, ctx) => {
		activeCtx = ctx;
	});

	pi.on("session_shutdown", () => {
		activeCtx = undefined;
	});

	// 1) Gate pi-notify's completion alerts by focus, and route through our Kitty OSC 99
	//    (with background-tmux TTY delivery & click-to-focus) or Alacritty notify-send fallback.
	pi.events.on("pi-notify:before-notify", (raw: unknown) => {
		if (typeof raw !== "object" || raw === null) return;
		const notification = raw as NotifyPayload;
		if (notification.cancel) return;

		if (isTerminalPaneFocused()) {
			notification.cancel = true;
			return;
		}

		const title = sanitize(notification.title, "Pi", 80);
		const body = sanitize(notification.body, "Ready for input", 160);
		sendDesktopNotification(title, body, "pi-done", "normal");
		notification.cancel = true;
	});

	// 2) Push clickable Kitty notification when pi-permission-system opens a review prompt.
	pi.events.on("permissions:ui_prompt", (raw: unknown) => {
		if (activeCtx && activeCtx.mode !== "tui") return;
		const payload = (typeof raw === "object" && raw !== null ? raw : {}) as PermissionUiPromptPayload;
		const reqId = typeof payload.requestId === "string" ? payload.requestId : undefined;
		if (reqId && reqId === lastPermissionRequestId) return;
		lastPermissionRequestId = reqId;
		lastPromptNotifyAt = Date.now();

		if (isTerminalPaneFocused()) return;

		const surface = sanitize(payload.request?.toolName ?? payload.surface ?? payload.request?.surface, "tool", 40);
		const value =
			typeof payload.value === "string" && payload.value.trim() ? sanitize(payload.value, "", 100) : "";
		const agent =
			typeof payload.agentName === "string" && payload.agentName.trim()
				? ` (${sanitize(payload.agentName, "", 24)})`
				: "";
		const body = value ? `[${surface}${agent}] ${value}` : `需要确认 ${surface}${agent}`;
		sendDesktopNotification(sessionTitle("权限审查"), body, "pi-perm", "normal");
	});

	// 3) Push clickable Kitty notification on sandbox escalation / ask_question / other UI prompts.
	pi.on("ui_prompt_start", (event, ctx) => {
		if (ctx.mode !== "tui") return;
		activeCtx = ctx;
		if (Date.now() - lastPromptNotifyAt < 1200) return;
		if (isTerminalPaneFocused()) return;

		lastPromptNotifyAt = Date.now();
		const titleText = sanitize(event.title, "需要你的输入", 120);
		const isSandboxOrPerm = /^sandbox\b|permission/i.test(titleText);
		sendDesktopNotification(
			sessionTitle(isSandboxOrPerm ? "权限审查" : "等待确认"),
			titleText,
			isSandboxOrPerm ? "pi-perm" : "pi-ui",
			"normal",
		);
	});
}

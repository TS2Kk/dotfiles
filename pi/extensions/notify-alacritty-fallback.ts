import { execFile, execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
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

/**
 * Returns true only when the user is currently focused on THIS exact terminal window
 * (and, inside tmux, this exact pane in a focused attached client).
 */
function isTerminalPaneFocused(): boolean {
	const tmuxPane = process.env.TMUX_PANE;
	if (process.env.TMUX && tmuxPane) {
		try {
			const out = execFileSync("tmux", ["list-clients", "-F", "#{client_flags}\t#{pane_id}\t#{client_pid}"], {
				encoding: "utf8",
				timeout: 300,
				stdio: ["ignore", "pipe", "ignore"],
			});
			const hypr = getHyprlandActivePid();
			for (const line of out.split("\n")) {
				if (!line) continue;
				const [flagsRaw = "", paneId = "", clientPidRaw = ""] = line.split("\t");
				if (paneId !== tmuxPane) continue;
				const flags = flagsRaw.split(",");
				if (!flags.includes("focused")) continue;

				// Double-check against Hyprland active window when available so a stale
				// terminal focus flag cannot suppress notifications while another app or
				// empty workspace is active.
				if (hypr.ok) {
					if (hypr.pid === null) continue;
					const clientPid = Number.parseInt(clientPidRaw, 10);
					if (Number.isInteger(clientPid) && clientPid > 0) {
						const ancestors = getAncestorPids(clientPid);
						if (!ancestors.has(hypr.pid)) continue;
					}
				}
				return true;
			}
			return false;
		} catch {
			return false;
		}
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

function isAlacrittyTerminal(): boolean {
	return (
		!isKittyTerminal() &&
		Boolean(
			process.env.ALACRITTY_WINDOW_ID ||
				process.env.ALACRITTY_SOCKET ||
				process.env.TERM === "alacritty",
		)
	);
}

function wrapForTmux(sequence: string): string {
	if (!process.env.TMUX) return sequence;
	return `\x1bPtmux;${sequence.replaceAll("\x1b", "\x1b\x1b")}\x1b\\`;
}

function sendDesktopNotification(
	title: string,
	body: string,
	id = "pi-prompt",
	urgency: "low" | "normal" | "critical" = "normal",
): void {
	const safeTitle = sanitize(title, "Pi", 80);
	const safeBody = sanitize(body, "Ready for input", 160);

	// Prefer native desktop D-Bus notification via notify-send on Linux:
	// unlike Kitty OSC 99 inside tmux (which tmux `allow-passthrough on` drops for
	// background windows), notify-send works reliably from background tmux windows,
	// inactive Hyprland workspaces, Kitty, and Alacritty alike.
	if (process.platform === "linux" && process.env.DBUS_SESSION_BUS_ADDRESS) {
		execFile(
			"notify-send",
			["-a", "Pi", "-u", urgency, "--", safeTitle, safeBody],
			(err) => {
				if (err && isKittyTerminal()) {
					const uNum = urgency === "critical" ? 2 : urgency === "low" ? 0 : 1;
					process.stdout.write(wrapForTmux(`\x1b]99;i=${id}:d=0:u=${uNum};${safeTitle}\x1b\\`));
					process.stdout.write(wrapForTmux(`\x1b]99;i=${id}:p=body;${safeBody}\x1b\\`));
				}
			},
		);
		return;
	}

	if (isKittyTerminal()) {
		const uNum = urgency === "critical" ? 2 : urgency === "low" ? 0 : 1;
		process.stdout.write(wrapForTmux(`\x1b]99;i=${id}:d=0:u=${uNum};${safeTitle}\x1b\\`));
		process.stdout.write(wrapForTmux(`\x1b]99;i=${id}:p=body;${safeBody}\x1b\\`));
		return;
	}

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

	// 1) Gate pi-notify's completion alerts by focus + deliver via notify-send on Linux D-Bus
	//    so background tmux windows & Alacritty also receive notifications reliably.
	pi.events.on("pi-notify:before-notify", (raw: unknown) => {
		if (typeof raw !== "object" || raw === null) return;
		const notification = raw as NotifyPayload;
		if (notification.cancel) return;

		if (isTerminalPaneFocused()) {
			notification.cancel = true;
			return;
		}

		if (isAlacrittyTerminal() || (process.platform === "linux" && Boolean(process.env.DBUS_SESSION_BUS_ADDRESS))) {
			const title = sanitize(notification.title, "Pi", 80);
			const body = sanitize(notification.body, "Ready for input", 160);
			sendDesktopNotification(title, body, "pi-done", "normal");
			notification.cancel = true;
		}
	});

	// 2) Push desktop notification when pi-permission-system opens a review prompt (unfocused only).
	pi.events.on("permissions:ui_prompt", (raw: unknown) => {
		if (activeCtx && activeCtx.mode !== "tui") return;
		const payload = (typeof raw === "object" && raw !== null ? raw : {}) as PermissionUiPromptPayload;
		const reqId = typeof payload.requestId === "string" ? payload.requestId : undefined;
		if (reqId && reqId === lastPermissionRequestId) return;
		lastPermissionRequestId = reqId;
		lastPromptNotifyAt = Date.now();

		if (isTerminalPaneFocused()) return;

		const surface = sanitize(payload.request?.toolName ?? payload.surface ?? payload.request?.surface, "tool", 40);
		const value = typeof payload.value === "string" && payload.value.trim()
			? sanitize(payload.value, "", 100)
			: "";
		const agent = typeof payload.agentName === "string" && payload.agentName.trim()
			? ` (${sanitize(payload.agentName, "", 24)})`
			: "";
		const body = value ? `[${surface}${agent}] ${value}` : `需要确认 ${surface}${agent}`;
		sendDesktopNotification(sessionTitle("权限审查"), body, "pi-perm");
	});

	// 3) Also notify on other blocking UI prompts (e.g., ask_question) when unfocused,
	//    skipping duplicates right after permissions:ui_prompt.
	pi.on("ui_prompt_start", (event, ctx) => {
		if (ctx.mode !== "tui") return;
		activeCtx = ctx;
		if (Date.now() - lastPromptNotifyAt < 1200) return;
		if (isTerminalPaneFocused()) return;

		lastPromptNotifyAt = Date.now();
		const titleText = sanitize(event.title, "需要你的输入", 120);
		sendDesktopNotification(sessionTitle("等待确认"), titleText, "pi-ui");
	});
}

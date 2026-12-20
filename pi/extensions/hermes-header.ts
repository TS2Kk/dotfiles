import { execFile } from "node:child_process";
import { homedir } from "node:os";
import type { ExtensionAPI, ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import { VERSION } from "@earendil-works/pi-coding-agent";
import type { TUI } from "@earendil-works/pi-tui";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";

const CORE_TOOLS = new Set(["read", "write", "edit", "bash", "grep", "find", "ls"]);
const CODE_TOOLS = new Set(["codemode"]);
const AGENT_TOOLS = new Set(["subagent", "ask_question", "todo", "interactive_shell", "attach"]);

function padToWidth(text: string, width: number): string {
	const clipped = truncateToWidth(text, width, "…");
	const w = visibleWidth(clipped);
	return w < width ? clipped + " ".repeat(width - w) : clipped;
}

function abbreviateHome(cwd: string): string {
	const home = homedir();
	if (cwd === home) return "~";
	if (cwd.startsWith(`${home}/`)) return `~/${cwd.slice(home.length + 1)}`;
	return cwd;
}

function formatContextWindow(tokens: number | undefined): string {
	if (!tokens || !Number.isFinite(tokens) || tokens <= 0) return "";
	if (tokens >= 1_000_000) {
		const m = tokens / 1_000_000;
		return `${Number.isInteger(m) ? m : m.toFixed(1)}M`;
	}
	return `${Math.round(tokens / 1000)}k`;
}

function groupTools(tools: string[]): Array<{ label: string; items: string[] }> {
	const core: string[] = [];
	const code: string[] = [];
	const agent: string[] = [];
	const ext: string[] = [];

	for (const name of [...new Set(tools)].sort()) {
		if (CORE_TOOLS.has(name)) core.push(name);
		else if (CODE_TOOLS.has(name)) code.push(name);
		else if (AGENT_TOOLS.has(name)) agent.push(name);
		else ext.push(name);
	}

	const groups: Array<{ label: string; items: string[] }> = [];
	if (core.length > 0) groups.push({ label: "core", items: core });
	if (code.length > 0) groups.push({ label: "code", items: code });
	if (agent.length > 0) groups.push({ label: "agent", items: agent });
	if (ext.length > 0) groups.push({ label: "ext", items: ext });
	return groups;
}

function packItems(items: string[], maxWidth: number, maxLines: number): string[] {
	if (items.length === 0) return [];
	const lines: string[] = [];
	let current = "";
	for (let i = 0; i < items.length; i++) {
		const item = items[i];
		const candidate = current ? `${current}, ${item}` : item;
		if (visibleWidth(candidate) <= maxWidth) {
			current = candidate;
			continue;
		}
		if (lines.length + 1 < maxLines) {
			if (current) lines.push(current);
			current = item;
		} else {
			const remaining = items.length - i;
			const suffix = current ? `, +${remaining}` : `+${remaining}`;
			lines.push(truncateToWidth(`${current}${suffix}`, maxWidth, "…"));
			return lines;
		}
	}
	if (current) lines.push(current);
	return lines;
}

export default function hermesHeaderExtension(pi: ExtensionAPI): void {
	let enabled = true;
	let activeCtx: ExtensionContext | undefined;
	let activeTui: TUI | undefined;
	let gitBranch: string | undefined;
	let gitLookupSeq = 0;

	function refreshGitBranch(cwd: string): void {
		const seq = ++gitLookupSeq;
		gitBranch = undefined;
		execFile(
			"git",
			["rev-parse", "--abbrev-ref", "HEAD"],
			{ cwd, timeout: 1500 },
			(err, stdout) => {
				if (seq !== gitLookupSeq) return;
				const branch = err ? "" : stdout.trim();
				gitBranch = branch && branch !== "HEAD" ? branch : undefined;
				activeTui?.requestRender();
			},
		);
	}

	function renderHeader(width: number, theme: Theme): string[] {
		const ctx = activeCtx;
		if (!ctx || width < 20) return [];

		const boxWidth = Math.max(20, Math.min(width, 96));
		const innerWidth = boxWidth - 4; // "│ " + content + " │"
		const border = (s: string) => theme.fg("borderMuted", s);

		const titleText = ` Pi Agent v${VERSION} `;
		const topFill = Math.max(0, boxWidth - 3 - visibleWidth(titleText));
		const topLine =
			border("╭─") +
			theme.bold(theme.fg("accent", titleText)) +
			border("─".repeat(topFill) + "╮");
		const bottomLine = border(`╰${"─".repeat(boxWidth - 2)}╯`);

		const modelId = ctx.model?.id ?? "no model";
		const provider = ctx.model?.provider ?? "";
		const ctxLabel = formatContextWindow(ctx.model?.contextWindow);
		const thinking = pi.getThinkingLevel();
		const cwdShort = abbreviateHome(ctx.cwd);
		const rawSessionId = ctx.sessionManager.getSessionId();
		const sessionShort = rawSessionId ? rawSessionId.slice(0, 8) : "ephemeral";

		const activeTools = pi.getActiveTools();
		const allCommands = pi.getCommands();
		const skills = allCommands
			.filter((c) => c.source === "skill")
			.map((c) => c.name.replace(/^skill:/, ""))
			.sort();

		const summaryText = `${activeTools.length} tools · ${skills.length} skills · ${allCommands.length} cmds`;
		const hintsText = "Alt+E sidebar · Ctrl+Shift+O view · /usage · /help";

		const row = (content: string): string =>
			border("│ ") + padToWidth(content, innerWidth) + border(" │");

		if (innerWidth < 66) {
			const modelMeta = [ctxLabel, provider].filter(Boolean).join(" · ");
			const modelLine =
				theme.bold(theme.fg("accent", modelId)) +
				(modelMeta ? theme.fg("dim", ` · ${modelMeta}`) : "");
			const envParts = [`thinking: ${thinking}`];
			if (gitBranch) envParts.push(`⎇ ${gitBranch}`);
			envParts.push(`#${sessionShort}`);
			return [
				topLine,
				row(modelLine),
				row(theme.fg("muted", cwdShort)),
				row(theme.fg("dim", envParts.join(" · "))),
				row(theme.fg("dim", summaryText)),
				row(theme.fg("dim", hintsText)),
				bottomLine,
			];
		}

		// Two-column Hermes layout
		const leftW = Math.max(26, Math.floor((innerWidth - 3) * 0.44));
		const rightW = innerWidth - 3 - leftW;
		const sep = theme.fg("borderMuted", " │ ");

		const modelMeta = [ctxLabel, provider].filter(Boolean).join(" · ");
		const leftLines: string[] = [
			theme.fg("accent", "  ▄▄▄▄▄▄▄▄▄"),
			theme.fg("accent", "    █   █"),
			theme.fg("accent", "    █   █"),
			"",
			theme.bold(theme.fg("accent", modelId)) +
				(modelMeta ? theme.fg("dim", ` · ${modelMeta}`) : ""),
			theme.fg("muted", `thinking: ${thinking}`) +
				(gitBranch ? theme.fg("dim", " · ") + theme.fg("success", `⎇ ${gitBranch}`) : ""),
			theme.fg("dim", cwdShort),
			theme.fg("dim", `session: ${sessionShort}`),
		];

		const rightLines: string[] = [theme.bold(theme.fg("accent", "Tools"))];
		const groups = groupTools(activeTools);
		for (const group of groups.slice(0, 4)) {
			const prefix = `${group.label}: `;
			const avail = Math.max(10, rightW - visibleWidth(prefix));
			const packed = packItems(group.items, avail, 1)[0] ?? "";
			rightLines.push(theme.fg("dim", prefix) + theme.fg("text", packed));
		}

		rightLines.push("");
		rightLines.push(theme.bold(theme.fg("accent", "Skills")));
		if (skills.length === 0) {
			rightLines.push(theme.fg("dim", "none"));
		} else {
			for (const line of packItems(skills, rightW, 2)) {
				rightLines.push(theme.fg("text", line));
			}
		}

		rightLines.push("");
		rightLines.push(theme.fg("dim", summaryText));
		rightLines.push(theme.fg("dim", hintsText));

		const totalRows = Math.max(leftLines.length, rightLines.length);
		const bodyLines: string[] = [];
		for (let i = 0; i < totalRows; i++) {
			const left = padToWidth(leftLines[i] ?? "", leftW);
			const right = padToWidth(rightLines[i] ?? "", rightW);
			bodyLines.push(border("│ ") + left + sep + right + border(" │"));
		}

		return [topLine, ...bodyLines, bottomLine];
	}

	function attachHeader(ctx: ExtensionContext): void {
		activeCtx = ctx;
		if (ctx.mode !== "tui") return;
		if (!enabled) {
			ctx.ui.setHeader(undefined);
			return;
		}
		ctx.ui.setHeader((tui, theme) => {
			activeTui = tui;
			return {
				render(width: number): string[] {
					return renderHeader(width, theme);
				},
				invalidate() {},
			};
		});
	}

	pi.on("session_start", async (_event, ctx) => {
		attachHeader(ctx);
		if (ctx.mode === "tui") refreshGitBranch(ctx.cwd);
	});

	pi.on("session_switch", async (_event, ctx) => {
		attachHeader(ctx);
		if (ctx.mode === "tui") refreshGitBranch(ctx.cwd);
	});

	pi.on("model_select", async (_event, ctx) => {
		activeCtx = ctx;
		if (ctx.mode === "tui") activeTui?.requestRender();
	});

	pi.on("session_shutdown", async () => {
		activeTui = undefined;
		activeCtx = undefined;
	});

	pi.registerCommand("header", {
		description: "Toggle Hermes-style startup status header (on|off)",
		handler: async (args, ctx) => {
			const arg = (args ?? "").trim().toLowerCase();
			if (arg === "on") enabled = true;
			else if (arg === "off") enabled = false;
			else enabled = !enabled;
			attachHeader(ctx);
			if (ctx.mode === "tui") {
				ctx.ui.notify(`Startup header: ${enabled ? "on" : "off"}`, "info");
			}
		},
	});
}

import type { ExtensionCommandContext, Theme } from "@earendil-works/pi-coding-agent";
import type { AutocompleteItem, Component, TUI, TuiMouseEvent, TuiMouseEventResult } from "@earendil-works/pi-tui";
import {
	ALL_THINKING_LEVELS,
	getGlobalGuardianConfigPath,
	getGlobalGuardianPolicyPath,
	getModelSupportedThinkingLevels,
	isValidThinkingLevel,
	resolveEffectiveThinkingLevel,
	saveGlobalGuardianPatch,
} from "./config.ts";
import type { GuardianEngine } from "./engine.ts";
import {
	formatDecisionSource,
	formatDuration,
	formatRiskShort,
	padToWidth,
	riskColor,
	summarizeTargetOneLine,
	truncateToWidth,
	visibleWidth,
	wrapPlainText,
} from "./entry-renderer.ts";
import { evaluateExecPolicy, formatPattern } from "./execpolicy.ts";
import type { GuardianThinkingLevel, ReviewerMode } from "./types.ts";

export interface GuardianCommandHooks {
	engine: GuardianEngine;
	agentDir: string;
	reloadConfig: (ctx: ExtensionCommandContext) => void;
	refreshStatus: (ctx: ExtensionCommandContext) => void;
}

const THINKING_SHORT_DESC: Record<GuardianThinkingLevel, string> = {
	off: "关闭思考，最快响应",
	minimal: "极简思考，极低延迟",
	low: "轻度推理，推荐默认（速度与准确率平衡）",
	medium: "中等推理，适合复杂越界场景",
	high: "深度推理，耗时较长（注意超时）",
	xhigh: "超深推理，耗时较长",
	max: "最大推理，耗时最长",
};

const SUBCOMMANDS: ReadonlyArray<{ value: string; description: string }> = [
	{ value: "auto", description: "开启自动审批" },
	{ value: "user", description: "切换为人工确认" },
	{ value: "toggle", description: "切换自动/人工模式" },
	{ value: "model", description: "设置审查模型" },
	{ value: "thinking", description: "设置审查思考档位" },
	{ value: "risk", description: "设置自动放行风险上限 (low|medium)" },
	{ value: "strict", description: "开关严格拦截 (on|off)" },
	{ value: "status", description: "查看当前状态" },
	{ value: "log", description: "查看最近审批记录" },
	{ value: "check", description: "测试命令命中的静态规则" },
	{ value: "reload", description: "重新加载策略与配置" },
];

export function getGuardianArgumentCompletions(argumentPrefix: string): AutocompleteItem[] | null {
	const trimmedStart = argumentPrefix.trimStart();
	const parts = trimmedStart.split(/\s+/);

	if (parts.length <= 1 && !argumentPrefix.endsWith(" ")) {
		const prefix = (parts[0] ?? "").toLowerCase();
		return SUBCOMMANDS.filter((c) => c.value.startsWith(prefix)).map((c) => ({
			value: c.value,
			label: c.value,
			description: c.description,
		}));
	}

	const sub = (parts[0] ?? "").toLowerCase();
	const argPrefix = (argumentPrefix.endsWith(" ") ? "" : (parts[1] ?? "")).toLowerCase();

	if (sub === "thinking" || sub === "effort" || sub === "level") {
		return ALL_THINKING_LEVELS.filter((lvl) => lvl.startsWith(argPrefix)).map((lvl) => ({
			value: `${sub} ${lvl}`,
			label: lvl,
			description: THINKING_SHORT_DESC[lvl],
		}));
	}
	if (sub === "risk") {
		return (["low", "medium"] as const)
			.filter((r) => r.startsWith(argPrefix))
			.map((r) => ({ value: `risk ${r}`, label: r }));
	}
	if (sub === "strict") {
		return (["on", "off"] as const)
			.filter((s) => s.startsWith(argPrefix))
			.map((s) => ({ value: `strict ${s}`, label: s }));
	}
	return null;
}

function clampIndex(value: number, min: number, max: number): number {
	if (max < min) return min;
	return Math.max(min, Math.min(max, value));
}

function isKeyReleaseSeq(data: string): boolean {
	// Kitty CSI u release event: \x1b[<key>;<mod>:3u
	return /^\x1b\[\d+;\d+:3[u~A-Z]$/.test(data);
}

function decodeInputKey(data: string):
	| { kind: "up" | "down" | "left" | "right" | "enter" | "escape" | "backspace" | "space" | "ctrl+j" | "ctrl+k" | "ctrl+c" }
	| { kind: "char"; char: string }
	| { kind: "other" } {
	if (data === "\x1b[A" || data === "\x1bOA") return { kind: "up" };
	if (data === "\x1b[B" || data === "\x1bOB") return { kind: "down" };
	if (data === "\x1b[D" || data === "\x1bOD") return { kind: "left" };
	if (data === "\x1b[C" || data === "\x1bOC") return { kind: "right" };
	if (data === "\r" || data === "\x1b[13u" || data === "\x1b[13;1u") return { kind: "enter" };
	if (data === "\x1b" || data === "\x1b[27u" || data === "\x1b[27;1u") return { kind: "escape" };
	if (data === "\x7f" || data === "\x08" || data === "\x1b[127u" || data === "\x1b[127;1u") {
		return { kind: "backspace" };
	}
	if (data === " " || data === "\x1b[32u" || data === "\x1b[32;1u") return { kind: "space" };
	if (data === "\x0a" || data === "\x1b[106;5u") return { kind: "ctrl+j" };
	if (data === "\x0b" || data === "\x1b[107;5u") return { kind: "ctrl+k" };
	if (data === "\x03" || data === "\x1b[99;5u") return { kind: "ctrl+c" };

	// Kitty CSI u printable key: \x1b[<code>u or \x1b[<code>;1u or \x1b[<code>;2u (shift)
	const csiU = /^\x1b\[(\d+)(?:;(1|2))?u$/.exec(data);
	if (csiU) {
		const code = Number(csiU[1]);
		if (code >= 0x20 && code !== 0x7f && code <= 0x10ffff) {
			const ch = String.fromCodePoint(code);
			if (ch === " ") return { kind: "space" };
			return { kind: "char", char: csiU[2] === "2" ? ch.toUpperCase() : ch };
		}
		return { kind: "other" };
	}

	if (!data.startsWith("\x1b") && data.length > 0) {
		const cp = data.codePointAt(0);
		if (cp !== undefined && cp >= 0x20 && cp !== 0x7f) {
			return { kind: "char", char: data };
		}
	}

	return { kind: "other" };
}

function formatStatusReport(engine: GuardianEngine, ctx: ExtensionCommandContext, agentDir: string): string {
	const cfg = engine.getConfig();
	const stats = engine.getStats();
	const resolvedModel = engine.resolveReviewModel(ctx);
	const effectiveThinking = resolveEffectiveThinkingLevel(resolvedModel, cfg.thinkingLevel);
	const modelText =
		cfg.provider && cfg.model
			? `${cfg.provider}/${cfg.model}${resolvedModel ? "" : " (未找到，回退会话模型)"}`
			: `跟随主会话 (${resolvedModel ? `${resolvedModel.provider}/${resolvedModel.id}` : "未选定"})`;
	const thinkingText =
		effectiveThinking === cfg.thinkingLevel
			? effectiveThinking
			: `${cfg.thinkingLevel} -> ${effectiveThinking} (模型限制)`;
	const breakerMs = engine.breakerRemainingMs();
	const lines = [
		`Codex Guardian 状态:`,
		`  自动审批: ${cfg.reviewer === "auto" ? "开启 (auto)" : "关闭 (user)"} · 严格拦截: ${cfg.strictAutoReview ? "开" : "关"}`,
		`  风险上限: ${cfg.maxAutoApproveRisk} · 中风险授权要求: ${cfg.minAuthorizationForMedium} · 策略: ${cfg.profile}`,
		`  审查模型: ${modelText} · 思考档位: ${thinkingText}`,
		`  静态规则: ${cfg.rules.length} 条 · 超时: ${cfg.timeoutMs}ms`,
		`  本会话统计: ✓放行=${stats.allowed} ✓联网=${stats.allowedNet} ✗拦截=${stats.denied} ?人工=${stats.deferred} (规则=${stats.execpolicyHits}, AI=${stats.llmReviews})`,
	];
	if (breakerMs > 0) {
		lines.push(`  熔断保护: 开启（剩余 ${Math.ceil(breakerMs / 1000)}s）`);
	}
	if (stats.lastDecision) {
		const last = stats.lastDecision;
		lines.push(
			`  最近一条: [${last.outcome} · ${last.riskLevel}/${last.riskScore} · ${formatDecisionSource(last.decisionSource)}] ${summarizeTargetOneLine(last.value)}`,
		);
	}
	lines.push(`  策略文件: ${getGlobalGuardianPolicyPath(agentDir)}`);
	lines.push(`  用户配置: ${getGlobalGuardianConfigPath(agentDir)}`);
	return lines.join("\n");
}

function formatRecentLog(engine: GuardianEngine): string {
	const recent = engine.getStats().recent;
	if (recent.length === 0) {
		return "本会话暂无 Guardian 审批记录。";
	}
	const tail = recent.slice(-10);
	const lines = ["最近 Guardian 审批记录（最多 10 条）："];
	for (const entry of tail) {
		const time = entry.timestamp.slice(11, 19);
		const thinking = entry.thinkingLevel ? `/${entry.thinkingLevel}` : "";
		lines.push(
			`  ${time} [${entry.outcome} · ${formatRiskShort(entry.riskLevel)}/${entry.riskScore} · ${formatDecisionSource(entry.decisionSource)}${thinking}] ${summarizeTargetOneLine(entry.value)} — ${entry.rationale}`,
		);
	}
	return lines.join("\n");
}

interface ModelOption {
	spec: string; // "chat" or "provider/id"
	label: string;
	hint: string;
	isScoped: boolean;
}

function collectModelOptions(ctx: ExtensionCommandContext): ModelOption[] {
	const available = ctx.modelRegistry.getAvailable();
	const scopedSet = new Set<string>();
	for (const item of ctx.scopedModels ?? []) {
		const m = (item as { model?: { provider?: string; id?: string } })?.model;
		if (m?.provider && m?.id) scopedSet.add(`${m.provider}/${m.id}`);
	}

	const sessionLabel = ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : "未选定";
	const options: ModelOption[] = [
		{
			spec: "chat",
			label: "跟随主会话",
			hint: sessionLabel,
			isScoped: true,
		},
	];

	const scopedList: ModelOption[] = [];
	const otherList: ModelOption[] = [];
	const seen = new Set<string>();

	for (const m of available) {
		const spec = `${m.provider}/${m.id}`;
		if (seen.has(spec)) continue;
		seen.add(spec);
		const levels = getModelSupportedThinkingLevels(m);
		const levelSummary = levels.length === 1 && levels[0] === "off" ? "无思考" : levels.join("/");
		const isScoped = scopedSet.has(spec);
		const opt: ModelOption = {
			spec,
			label: spec,
			hint: isScoped ? `★ ${levelSummary}` : levelSummary,
			isScoped,
		};
		if (isScoped) scopedList.push(opt);
		else otherList.push(opt);
	}

	scopedList.sort((a, b) => a.spec.localeCompare(b.spec));
	otherList.sort((a, b) => a.spec.localeCompare(b.spec));
	return [...options, ...scopedList, ...otherList];
}

type PanelView = "main" | "model" | "log";

interface MainRowDef {
	id: "auto" | "model" | "thinking" | "risk" | "strict" | "log" | "reload";
	label: string;
	value: string;
	valueColor: "success" | "muted" | "accent" | "warning";
	description: string;
}

async function openGuardianSettingsPanel(
	ctx: ExtensionCommandContext,
	hooks: GuardianCommandHooks,
): Promise<void> {
	const { engine, agentDir } = hooks;

	await ctx.ui.custom<void>(
		(tui: TUI, theme: Theme, _kb: unknown, done: (res: void) => void): Component => {
			let view: PanelView = "main";
			let mainIdx = 0;
			let notice: string | undefined;

			// Model picker subview state
			let allModels: ModelOption[] = [];
			let modelSearchMode = false;
			let modelQuery = "";
			let modelIdx = 0;
			let modelScroll = 0;

			// Audit log subview state
			let logIdx = 0;
			let logScroll = 0;
			const expandedLogs = new Set<number>();

			// Row hit map for mouse clicks (y offset inside component -> action)
			let rowHits: Array<{ y: number; action: () => void }> = [];

			const persistPatch = (
				patch: Parameters<typeof saveGlobalGuardianPatch>[0],
				feedback?: string,
			) => {
				try {
					saveGlobalGuardianPatch(patch, agentDir);
				} catch {
					// ignore persistence error
				}
				hooks.refreshStatus(ctx);
				if (feedback) notice = feedback;
			};

			const getMainRows = (): MainRowDef[] => {
				const cfg = engine.getConfig();
				const stats = engine.getStats();
				const configuredFound =
					cfg.provider && cfg.model
						? ctx.modelRegistry.find(cfg.provider, cfg.model)
						: undefined;
				const activeModel = engine.resolveReviewModel(ctx);
				const effectiveThinking = resolveEffectiveThinkingLevel(activeModel, cfg.thinkingLevel);

				let modelValue: string;
				let modelColor: MainRowDef["valueColor"] = "accent";
				if (cfg.provider && cfg.model) {
					modelValue = configuredFound
						? `${cfg.provider}/${cfg.model}`
						: `${cfg.provider}/${cfg.model} (回退)`;
					modelColor = configuredFound ? "accent" : "warning";
				} else {
					modelValue = activeModel ? `跟随会话 (${activeModel.id})` : "跟随会话";
					modelColor = "muted";
				}

				const thinkingValue =
					effectiveThinking === cfg.thinkingLevel
						? cfg.thinkingLevel
						: `${cfg.thinkingLevel} → ${effectiveThinking}`;

				const totalAuto = stats.allowed + stats.allowedNet;
				const logParts: string[] = [];
				if (totalAuto > 0) logParts.push(`✓${totalAuto}`);
				if (stats.denied > 0) logParts.push(`✗${stats.denied}`);
				if (stats.deferred > 0) logParts.push(`?${stats.deferred}`);
				const logValue = logParts.length > 0 ? logParts.join(" ") : "暂无";

				return [
					{
						id: "auto",
						label: "自动审批",
						value: cfg.reviewer === "auto" ? "● 开启" : "○ 关闭",
						valueColor: cfg.reviewer === "auto" ? "success" : "muted",
						description: "开启由 Guardian 自动审查，关闭则人工确认",
					},
					{
						id: "model",
						label: "审查模型",
						value: modelValue,
						valueColor: modelColor,
						description: "风险审查使用的模型，回车进入列表切换",
					},
					{
						id: "thinking",
						label: "思考档位",
						value: thinkingValue,
						valueColor: effectiveThinking === "off" ? "muted" : "accent",
						description: THINKING_SHORT_DESC[effectiveThinking],
					},
					{
						id: "risk",
						label: "放行上限",
						value: cfg.maxAutoApproveRisk,
						valueColor: cfg.maxAutoApproveRisk === "medium" ? "warning" : "success",
						description: "自动放行最高风险等级（high/critical 始终拦截）",
					},
					{
						id: "strict",
						label: "严格拦截",
						value: cfg.strictAutoReview ? "● 开启" : "○ 关闭",
						valueColor: cfg.strictAutoReview ? "accent" : "muted",
						description: "高风险或异常直接拒绝，关闭则回退人工确认",
					},
					{
						id: "log",
						label: "审批记录",
						value: `${logValue} ▸`,
						valueColor: stats.denied > 0 ? "warning" : "muted",
						description: "查看本会话审批记录与明细",
					},
					{
						id: "reload",
						label: "重载配置",
						value: `${cfg.rules.length} 条规则`,
						valueColor: "muted",
						description: "重新加载策略与配置文件",
					},
				];
			};

			const cycleThinking = (delta: 1 | -1) => {
				const cfg = engine.getConfig();
				const activeModel = engine.resolveReviewModel(ctx);
				const supported = getModelSupportedThinkingLevels(activeModel);
				const current = resolveEffectiveThinkingLevel(activeModel, cfg.thinkingLevel);
				const idx = Math.max(0, supported.indexOf(current));
				const next = supported[(idx + delta + supported.length) % supported.length];
				engine.setConfig({ ...cfg, thinkingLevel: next });
				persistPatch({ thinkingLevel: next }, `思考档位已设为 ${next}`);
			};

			const activateMainRow = (id: MainRowDef["id"], dir: 1 | -1 = 1) => {
				const cfg = engine.getConfig();
				notice = undefined;

				if (id === "auto") {
					const next: ReviewerMode = cfg.reviewer === "auto" ? "user" : "auto";
					engine.setMode(next);
					persistPatch({ reviewer: next }, next === "auto" ? "已开启自动审批" : "已切回人工确认");
				} else if (id === "model") {
					allModels = collectModelOptions(ctx);
					modelQuery = "";
					modelSearchMode = false;
					const curSpec = cfg.provider && cfg.model ? `${cfg.provider}/${cfg.model}` : "chat";
					const foundIdx = allModels.findIndex((m) => m.spec === curSpec);
					modelIdx = foundIdx >= 0 ? foundIdx : 0;
					modelScroll = 0;
					view = "model";
				} else if (id === "thinking") {
					cycleThinking(dir);
				} else if (id === "risk") {
					const next = cfg.maxAutoApproveRisk === "medium" ? "low" : "medium";
					engine.setConfig({ ...cfg, maxAutoApproveRisk: next });
					persistPatch({ maxAutoApproveRisk: next }, `放行上限已设为 ${next}`);
				} else if (id === "strict") {
					const next = !cfg.strictAutoReview;
					engine.setConfig({ ...cfg, strictAutoReview: next });
					persistPatch({ strictAutoReview: next }, next ? "已开启严格拦截" : "异常时将回退人工确认");
				} else if (id === "log") {
					logIdx = 0;
					logScroll = 0;
					expandedLogs.clear();
					view = "log";
				} else if (id === "reload") {
					hooks.reloadConfig(ctx);
					hooks.refreshStatus(ctx);
					notice = "已重新加载策略与配置";
				}
				tui.requestRender();
			};

			const getFilteredModels = (): ModelOption[] => {
				const q = modelQuery.trim().toLowerCase();
				if (!q) return allModels;
				const terms = q.split(/\s+/).filter(Boolean);
				return allModels.filter((m) => {
					const hay = `${m.spec} ${m.label} ${m.hint}`.toLowerCase();
					return terms.every((t) => hay.includes(t));
				});
			};

			const applySelectedModel = (option: ModelOption) => {
				const cfg = engine.getConfig();
				if (option.spec === "chat") {
					engine.setConfig({ ...cfg, provider: undefined, model: undefined });
					persistPatch({ provider: undefined, model: undefined }, "已设为跟随主会话模型");
				} else {
					const slash = option.spec.indexOf("/");
					const provider = option.spec.slice(0, slash);
					const model = option.spec.slice(slash + 1);
					engine.setConfig({ ...cfg, provider, model });
					persistPatch({ provider, model }, `审查模型已设为 ${option.spec}`);
				}
				view = "main";
				tui.requestRender();
			};

			const renderBox = (
				width: number,
				title: string,
				titleBadge: string,
				bodyRows: Array<{ line: string; onClick?: () => void }>,
				footerLine: string,
			): string[] => {
				const boxW = Math.max(16, Math.min(width, 74));
				const innerW = Math.max(14, boxW - 2);
				const b = (s: string) => theme.fg("border", s);
				const out: string[] = [];
				rowHits = [];

				const badgePart = titleBadge ? ` ${titleBadge}` : "";
				const headPlainW = visibleWidth(` ${title} `) + visibleWidth(badgePart);
				const topFill = Math.max(0, boxW - 3 - headPlainW);
				out.push(
					truncateToWidth(
						b("╭─") +
							theme.bold(theme.fg("accent", ` ${title} `)) +
							badgePart +
							b(`${"─".repeat(topFill)}╮`),
						boxW,
						"…",
					),
				);

				for (const row of bodyRows) {
					const y = out.length;
					out.push(`${b("│")}${padToWidth(row.line, innerW)}${b("│")}`);
					if (row.onClick) rowHits.push({ y, action: row.onClick });
				}

				out.push(b(`├${"─".repeat(innerW)}┤`));
				out.push(`${b("│")}${padToWidth(` ${footerLine}`, innerW)}${b("│")}`);
				out.push(b(`╰${"─".repeat(innerW)}╯`));
				return out;
			};

			const renderMainView = (width: number): string[] => {
				const cfg = engine.getConfig();
				const breakerMs = engine.breakerRemainingMs();
				const rows = getMainRows();
				mainIdx = clampIndex(mainIdx, 0, rows.length - 1);

				const boxW = Math.max(16, Math.min(width, 74));
				const innerW = Math.max(14, boxW - 2);
				const badgeText =
					breakerMs > 0
						? theme.fg("error", `[熔断 ${Math.ceil(breakerMs / 1000)}s]`)
						: cfg.reviewer === "auto"
							? theme.fg("success", "[AUTO]")
							: theme.fg("muted", "[USER]");

				const body: Array<{ line: string; onClick?: () => void }> = [];
				const labelCol = 14;

				rows.forEach((row, idx) => {
					const selected = idx === mainIdx;
					const cursor = selected ? theme.fg("accent", "❯") : " ";
					const labelText = selected
						? theme.bold(theme.fg("text", padToWidth(row.label, labelCol)))
						: theme.fg("muted", padToWidth(row.label, labelCol));
					const valBudget = Math.max(8, innerW - labelCol - 5);
					const valClipped = truncateToWidth(row.value, valBudget, "…");
					const valText = selected
						? theme.bold(theme.fg(row.valueColor, valClipped))
						: theme.fg(row.valueColor, valClipped);
					body.push({
						line: ` ${cursor} ${labelText} ${valText}`,
						onClick: () => {
							mainIdx = idx;
							activateMainRow(row.id, 1);
						},
					});
				});

				const selectedRow = rows[mainIdx];
				body.push({ line: "" });
				const descText = notice
					? theme.fg("success", `✓ ${notice}`)
					: theme.fg("dim", selectedRow.description);
				body.push({ line: ` ${truncateToWidth(descText, innerW - 2, "…")}` });

				const footer = theme.fg("dim", "↑↓/jk 移动 · Enter/←→ 切换 · Esc/q 关闭");
				return renderBox(width, "Codex Guardian", badgeText, body, footer);
			};

			const renderModelView = (width: number): string[] => {
				const cfg = engine.getConfig();
				const curSpec = cfg.provider && cfg.model ? `${cfg.provider}/${cfg.model}` : "chat";
				const filtered = getFilteredModels();
				modelIdx = clampIndex(modelIdx, 0, Math.max(0, filtered.length - 1));

				const boxW = Math.max(16, Math.min(width, 74));
				const innerW = Math.max(14, boxW - 2);
				const maxRows = Math.max(6, Math.min(12, (tui.terminal.rows || 24) - 10));

				if (modelIdx < modelScroll) modelScroll = modelIdx;
				if (modelIdx >= modelScroll + maxRows) modelScroll = modelIdx - maxRows + 1;
				modelScroll = clampIndex(modelScroll, 0, Math.max(0, filtered.length - maxRows));

				const body: Array<{ line: string; onClick?: () => void }> = [];
				const promptPrefix = modelSearchMode ? theme.fg("accent", "/") : theme.fg("dim", "/");
				const queryDisplay = modelQuery
					? theme.fg("text", modelQuery) + (modelSearchMode ? theme.fg("accent", "▏") : "")
					: theme.fg("dim", modelSearchMode ? "输入筛选模型…▏" : "按 / 搜索模型");
				body.push({ line: ` ${promptPrefix} ${queryDisplay}` });
				body.push({ line: theme.fg("border", ` ${"─".repeat(Math.max(4, innerW - 2))}`) });

				if (filtered.length === 0) {
					body.push({ line: theme.fg("dim", " 无匹配模型") });
				} else {
					const visible = filtered.slice(modelScroll, modelScroll + maxRows);
					visible.forEach((opt, offset) => {
						const absIdx = modelScroll + offset;
						const selected = absIdx === modelIdx;
						const isCurrent = opt.spec === curSpec;
						const cursor = selected ? theme.fg("accent", "❯") : isCurrent ? theme.fg("success", "●") : " ";
						const hintClipped = truncateToWidth(opt.hint, 22, "…");
						const hintW = visibleWidth(hintClipped);
						const labelBudget = Math.max(10, innerW - hintW - 6);
						const labelClipped = truncateToWidth(opt.label, labelBudget, "…");
						const labelStyled = selected
							? theme.bold(theme.fg("text", labelClipped))
							: isCurrent
								? theme.fg("success", labelClipped)
								: theme.fg("text", labelClipped);
						const gap = Math.max(1, innerW - 4 - visibleWidth(labelClipped) - hintW);
						const hintStyled = opt.isScoped
							? theme.fg("accent", hintClipped)
							: theme.fg("dim", hintClipped);
						body.push({
							line: ` ${cursor} ${labelStyled}${" ".repeat(gap)}${hintStyled}`,
							onClick: () => {
								modelIdx = absIdx;
								applySelectedModel(opt);
							},
						});
					});
				}

				const countBadge = theme.fg("dim", `[${filtered.length}]`);
				const footer = modelSearchMode
					? theme.fg("dim", "输入筛选 · ↑↓/Ctrl+J/K 移动 · Enter 确认 · Esc 退出搜索")
					: theme.fg("dim", "↑↓/jk 移动 · / 搜索 · Enter 选择 · Esc/h 返回");
				return renderBox(width, "选择审查模型", countBadge, body, footer);
			};

			const renderLogView = (width: number): string[] => {
				const entries = [...engine.getStats().recent].reverse();
				logIdx = clampIndex(logIdx, 0, Math.max(0, entries.length - 1));

				const boxW = Math.max(16, Math.min(width, 74));
				const innerW = Math.max(14, boxW - 2);
				const maxLines = Math.max(6, Math.min(16, (tui.terminal.rows || 24) - 9));

				const renderedRows: Array<{ entryIdx: number; line: string; onClick?: () => void }> = [];
				if (entries.length === 0) {
					renderedRows.push({ entryIdx: 0, line: theme.fg("dim", " 本会话暂无审批记录") });
				} else {
					entries.forEach((entry, idx) => {
						const selected = idx === logIdx;
						const expanded = expandedLogs.has(idx);
						const cursor = selected ? theme.fg("accent", "❯") : " ";
						const chev = theme.fg("dim", expanded ? "▾" : "▸");
						const icon =
							entry.outcome === "deny"
								? theme.fg("error", "✗")
								: entry.outcome === "defer-to-user"
									? theme.fg("muted", "?")
									: theme.fg("success", "✓");
						const time = theme.fg("dim", entry.timestamp.slice(11, 19));
						const meta = theme.fg(riskColor(entry.riskLevel), formatRiskShort(entry.riskLevel));
						const prefix = ` ${cursor}${chev} ${icon} ${time} [${meta}] `;
						const targetBudget = Math.max(8, innerW - visibleWidth(prefix) - 1);
						const targetText = truncateToWidth(summarizeTargetOneLine(entry.value), targetBudget, "…");
						const toggleEntry = () => {
							logIdx = idx;
							if (expandedLogs.has(idx)) expandedLogs.delete(idx);
							else expandedLogs.add(idx);
							tui.requestRender();
						};
						renderedRows.push({
							entryIdx: idx,
							line: `${prefix}${selected ? theme.bold(theme.fg("text", targetText)) : theme.fg("text", targetText)}`,
							onClick: toggleEntry,
						});

						if (expanded) {
							const src = formatDecisionSource(entry.decisionSource);
							const modelBit = entry.modelId
								? ` · ${entry.modelId}${entry.thinkingLevel ? ` (${entry.thinkingLevel})` : ""}`
								: "";
							const durBit = entry.durationMs > 0 ? ` · ${formatDuration(entry.durationMs)}` : "";
							const metaLine = `${entry.outcome} · ${entry.riskLevel}/${entry.riskScore} · ${src} · 授权 ${entry.userAuthorization}${modelBit}${durBit}`;
							for (const l of wrapPlainText(metaLine, Math.max(10, innerW - 8))) {
								renderedRows.push({
									entryIdx: idx,
									line: `${theme.fg("dim", "     │ ")}${theme.fg("dim", l)}`,
									onClick: toggleEntry,
								});
							}
							for (const l of wrapPlainText(`目标: ${entry.value}`, Math.max(10, innerW - 8))) {
								renderedRows.push({
									entryIdx: idx,
									line: `${theme.fg("dim", "     │ ")}${theme.fg("text", l)}`,
									onClick: toggleEntry,
								});
							}
							if (entry.rationale) {
								for (const l of wrapPlainText(`理由: ${entry.rationale}`, Math.max(10, innerW - 8))) {
									renderedRows.push({
										entryIdx: idx,
										line: `${theme.fg("dim", "     │ ")}${theme.fg(entry.outcome === "deny" ? "warning" : "muted", l)}`,
										onClick: toggleEntry,
									});
								}
							}
						}
					});
				}

				const selectedRowPos = renderedRows.findIndex((r) => r.entryIdx === logIdx);
				if (selectedRowPos >= 0) {
					if (selectedRowPos < logScroll) logScroll = selectedRowPos;
					if (selectedRowPos >= logScroll + maxLines) logScroll = selectedRowPos - maxLines + 1;
				}
				logScroll = clampIndex(logScroll, 0, Math.max(0, renderedRows.length - maxLines));
				const visible = renderedRows.slice(logScroll, logScroll + maxLines);

				const badge = theme.fg("dim", `[${entries.length}]`);
				const footer = theme.fg("dim", "↑↓/jk 移动 · Enter/Space 展开 · Esc/h 返回");
				return renderBox(width, "审批记录", badge, visible, footer);
			};

			return {
				render(width: number): string[] {
					if (view === "model") return renderModelView(width);
					if (view === "log") return renderLogView(width);
					return renderMainView(width);
				},
				invalidate() {},
				handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
					if (event.type !== "click" || event.button !== "left") return undefined;
					const hit = rowHits.find((r) => r.y === event.y);
					if (hit) {
						hit.action();
						return { handled: true };
					}
					return undefined;
				},
				handleInput(data: string) {
					if (isKeyReleaseSeq(data)) return;
					const key = decodeInputKey(data);

					if (key.kind === "ctrl+c") {
						done(undefined);
						return;
					}

					if (view === "main") {
						const rows = getMainRows();
						if (key.kind === "escape" || (key.kind === "char" && (key.char === "q" || key.char === "Q"))) {
							done(undefined);
							return;
						}
						if (key.kind === "up" || (key.kind === "char" && key.char === "k") || key.kind === "ctrl+k") {
							mainIdx = (mainIdx - 1 + rows.length) % rows.length;
							notice = undefined;
							tui.requestRender();
							return;
						}
						if (key.kind === "down" || (key.kind === "char" && key.char === "j") || key.kind === "ctrl+j") {
							mainIdx = (mainIdx + 1) % rows.length;
							notice = undefined;
							tui.requestRender();
							return;
						}
						if (key.kind === "left" || (key.kind === "char" && key.char === "h")) {
							const id = rows[mainIdx]?.id;
							if (id === "thinking" || id === "auto" || id === "risk" || id === "strict") {
								activateMainRow(id, -1);
							}
							return;
						}
						if (
							key.kind === "enter" ||
							key.kind === "space" ||
							key.kind === "right" ||
							(key.kind === "char" && key.char === "l")
						) {
							const id = rows[mainIdx]?.id;
							if (id) activateMainRow(id, 1);
							return;
						}
						return;
					}

					if (view === "model") {
						const filtered = getFilteredModels();
						if (modelSearchMode) {
							if (key.kind === "escape") {
								modelSearchMode = false;
								tui.requestRender();
								return;
							}
							if (key.kind === "enter") {
								const opt = filtered[modelIdx];
								if (opt) applySelectedModel(opt);
								return;
							}
							if (key.kind === "up" || key.kind === "ctrl+k") {
								if (filtered.length > 0) modelIdx = (modelIdx - 1 + filtered.length) % filtered.length;
								tui.requestRender();
								return;
							}
							if (key.kind === "down" || key.kind === "ctrl+j") {
								if (filtered.length > 0) modelIdx = (modelIdx + 1) % filtered.length;
								tui.requestRender();
								return;
							}
							if (key.kind === "backspace") {
								modelQuery = modelQuery.slice(0, -1);
								modelIdx = 0;
								modelScroll = 0;
								tui.requestRender();
								return;
							}
							if (key.kind === "space") {
								modelQuery += " ";
								modelIdx = 0;
								modelScroll = 0;
								tui.requestRender();
								return;
							}
							if (key.kind === "char") {
								modelQuery += key.char;
								modelIdx = 0;
								modelScroll = 0;
								tui.requestRender();
								return;
							}
							return;
						}

						if (
							key.kind === "escape" ||
							key.kind === "left" ||
							(key.kind === "char" && (key.char === "h" || key.char === "q" || key.char === "Q"))
						) {
							view = "main";
							tui.requestRender();
							return;
						}
						if (key.kind === "char" && key.char === "/") {
							modelSearchMode = true;
							tui.requestRender();
							return;
						}
						if (key.kind === "up" || (key.kind === "char" && key.char === "k") || key.kind === "ctrl+k") {
							if (filtered.length > 0) modelIdx = (modelIdx - 1 + filtered.length) % filtered.length;
							tui.requestRender();
							return;
						}
						if (key.kind === "down" || (key.kind === "char" && key.char === "j") || key.kind === "ctrl+j") {
							if (filtered.length > 0) modelIdx = (modelIdx + 1) % filtered.length;
							tui.requestRender();
							return;
						}
						if (
							key.kind === "enter" ||
							key.kind === "right" ||
							(key.kind === "char" && key.char === "l")
						) {
							const opt = filtered[modelIdx];
							if (opt) applySelectedModel(opt);
							return;
						}
						return;
					}

					if (view === "log") {
						const count = engine.getStats().recent.length;
						if (
							key.kind === "escape" ||
							key.kind === "left" ||
							(key.kind === "char" && (key.char === "h" || key.char === "q" || key.char === "Q"))
						) {
							view = "main";
							tui.requestRender();
							return;
						}
						if (key.kind === "up" || (key.kind === "char" && key.char === "k") || key.kind === "ctrl+k") {
							if (count > 0) logIdx = (logIdx - 1 + count) % count;
							tui.requestRender();
							return;
						}
						if (key.kind === "down" || (key.kind === "char" && key.char === "j") || key.kind === "ctrl+j") {
							if (count > 0) logIdx = (logIdx + 1) % count;
							tui.requestRender();
							return;
						}
						if (
							key.kind === "enter" ||
							key.kind === "space" ||
							key.kind === "right" ||
							(key.kind === "char" && key.char === "l")
						) {
							if (count > 0) {
								if (expandedLogs.has(logIdx)) expandedLogs.delete(logIdx);
								else expandedLogs.add(logIdx);
								tui.requestRender();
							}
						}
					}
				},
			};
		},
		{
			overlay: true,
			overlayOptions: () => ({
				verticalAlign: "center",
				horizontalAlign: "center",
			}),
		},
	);
}

export async function handleGuardianCommand(
	args: string,
	ctx: ExtensionCommandContext,
	hooks: GuardianCommandHooks,
): Promise<void> {
	const raw = (args ?? "").trim();
	const [subRaw = "", ...rest] = raw.split(/\s+/).filter(Boolean);
	const sub = subRaw.toLowerCase();
	const tail = rest.join(" ").trim();
	const { engine, agentDir } = hooks;

	const switchMode = (mode: ReviewerMode) => {
		engine.setMode(mode);
		try {
			saveGlobalGuardianPatch({ reviewer: mode }, agentDir);
		} catch {
			// ignore persistence error
		}
		hooks.refreshStatus(ctx);
		ctx.ui.notify(
			mode === "auto" ? "Guardian 自动审批：已开启" : "Guardian 自动审批：已关闭（人工确认）",
			"info",
		);
	};

	if (sub === "auto" || sub === "on" || sub === "enable") {
		switchMode("auto");
		return;
	}

	if (sub === "user" || sub === "manual" || sub === "off") {
		switchMode("user");
		return;
	}

	if (sub === "toggle") {
		switchMode(engine.getMode() === "auto" ? "user" : "auto");
		return;
	}

	if (sub === "status") {
		ctx.ui.notify(formatStatusReport(engine, ctx, agentDir), "info");
		return;
	}

	if (sub === "log" || sub === "audit") {
		ctx.ui.notify(formatRecentLog(engine), "info");
		return;
	}

	if (sub === "reload") {
		hooks.reloadConfig(ctx);
		hooks.refreshStatus(ctx);
		ctx.ui.notify("已重新加载 Guardian 配置。", "info");
		return;
	}

	if (sub === "thinking" || sub === "effort" || sub === "level") {
		const cfg = engine.getConfig();
		const reviewModel = engine.resolveReviewModel(ctx);
		const supported = getModelSupportedThinkingLevels(reviewModel);
		let level = tail.toLowerCase();
		if (!level && ctx.hasUI) {
			const options = supported.map((lvl) => `${lvl} — ${THINKING_SHORT_DESC[lvl]}`);
			const picked = await ctx.ui.select("选择 Guardian 思考档位", options);
			if (!picked) return;
			level = picked.split(/\s+/)[0] ?? "";
		}
		if (!level || !isValidThinkingLevel(level)) {
			ctx.ui.notify(`用法：/guardian thinking <${supported.join("|")}>`, "warning");
			return;
		}
		const effective = resolveEffectiveThinkingLevel(reviewModel, level);
		engine.setConfig({ ...cfg, thinkingLevel: level });
		try {
			saveGlobalGuardianPatch({ thinkingLevel: level }, agentDir);
		} catch {
			// ignore
		}
		hooks.refreshStatus(ctx);
		const clampNote = effective !== level ? `（当前模型实际使用 ${effective}）` : "";
		ctx.ui.notify(`Guardian 思考档位已设为 ${level}${clampNote}`, "info");
		return;
	}

	if (sub === "risk") {
		if (tail !== "low" && tail !== "medium") {
			ctx.ui.notify("用法：/guardian risk <low|medium>", "warning");
			return;
		}
		const cfg = engine.getConfig();
		engine.setConfig({ ...cfg, maxAutoApproveRisk: tail });
		try {
			saveGlobalGuardianPatch({ maxAutoApproveRisk: tail }, agentDir);
		} catch {
			// ignore
		}
		hooks.refreshStatus(ctx);
		ctx.ui.notify(`Guardian 自动放行上限已设为 ${tail}`, "info");
		return;
	}

	if (sub === "strict") {
		const val = tail.toLowerCase();
		if (val !== "on" && val !== "off" && val !== "true" && val !== "false") {
			ctx.ui.notify("用法：/guardian strict <on|off>", "warning");
			return;
		}
		const next = val === "on" || val === "true";
		const cfg = engine.getConfig();
		engine.setConfig({ ...cfg, strictAutoReview: next });
		try {
			saveGlobalGuardianPatch({ strictAutoReview: next }, agentDir);
		} catch {
			// ignore
		}
		hooks.refreshStatus(ctx);
		ctx.ui.notify(`Guardian 严格拦截：${next ? "开启" : "关闭（异常回退人工确认）"}`, "info");
		return;
	}

	if (sub === "check") {
		if (!tail) {
			ctx.ui.notify("用法：/guardian check <bash command>", "warning");
			return;
		}
		const cfg = engine.getConfig();
		const hit = evaluateExecPolicy(tail, cfg.rules, "all");
		if (!hit) {
			ctx.ui.notify(
				`未命中静态规则 -> 进入 ${cfg.reviewer === "auto" ? "Guardian AI 审查" : "人工确认"}`,
				"info",
			);
			return;
		}
		ctx.ui.notify(
			`命中 [${hit.decision}] \`${formatPattern(hit.rule.pattern)}\` — ${hit.reason}`,
			hit.decision === "deny" ? "warning" : "info",
		);
		return;
	}

	if (sub === "model") {
		let spec = tail;
		if (!spec && ctx.hasUI) {
			const options = collectModelOptions(ctx);
			const picked = await ctx.ui.select(
				"选择 Guardian 审查模型",
				options.map((o) => `${o.spec === "chat" ? "chat" : o.spec} — ${o.hint}`),
			);
			if (!picked) return;
			spec = picked.split(/\s+—\s+/)[0]?.trim() ?? "";
		}
		if (!spec) {
			ctx.ui.notify("用法：/guardian model <provider/modelId | chat>", "warning");
			return;
		}
		const cfg = engine.getConfig();
		if (spec === "chat" || spec === "session" || spec === "default") {
			engine.setConfig({ ...cfg, provider: undefined, model: undefined });
			try {
				saveGlobalGuardianPatch({ provider: undefined, model: undefined }, agentDir);
			} catch {
				// ignore
			}
			hooks.refreshStatus(ctx);
			ctx.ui.notify("Guardian 审查模型已设为跟随主会话。", "info");
			return;
		}
		const slash = spec.indexOf("/");
		if (slash <= 0 || slash === spec.length - 1) {
			ctx.ui.notify("模型格式应为 provider/modelId（或 chat）。", "error");
			return;
		}
		const provider = spec.slice(0, slash).trim();
		const model = spec.slice(slash + 1).trim();
		const found = ctx.modelRegistry.find(provider, model);
		if (!found) {
			ctx.ui.notify(`未在模型注册表中找到 ${provider}/${model}，未修改配置。`, "error");
			return;
		}
		engine.setConfig({ ...cfg, provider, model });
		try {
			saveGlobalGuardianPatch({ provider, model }, agentDir);
		} catch {
			// ignore
		}
		hooks.refreshStatus(ctx);
		ctx.ui.notify(`Guardian 审查模型已切换为 ${provider}/${model}`, "info");
		return;
	}

	// Interactive settings panel when called with no arguments in TUI
	if (!sub && ctx.hasUI) {
		if (ctx.mode === "tui" && typeof ctx.ui.custom === "function") {
			await openGuardianSettingsPanel(ctx, hooks);
			return;
		}
		// Fallback for non-TUI UI modes (e.g. RPC)
		const cfg = engine.getConfig();
		const modeAction = cfg.reviewer === "auto" ? "关闭自动审批（切换人工确认）" : "开启自动审批";
		const picked = await ctx.ui.select(
			`Codex Guardian (${cfg.reviewer === "auto" ? "自动审批" : "人工确认"} · ${cfg.thinkingLevel})`,
			[
				modeAction,
				"切换审查模型",
				"切换思考档位",
				`放行上限 (${cfg.maxAutoApproveRisk} -> ${cfg.maxAutoApproveRisk === "medium" ? "low" : "medium"})`,
				"查看状态",
				"查看审批记录",
				"重载配置",
			],
		);
		if (!picked) return;
		if (picked === modeAction) switchMode(cfg.reviewer === "auto" ? "user" : "auto");
		else if (picked === "切换审查模型") await handleGuardianCommand("model", ctx, hooks);
		else if (picked === "切换思考档位") await handleGuardianCommand("thinking", ctx, hooks);
		else if (picked.startsWith("放行上限")) {
			await handleGuardianCommand(`risk ${cfg.maxAutoApproveRisk === "medium" ? "low" : "medium"}`, ctx, hooks);
		} else if (picked === "查看状态") ctx.ui.notify(formatStatusReport(engine, ctx, agentDir), "info");
		else if (picked === "查看审批记录") ctx.ui.notify(formatRecentLog(engine), "info");
		else if (picked === "重载配置") {
			hooks.reloadConfig(ctx);
			hooks.refreshStatus(ctx);
			ctx.ui.notify("已重新加载 Guardian 配置。", "info");
		}
		return;
	}

	ctx.ui.notify(
		"用法：/guardian [auto | user | toggle | model | thinking | risk | strict | status | log | check | reload]",
		"info",
	);
}

import fs from "node:fs";
import type { ExtensionCommandContext, Theme } from "@earendil-works/pi-coding-agent";
import type { AutocompleteItem, Component, TUI, TuiMouseEvent, TuiMouseEventResult } from "@earendil-works/pi-tui";
import {
	ALL_THINKING_LEVELS,
	clampIndex,
	collectModelOptions,
	decodeInputKey,
	getModelSupportedThinkingLevels,
	isKeyReleaseSeq,
	isValidThinkingLevel,
	type ModelOption,
	padToWidth,
	renderBottomPanel,
	resolveEffectiveThinkingLevel,
	THINKING_SHORT_DESC,
	truncateToWidth,
	visibleWidth,
	wrapPlainText,
} from "../shared/bottom-panel.ts";
import {
	getGlobalMemoryConfigPath,
	GLOBAL_MAX_PRESETS,
	MIN_TURNS_PRESETS,
	PROJECT_MAX_PRESETS,
	saveGlobalMemoryPatch,
} from "./config.ts";
import type { MemoryConsolidator } from "./consolidator.ts";
import {
	atomicWriteFile,
	getGlobalMemoryPath,
	getProjectMemoryPath,
	GLOBAL_TEMPLATE,
	inspectMemoryFile,
	listBackups,
	PROJECT_TEMPLATE,
	rollbackMemory,
} from "./storage.ts";
import type { BackupEntry, ConsolidationResult, MemoryScope } from "./types.ts";

export interface MemoryCommandHooks {
	consolidator: MemoryConsolidator;
	agentDir: string;
	reloadConfig: () => void;
}

const SUBCOMMANDS: ReadonlyArray<{ value: string; description: string }> = [
	{ value: "status", description: "查看记忆容量与自动整理状态" },
	{ value: "consolidate", description: "立即整理记忆（可选 global|project|both --dry-run）" },
	{ value: "auto", description: "开关后台自动提取记忆 (on|off)" },
	{ value: "compact", description: "开关达软阈值自动压缩 (on|off)" },
	{ value: "model", description: "设置自动整理模型 (provider/id | chat)" },
	{ value: "thinking", description: "设置自动整理思考档位" },
	{ value: "limits", description: "设置全局/项目硬上限字符数" },
	{ value: "rollback", description: "从备份回滚全局或项目记忆" },
	{ value: "log", description: "查看最近自动整理记录" },
	{ value: "init", description: "初始化全局/项目记忆模板" },
	{ value: "reload", description: "重新加载配置文件" },
];

export function getMemoryArgumentCompletions(argumentPrefix: string): AutocompleteItem[] | null {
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

	if (sub === "auto" || sub === "compact") {
		return (["on", "off"] as const)
			.filter((s) => s.startsWith(argPrefix))
			.map((s) => ({ value: `${sub} ${s}`, label: s }));
	}
	if (sub === "thinking" || sub === "effort" || sub === "level") {
		return ALL_THINKING_LEVELS.filter((lvl) => lvl.startsWith(argPrefix)).map((lvl) => ({
			value: `${sub} ${lvl}`,
			label: lvl,
			description: THINKING_SHORT_DESC[lvl],
		}));
	}
	if (sub === "consolidate" || sub === "sync") {
		return (["both", "project", "global", "--dry-run"] as const)
			.filter((s) => s.startsWith(argPrefix))
			.map((s) => ({ value: `${sub} ${s}`, label: s }));
	}
	if (sub === "rollback") {
		return (["project", "global"] as const)
			.filter((s) => s.startsWith(argPrefix))
			.map((s) => ({ value: `rollback ${s}`, label: s }));
	}
	return null;
}

function report(ctx: ExtensionCommandContext, message: string, level: "info" | "warning" | "error" = "info"): void {
	if (ctx.hasUI && typeof ctx.ui?.notify === "function") {
		ctx.ui.notify(message, level);
		return;
	}
	if (ctx.mode !== "rpc") {
		process.stderr.write(`${message}\n`);
	}
}

function formatPct(ratio: number): string {
	return `${Math.round(ratio * 100)}%`;
}

function formatDuration(ms: number): string {
	const safe = Math.max(0, Math.round(ms));
	if (safe < 1000) return `${safe}ms`;
	return `${(safe / 1000).toFixed(1)}s`;
}

function cyclePreset<T extends number>(presets: readonly T[], current: number, delta: 1 | -1): T {
	let idx = presets.indexOf(current as T);
	if (idx === -1) {
		idx = presets.findIndex((p) => p >= current);
		if (idx === -1) idx = presets.length - 1;
	}
	return presets[(idx + delta + presets.length) % presets.length];
}

export function formatMemoryStatusReport(
	consolidator: MemoryConsolidator,
	ctx: ExtensionCommandContext,
	agentDir: string,
): string {
	const cfg = consolidator.getConfig();
	const cwd = ctx.cwd || process.cwd();
	const gStat = inspectMemoryFile("global", getGlobalMemoryPath(agentDir), cfg.globalMaxChars, cfg.softCompactRatio);
	const pStat = inspectMemoryFile("project", getProjectMemoryPath(cwd, agentDir), cfg.projectMaxChars, cfg.softCompactRatio);
	const resolvedModel = consolidator.resolveModel(ctx);
	const effectiveThinking = resolveEffectiveThinkingLevel(resolvedModel, cfg.thinkingLevel);
	const stats = consolidator.getStats();
	const breakerMs = consolidator.breakerRemainingMs();

	const modelText =
		cfg.provider && cfg.model
			? `${cfg.provider}/${cfg.model}${resolvedModel ? "" : " (未找到，回退会话模型)"}`
			: `跟随主会话 (${resolvedModel ? `${resolvedModel.provider}/${resolvedModel.id}` : "未选定"})`;
	const thinkingText =
		effectiveThinking === cfg.thinkingLevel
			? effectiveThinking
			: `${cfg.thinkingLevel} -> ${effectiveThinking} (模型限制)`;

	const fmtFile = (label: string, s: ReturnType<typeof inspectMemoryFile>) => {
		if (!s.exists) return `  ${label}: ${s.path} (不存在 · 0/${s.maxChars} 字符)`;
		const warn = s.overLimit ? " [已超限]" : s.needsSoftCompact ? " [达整理阈值]" : "";
		return `  ${label}: ${s.chars}/${s.maxChars} 字符 (${formatPct(s.ratio)}, ${s.lines} 行)${warn}\n    ${s.path}`;
	};

	const lines = [
		"Pi Dual Memory 状态:",
		fmtFile("全局记忆", gStat),
		fmtFile("项目记忆", pStat),
		`  自动提取: ${cfg.autoExtract ? "开启" : "关闭"} · 超限压缩: ${cfg.autoCompact ? "开启" : "关闭"} · 触发轮数: 每 ${cfg.minNewUserTurns} 轮`,
		`  整理模型: ${modelText} · 思考档位: ${thinkingText}`,
		`  本会话整理: 更新=${stats.updated} 无变更=${stats.noops} 跳过=${stats.skipped} 异常=${stats.errors}`,
	];
	if (breakerMs > 0) {
		lines.push(`  熔断保护: 开启（剩余 ${Math.ceil(breakerMs / 1000)}s）`);
	}
	if (stats.lastRun) {
		lines.push(`  最近一次: [${stats.lastRun.status} · ${stats.lastRun.trigger}] ${stats.lastRun.summary}`);
	}
	lines.push(`  配置文件: ${getGlobalMemoryConfigPath(agentDir)}`);
	return lines.join("\n");
}

function formatRecentLog(consolidator: MemoryConsolidator): string {
	const recent = consolidator.getStats().recent;
	if (recent.length === 0) return "本会话暂无记忆整理记录。";
	const lines = ["最近记忆整理记录（最多 10 条）："];
	for (const entry of recent.slice(-10)) {
		const time = entry.timestamp.slice(11, 19);
		const scopeInfo =
			entry.scopes.length > 0
				? ` (${entry.scopes.map((s) => `${s.scope}:${s.beforeChars}->${s.afterChars}/${s.maxChars}`).join(", ")})`
				: "";
		lines.push(`  ${time} [${entry.status} · ${entry.trigger}]${scopeInfo} ${entry.summary}`);
	}
	return lines.join("\n");
}

export function formatConsolidationResultLine(res: ConsolidationResult): string {
	const prefix = res.dryRun ? "[预览] " : "";
	if (res.status === "updated") {
		const deltas = res.changes
			.map((c) => `${c.scope === "global" ? "全局" : "项目"} ${c.beforeChars}→${c.afterChars}/${c.maxChars}`)
			.join(" · ");
		return `${prefix}已整理记忆（${deltas}）：${res.summary}`;
	}
	if (res.status === "noop") {
		return `${prefix}记忆无需更新：${res.summary}`;
	}
	if (res.status === "skipped") {
		return `${prefix}已跳过整理：${res.summary}`;
	}
	return `${prefix}记忆整理失败：${res.summary}`;
}

type PanelView = "main" | "model" | "log" | "rollback";

interface MainRowDef {
	id:
		| "autoExtract"
		| "autoCompact"
		| "model"
		| "thinking"
		| "globalMax"
		| "projectMax"
		| "minTurns"
		| "consolidate"
		| "log"
		| "rollback"
		| "reload";
	label: string;
	value: string;
	valueColor: "success" | "muted" | "accent" | "warning" | "error";
	description: string;
}

async function openMemorySettingsPanel(
	ctx: ExtensionCommandContext,
	hooks: MemoryCommandHooks,
): Promise<void> {
	const { consolidator, agentDir } = hooks;
	const cwd = ctx.cwd || process.cwd();

	await ctx.ui.custom<void>(
		(tui: TUI, theme: Theme, _kb: unknown, done: (res: void) => void): Component => {
			let view: PanelView = "main";
			let mainIdx = 0;
			let notice: string | undefined;
			let noticeTone: "success" | "warning" | "error" | "info" = "success";
			let runningConsolidate = false;

			// Model picker subview
			let allModels: ModelOption[] = [];
			let modelSearchMode = false;
			let modelQuery = "";
			let modelIdx = 0;
			let modelScroll = 0;

			// Log subview
			let logIdx = 0;
			let logScroll = 0;
			const expandedLogs = new Set<number>();

			// Rollback subview
			let backupItems: BackupEntry[] = [];
			let backupIdx = 0;
			let backupScroll = 0;

			let rowHits: Array<{ y: number; action: () => void }> = [];

			const setFeedback = (msg: string, tone: "success" | "warning" | "error" | "info" = "success") => {
				notice = msg;
				noticeTone = tone;
			};

			const persistPatch = (
				patch: Parameters<typeof saveGlobalMemoryPatch>[0],
				feedback?: string,
			) => {
				try {
					saveGlobalMemoryPatch(patch, agentDir);
				} catch {
					// ignore persistence error
				}
				if (feedback) setFeedback(feedback, "success");
			};

			const getMainRows = (): MainRowDef[] => {
				const cfg = consolidator.getConfig();
				const stats = consolidator.getStats();
				const gStat = inspectMemoryFile("global", getGlobalMemoryPath(agentDir), cfg.globalMaxChars, cfg.softCompactRatio);
				const pStat = inspectMemoryFile("project", getProjectMemoryPath(cwd, agentDir), cfg.projectMaxChars, cfg.softCompactRatio);

				const configuredFound =
					cfg.provider && cfg.model ? ctx.modelRegistry.find(cfg.provider, cfg.model) : undefined;
				const activeModel = consolidator.resolveModel(ctx);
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

				const usageSummary = `全局 ${gStat.chars}/${gStat.maxChars} · 项目 ${pStat.chars}/${pStat.maxChars}`;
				const usageColor: MainRowDef["valueColor"] =
					gStat.overLimit || pStat.overLimit
						? "error"
						: gStat.needsSoftCompact || pStat.needsSoftCompact
							? "warning"
							: "accent";

				const logParts: string[] = [];
				if (stats.updated > 0) logParts.push(`✓${stats.updated}`);
				if (stats.noops > 0) logParts.push(`·${stats.noops}`);
				if (stats.errors > 0) logParts.push(`✗${stats.errors}`);
				const logValue = logParts.length > 0 ? `${logParts.join(" ")} ▸` : "暂无 ▸";

				const totalBackups =
					listBackups("project", cwd, agentDir).length + listBackups("global", cwd, agentDir).length;

				return [
					{
						id: "autoExtract",
						label: "自动整理提取",
						value: cfg.autoExtract ? "● 开启" : "○ 关闭",
						valueColor: cfg.autoExtract ? "success" : "muted",
						description: "会话停顿、压缩前或切换会话前自动后台提取并合并长期记忆",
					},
					{
						id: "autoCompact",
						label: "超限自动压缩",
						value: cfg.autoCompact ? "● 开启" : "○ 关闭",
						valueColor: cfg.autoCompact ? "success" : "muted",
						description: `写入达到软阈值 (${Math.round(cfg.softCompactRatio * 100)}%) 时后台自动去重精简`,
					},
					{
						id: "model",
						label: "整理模型",
						value: modelValue,
						valueColor: modelColor,
						description: "自动提取与整理使用的模型，回车进入列表切换",
					},
					{
						id: "thinking",
						label: "思考档位",
						value: thinkingValue,
						valueColor: effectiveThinking === "off" ? "muted" : "accent",
						description: THINKING_SHORT_DESC[effectiveThinking],
					},
					{
						id: "globalMax",
						label: "全局硬上限",
						value: `${cfg.globalMaxChars} 字符`,
						valueColor: gStat.overLimit ? "error" : "accent",
						description: "全局 MEMORY.md 的最大字符数与注入上限（Enter/←→ 切换档位）",
					},
					{
						id: "projectMax",
						label: "项目硬上限",
						value: `${cfg.projectMaxChars} 字符`,
						valueColor: pStat.overLimit ? "error" : "accent",
						description: "当前项目 MEMORY.md 的最大字符数与注入上限（Enter/←→ 切换档位）",
					},
					{
						id: "minTurns",
						label: "触发轮数",
						value: `每 ${cfg.minNewUserTurns} 轮`,
						valueColor: "muted",
						description: "累计新增达到该用户轮数后在会话停顿时后台触发提取",
					},
					{
						id: "consolidate",
						label: "立即整理记忆",
						value: runningConsolidate ? "整理中…" : usageSummary,
						valueColor: runningConsolidate ? "warning" : usageColor,
						description: "立即提取本会话并整理全局/项目记忆（覆盖前自动备份）",
					},
					{
						id: "log",
						label: "整理记录",
						value: logValue,
						valueColor: stats.errors > 0 ? "warning" : "muted",
						description: "查看本会话自动整理明细与前后字数变化",
					},
					{
						id: "rollback",
						label: "备份回滚",
						value: `${totalBackups} 份备份 ▸`,
						valueColor: totalBackups > 0 ? "accent" : "muted",
						description: "查看并一键恢复覆盖前自动保存的历史记忆快照",
					},
					{
						id: "reload",
						label: "重载配置",
						value: "dual-memory.json",
						valueColor: "muted",
						description: "重新加载配置文件并重置熔断状态",
					},
				];
			};

			const cycleThinking = (delta: 1 | -1) => {
				const cfg = consolidator.getConfig();
				const activeModel = consolidator.resolveModel(ctx);
				const supported = getModelSupportedThinkingLevels(activeModel);
				const current = resolveEffectiveThinkingLevel(activeModel, cfg.thinkingLevel);
				const idx = Math.max(0, supported.indexOf(current));
				const next = supported[(idx + delta + supported.length) % supported.length];
				consolidator.setConfig({ ...cfg, thinkingLevel: next });
				persistPatch({ thinkingLevel: next }, `整理思考档位已设为 ${next}`);
			};

			const triggerConsolidateNow = () => {
				if (runningConsolidate || consolidator.isRunning()) {
					setFeedback("已有整理任务正在运行中…", "warning");
					tui.requestRender();
					return;
				}
				runningConsolidate = true;
				setFeedback("正在调用整理模型提取并合并记忆…", "info");
				tui.requestRender();
				void consolidator
					.consolidate({
						mode: "extract",
						scopes: ["global", "project"],
						trigger: "manual",
						cwd,
						force: true,
						ctx,
					})
					.then((res) => {
						runningConsolidate = false;
						const line = formatConsolidationResultLine(res);
						setFeedback(
							line,
							res.status === "error" ? "error" : res.status === "updated" ? "success" : "info",
						);
						tui.requestRender();
					})
					.catch((err) => {
						runningConsolidate = false;
						setFeedback(`整理失败：${err instanceof Error ? err.message : String(err)}`, "error");
						tui.requestRender();
					});
			};

			const activateMainRow = (id: MainRowDef["id"], dir: 1 | -1 = 1) => {
				const cfg = consolidator.getConfig();
				notice = undefined;

				if (id === "autoExtract") {
					const next = !cfg.autoExtract;
					consolidator.setConfig({ ...cfg, autoExtract: next });
					persistPatch({ autoExtract: next }, next ? "已开启自动整理提取" : "已关闭自动整理提取");
				} else if (id === "autoCompact") {
					const next = !cfg.autoCompact;
					consolidator.setConfig({ ...cfg, autoCompact: next });
					persistPatch({ autoCompact: next }, next ? "已开启超限自动压缩" : "已关闭超限自动压缩");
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
				} else if (id === "globalMax") {
					const next = cyclePreset(GLOBAL_MAX_PRESETS, cfg.globalMaxChars, dir);
					consolidator.setConfig({ ...cfg, globalMaxChars: next });
					persistPatch({ globalMaxChars: next }, `全局硬上限已设为 ${next} 字符`);
				} else if (id === "projectMax") {
					const next = cyclePreset(PROJECT_MAX_PRESETS, cfg.projectMaxChars, dir);
					consolidator.setConfig({ ...cfg, projectMaxChars: next });
					persistPatch({ projectMaxChars: next }, `项目硬上限已设为 ${next} 字符`);
				} else if (id === "minTurns") {
					const next = cyclePreset(MIN_TURNS_PRESETS, cfg.minNewUserTurns, dir);
					consolidator.setConfig({ ...cfg, minNewUserTurns: next });
					persistPatch({ minNewUserTurns: next }, `触发轮数已设为每 ${next} 轮`);
				} else if (id === "consolidate") {
					triggerConsolidateNow();
					return;
				} else if (id === "log") {
					logIdx = 0;
					logScroll = 0;
					expandedLogs.clear();
					view = "log";
				} else if (id === "rollback") {
					backupItems = [
						...listBackups("project", cwd, agentDir),
						...listBackups("global", cwd, agentDir),
					].sort((a, b) => b.mtimeMs - a.mtimeMs);
					backupIdx = 0;
					backupScroll = 0;
					view = "rollback";
				} else if (id === "reload") {
					hooks.reloadConfig();
					consolidator.resetCircuitBreaker();
					setFeedback("已重新加载 dual-memory.json 配置", "success");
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
				const cfg = consolidator.getConfig();
				if (option.spec === "chat") {
					consolidator.setConfig({ ...cfg, provider: undefined, model: undefined });
					persistPatch({ provider: undefined, model: undefined }, "整理模型已设为跟随主会话");
				} else {
					const slash = option.spec.indexOf("/");
					const provider = option.spec.slice(0, slash);
					const model = option.spec.slice(slash + 1);
					consolidator.setConfig({ ...cfg, provider, model });
					persistPatch({ provider, model }, `整理模型已设为 ${option.spec}`);
				}
				view = "main";
				tui.requestRender();
			};

			const applyRollback = (entry: BackupEntry) => {
				const cfg = consolidator.getConfig();
				const res = rollbackMemory({
					scope: entry.scope,
					cwd,
					backupPath: entry.path,
					maxBackups: cfg.maxBackups,
					agentDir,
				});
				if (res.ok) {
					setFeedback(
						`已恢复${entry.scope === "global" ? "全局" : "项目"}记忆 (${res.chars} 字符 · ${res.restoredFrom})`,
						"success",
					);
				} else {
					setFeedback(res.message, "error");
				}
				view = "main";
				tui.requestRender();
			};

			const renderPanel = (
				width: number,
				title: string,
				titleBadge: string,
				bodyRows: Array<{ line: string; onClick?: () => void }>,
				footerLine: string,
			): string[] => {
				const rendered = renderBottomPanel(width, theme, title, titleBadge, bodyRows, footerLine);
				rowHits = rendered.hits;
				return rendered.lines;
			};

			const renderMainView = (width: number): string[] => {
				const cfg = consolidator.getConfig();
				const breakerMs = consolidator.breakerRemainingMs();
				const rows = getMainRows();
				mainIdx = clampIndex(mainIdx, 0, rows.length - 1);

				const safeW = Math.max(16, width);
				const badgeText =
					breakerMs > 0
						? theme.fg("error", `[熔断 ${Math.ceil(breakerMs / 1000)}s]`)
						: runningConsolidate
							? theme.fg("warning", "[整理中]")
							: cfg.autoExtract
								? theme.fg("success", "[AUTO]")
								: theme.fg("muted", "[MANUAL]");

				const body: Array<{ line: string; onClick?: () => void }> = [];
				const labelCol = 15;

				rows.forEach((row, idx) => {
					const selected = idx === mainIdx;
					const cursor = selected ? theme.fg("accent", "❯") : " ";
					const labelText = selected
						? theme.bold(theme.fg("text", padToWidth(row.label, labelCol)))
						: theme.fg("muted", padToWidth(row.label, labelCol));
					const valBudget = Math.max(8, safeW - labelCol - 6);
					const valClipped = truncateToWidth(row.value, valBudget, "…");
					const valText = selected
						? theme.bold(theme.fg(row.valueColor, valClipped))
						: theme.fg(row.valueColor, valClipped);
					body.push({
						line: `  ${cursor} ${labelText} ${valText}`,
						onClick: () => {
							mainIdx = idx;
							activateMainRow(row.id, 1);
						},
					});
				});

				const selectedRow = rows[mainIdx];
				body.push({ line: "" });
				const descText = notice
					? theme.fg(
							noticeTone === "error" ? "error" : noticeTone === "warning" ? "warning" : noticeTone === "info" ? "accent" : "success",
							noticeTone === "error" ? `✗ ${notice}` : noticeTone === "info" ? `… ${notice}` : `✓ ${notice}`,
						)
					: theme.fg("dim", selectedRow.description);
				body.push({ line: `  ${truncateToWidth(descText, Math.max(8, safeW - 4), "…")}` });

				const footer = theme.fg("dim", "↑↓/jk 移动 · Enter/←→ 切换 · Esc/q 关闭");
				return renderPanel(width, "Pi Dual Memory", badgeText, body, footer);
			};

			const renderModelView = (width: number): string[] => {
				const cfg = consolidator.getConfig();
				const curSpec = cfg.provider && cfg.model ? `${cfg.provider}/${cfg.model}` : "chat";
				const filtered = getFilteredModels();
				modelIdx = clampIndex(modelIdx, 0, Math.max(0, filtered.length - 1));

				const safeW = Math.max(16, width);
				const maxRows = Math.max(6, Math.min(10, (tui.terminal.rows || 24) - 10));

				if (modelIdx < modelScroll) modelScroll = modelIdx;
				if (modelIdx >= modelScroll + maxRows) modelScroll = modelIdx - maxRows + 1;
				modelScroll = clampIndex(modelScroll, 0, Math.max(0, filtered.length - maxRows));

				const body: Array<{ line: string; onClick?: () => void }> = [];
				const promptPrefix = modelSearchMode ? theme.fg("accent", "/") : theme.fg("dim", "/");
				const queryDisplay = modelQuery
					? theme.fg("text", modelQuery) + (modelSearchMode ? theme.fg("accent", "▏") : "")
					: theme.fg("dim", modelSearchMode ? "输入筛选模型…▏" : "按 / 搜索模型");
				body.push({ line: `  ${promptPrefix} ${queryDisplay}` });
				body.push({ line: "" });

				if (filtered.length === 0) {
					body.push({ line: theme.fg("dim", "  无匹配模型") });
				} else {
					const visible = filtered.slice(modelScroll, modelScroll + maxRows);
					const listWidth = Math.min(safeW, 92);
					visible.forEach((opt, offset) => {
						const absIdx = modelScroll + offset;
						const selected = absIdx === modelIdx;
						const isCurrent = opt.spec === curSpec;
						const cursor = selected ? theme.fg("accent", "❯") : isCurrent ? theme.fg("success", "●") : " ";
						const hintClipped = truncateToWidth(opt.hint, 26, "…");
						const hintW = visibleWidth(hintClipped);
						const labelBudget = Math.max(10, listWidth - hintW - 8);
						const labelClipped = truncateToWidth(opt.label, labelBudget, "…");
						const labelStyled = selected
							? theme.bold(theme.fg("text", labelClipped))
							: isCurrent
								? theme.fg("success", labelClipped)
								: theme.fg("text", labelClipped);
						const gap = Math.max(2, listWidth - 6 - visibleWidth(labelClipped) - hintW);
						const hintStyled = opt.isScoped
							? theme.fg("accent", hintClipped)
							: theme.fg("dim", hintClipped);
						body.push({
							line: `  ${cursor} ${labelStyled}${" ".repeat(gap)}${hintStyled}`,
							onClick: () => {
								modelIdx = absIdx;
								applySelectedModel(opt);
							},
						});
					});
					if (filtered.length > maxRows) {
						body.push({ line: theme.fg("dim", `  (${modelIdx + 1}/${filtered.length})`) });
					}
				}

				const countBadge = theme.fg("dim", `[${filtered.length}]`);
				const footer = modelSearchMode
					? theme.fg("dim", "输入筛选 · ↑↓/Ctrl+J/K 移动 · Enter 确认 · Esc 退出搜索")
					: theme.fg("dim", "↑↓/jk 移动 · / 搜索 · Enter 选择 · Esc/h 返回");
				return renderPanel(width, "选择记忆整理模型", countBadge, body, footer);
			};

			const renderLogView = (width: number): string[] => {
				const entries = [...consolidator.getStats().recent].reverse();
				logIdx = clampIndex(logIdx, 0, Math.max(0, entries.length - 1));

				const safeW = Math.max(16, width);
				const maxLines = Math.max(6, Math.min(12, (tui.terminal.rows || 24) - 9));

				const renderedRows: Array<{ entryIdx: number; line: string; onClick?: () => void }> = [];
				if (entries.length === 0) {
					renderedRows.push({ entryIdx: 0, line: theme.fg("dim", "  本会话暂无记忆整理记录") });
				} else {
					entries.forEach((entry, idx) => {
						const selected = idx === logIdx;
						const expanded = expandedLogs.has(idx);
						const cursor = selected ? theme.fg("accent", "❯") : " ";
						const chev = theme.fg("dim", expanded ? "▾" : "▸");
						const icon =
							entry.status === "error"
								? theme.fg("error", "✗")
								: entry.status === "updated"
									? theme.fg("success", "✓")
									: theme.fg("dim", "·");
						const time = theme.fg("dim", entry.timestamp.slice(11, 19));
						const prefix = `  ${cursor}${chev} ${icon} ${time} [${entry.trigger}] `;
						const summaryBudget = Math.max(8, safeW - visibleWidth(prefix) - 2);
						const summaryText = truncateToWidth(entry.summary, summaryBudget, "…");
						const toggleEntry = () => {
							logIdx = idx;
							if (expandedLogs.has(idx)) expandedLogs.delete(idx);
							else expandedLogs.add(idx);
							tui.requestRender();
						};
						renderedRows.push({
							entryIdx: idx,
							line: `${prefix}${selected ? theme.bold(theme.fg("text", summaryText)) : theme.fg("text", summaryText)}`,
							onClick: toggleEntry,
						});

						if (expanded) {
							const modelBit = entry.modelId
								? `${entry.modelId}${entry.thinkingLevel ? ` (${entry.thinkingLevel})` : ""}`
								: "n/a";
							const metaLine = `${entry.status} · ${entry.mode} · ${modelBit} · ${formatDuration(entry.durationMs)}`;
							for (const l of wrapPlainText(metaLine, Math.max(10, safeW - 10))) {
								renderedRows.push({
									entryIdx: idx,
									line: `${theme.fg("dim", "      │ ")}${theme.fg("dim", l)}`,
									onClick: toggleEntry,
								});
							}
							for (const sc of entry.scopes) {
								const label = sc.scope === "global" ? "全局" : "项目";
								const statusBit = sc.applied
									? `${sc.beforeChars}→${sc.afterChars}/${sc.maxChars} 字符`
									: `未写入 (${sc.rejectedReason ?? "dry-run"})`;
								for (const l of wrapPlainText(`${label}: ${statusBit}`, Math.max(10, safeW - 10))) {
									renderedRows.push({
										entryIdx: idx,
										line: `${theme.fg("dim", "      │ ")}${theme.fg(sc.applied ? "success" : "warning", l)}`,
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
				return renderPanel(width, "记忆整理记录", badge, visible, footer);
			};

			const renderRollbackView = (width: number): string[] => {
				backupIdx = clampIndex(backupIdx, 0, Math.max(0, backupItems.length - 1));
				const safeW = Math.max(16, width);
				const maxRows = Math.max(6, Math.min(10, (tui.terminal.rows || 24) - 10));

				if (backupIdx < backupScroll) backupScroll = backupIdx;
				if (backupIdx >= backupScroll + maxRows) backupScroll = backupIdx - maxRows + 1;
				backupScroll = clampIndex(backupScroll, 0, Math.max(0, backupItems.length - maxRows));

				const body: Array<{ line: string; onClick?: () => void }> = [];
				if (backupItems.length === 0) {
					body.push({ line: theme.fg("dim", "  暂无可回滚的历史备份") });
				} else {
					const visible = backupItems.slice(backupScroll, backupScroll + maxRows);
					visible.forEach((item, offset) => {
						const absIdx = backupScroll + offset;
						const selected = absIdx === backupIdx;
						const cursor = selected ? theme.fg("accent", "❯") : " ";
						const scopeTag =
							item.scope === "global" ? theme.fg("accent", "[全局]") : theme.fg("success", "[项目]");
						const meta = `${item.timestamp} · ${item.chars} 字符 · ${item.reason}`;
						const text = selected ? theme.bold(theme.fg("text", meta)) : theme.fg("text", meta);
						body.push({
							line: truncateToWidth(`  ${cursor} ${scopeTag} ${text}`, safeW, "…"),
							onClick: () => {
								backupIdx = absIdx;
								applyRollback(item);
							},
						});
					});
				}

				const badge = theme.fg("dim", `[${backupItems.length}]`);
				const footer = theme.fg("dim", "↑↓/jk 移动 · Enter 恢复所选备份（恢复前会备份当前版本） · Esc/h 返回");
				return renderPanel(width, "记忆备份回滚", badge, body, footer);
			};

			return {
				render(width: number): string[] {
					if (view === "model") return renderModelView(width);
					if (view === "log") return renderLogView(width);
					if (view === "rollback") return renderRollbackView(width);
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
							if (
								id === "autoExtract" ||
								id === "autoCompact" ||
								id === "thinking" ||
								id === "globalMax" ||
								id === "projectMax" ||
								id === "minTurns"
							) {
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
						if (key.kind === "enter" || key.kind === "right" || (key.kind === "char" && key.char === "l")) {
							const opt = filtered[modelIdx];
							if (opt) applySelectedModel(opt);
							return;
						}
						return;
					}

					if (view === "log") {
						const count = consolidator.getStats().recent.length;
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
						return;
					}

					if (view === "rollback") {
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
							if (backupItems.length > 0) backupIdx = (backupIdx - 1 + backupItems.length) % backupItems.length;
							tui.requestRender();
							return;
						}
						if (key.kind === "down" || (key.kind === "char" && key.char === "j") || key.kind === "ctrl+j") {
							if (backupItems.length > 0) backupIdx = (backupIdx + 1) % backupItems.length;
							tui.requestRender();
							return;
						}
						if (key.kind === "enter" || key.kind === "right" || (key.kind === "char" && key.char === "l")) {
							const item = backupItems[backupIdx];
							if (item) applyRollback(item);
						}
					}
				},
			};
		},
	);
}

export async function handleMemoryCommand(
	args: string,
	ctx: ExtensionCommandContext,
	hooks: MemoryCommandHooks,
): Promise<void> {
	const raw = (args ?? "").trim();
	const tokens = raw.split(/\s+/).filter(Boolean);
	const sub = (tokens[0] ?? "").toLowerCase();
	const rest = tokens.slice(1);
	const tail = rest.join(" ").trim();
	const { consolidator, agentDir } = hooks;
	const cwd = ctx.cwd || process.cwd();

	if (!sub || sub === "settings" || sub === "ui") {
		if (ctx.mode === "tui" && ctx.hasUI && typeof ctx.ui?.custom === "function") {
			await openMemorySettingsPanel(ctx, hooks);
			return;
		}
		report(ctx, formatMemoryStatusReport(consolidator, ctx, agentDir));
		return;
	}

	if (sub === "status") {
		report(ctx, formatMemoryStatusReport(consolidator, ctx, agentDir));
		return;
	}

	if (sub === "init") {
		const globalPath = getGlobalMemoryPath(agentDir);
		const projectPath = getProjectMemoryPath(cwd, agentDir);
		const created: string[] = [];
		if (!fs.existsSync(globalPath)) {
			atomicWriteFile(globalPath, GLOBAL_TEMPLATE);
			created.push(globalPath);
		}
		if (!fs.existsSync(projectPath)) {
			atomicWriteFile(projectPath, PROJECT_TEMPLATE);
			created.push(projectPath);
		}
		report(
			ctx,
			created.length > 0 ? `已初始化记忆文件：\n${created.join("\n")}` : "全局与项目记忆文件均已存在，无需初始化。",
		);
		return;
	}

	if (sub === "auto") {
		const cfg = consolidator.getConfig();
		const val = tail.toLowerCase();
		const next = val === "on" || val === "true" ? true : val === "off" || val === "false" ? false : !cfg.autoExtract;
		consolidator.setConfig({ ...cfg, autoExtract: next });
		try {
			saveGlobalMemoryPatch({ autoExtract: next }, agentDir);
		} catch {
			// ignore
		}
		report(ctx, `自动整理提取：${next ? "已开启" : "已关闭"}`);
		return;
	}

	if (sub === "compact") {
		const cfg = consolidator.getConfig();
		const val = tail.toLowerCase();
		const next = val === "on" || val === "true" ? true : val === "off" || val === "false" ? false : !cfg.autoCompact;
		consolidator.setConfig({ ...cfg, autoCompact: next });
		try {
			saveGlobalMemoryPatch({ autoCompact: next }, agentDir);
		} catch {
			// ignore
		}
		report(ctx, `超限自动压缩：${next ? "已开启" : "已关闭"}`);
		return;
	}

	if (sub === "model") {
		let spec = tail;
		if (!spec && ctx.hasUI && typeof ctx.ui?.select === "function") {
			const options = collectModelOptions(ctx);
			const picked = await ctx.ui.select(
				"选择记忆整理模型",
				options.map((o) => `${o.spec === "chat" ? "chat" : o.spec} — ${o.hint}`),
			);
			if (!picked) return;
			spec = picked.split(/\s+—\s+/)[0]?.trim() ?? "";
		}
		if (!spec) {
			report(ctx, "用法：/memory model <provider/modelId | chat>", "warning");
			return;
		}
		const cfg = consolidator.getConfig();
		if (spec === "chat" || spec === "session" || spec === "default") {
			consolidator.setConfig({ ...cfg, provider: undefined, model: undefined });
			try {
				saveGlobalMemoryPatch({ provider: undefined, model: undefined }, agentDir);
			} catch {
				// ignore
			}
			report(ctx, "记忆整理模型已设为跟随主会话。");
			return;
		}
		const slash = spec.indexOf("/");
		if (slash <= 0 || slash === spec.length - 1) {
			report(ctx, "模型格式应为 provider/modelId（或 chat）。", "error");
			return;
		}
		const provider = spec.slice(0, slash).trim();
		const model = spec.slice(slash + 1).trim();
		const found = ctx.modelRegistry.find(provider, model);
		if (!found) {
			report(ctx, `未在模型注册表中找到 ${provider}/${model}，未修改配置。`, "error");
			return;
		}
		consolidator.setConfig({ ...cfg, provider, model });
		try {
			saveGlobalMemoryPatch({ provider, model }, agentDir);
		} catch {
			// ignore
		}
		report(ctx, `记忆整理模型已切换为 ${provider}/${model}`);
		return;
	}

	if (sub === "thinking" || sub === "effort" || sub === "level") {
		const cfg = consolidator.getConfig();
		const model = consolidator.resolveModel(ctx);
		const supported = getModelSupportedThinkingLevels(model);
		let level = tail.toLowerCase();
		if (!level && ctx.hasUI && typeof ctx.ui?.select === "function") {
			const picked = await ctx.ui.select(
				"选择记忆整理思考档位",
				supported.map((lvl) => `${lvl} — ${THINKING_SHORT_DESC[lvl]}`),
			);
			if (!picked) return;
			level = picked.split(/\s+/)[0] ?? "";
		}
		if (!level || !isValidThinkingLevel(level)) {
			report(ctx, `用法：/memory thinking <${supported.join("|")}>`, "warning");
			return;
		}
		const effective = resolveEffectiveThinkingLevel(model, level);
		consolidator.setConfig({ ...cfg, thinkingLevel: level });
		try {
			saveGlobalMemoryPatch({ thinkingLevel: level }, agentDir);
		} catch {
			// ignore
		}
		const clampNote = effective !== level ? `（当前模型实际使用 ${effective}）` : "";
		report(ctx, `记忆整理思考档位已设为 ${level}${clampNote}`);
		return;
	}

	if (sub === "limits") {
		const gVal = Number(rest[0]);
		const pVal = Number(rest[1] ?? rest[0]);
		if (
			!Number.isFinite(gVal) ||
			!Number.isFinite(pVal) ||
			gVal < 500 ||
			gVal > 20_000 ||
			pVal < 500 ||
			pVal > 20_000
		) {
			report(ctx, "用法：/memory limits <globalMaxChars> <projectMaxChars>（范围 500~20000）", "warning");
			return;
		}
		const cfg = consolidator.getConfig();
		const globalMaxChars = Math.floor(gVal);
		const projectMaxChars = Math.floor(pVal);
		consolidator.setConfig({ ...cfg, globalMaxChars, projectMaxChars });
		try {
			saveGlobalMemoryPatch({ globalMaxChars, projectMaxChars }, agentDir);
		} catch {
			// ignore
		}
		report(ctx, `记忆硬上限已设为：全局 ${globalMaxChars} 字符 · 项目 ${projectMaxChars} 字符`);
		return;
	}

	if (sub === "consolidate" || sub === "sync") {
		const dryRun = rest.some((t) => t === "--dry-run" || t === "-n");
		const scopeArg = rest.find((t) => t === "global" || t === "project" || t === "both") ?? "both";
		const scopes: MemoryScope[] =
			scopeArg === "global" ? ["global"] : scopeArg === "project" ? ["project"] : ["global", "project"];
		const res = await consolidator.consolidate({
			mode: "extract",
			scopes,
			trigger: "manual",
			cwd,
			dryRun,
			force: true,
			ctx,
		});
		const lines = [formatConsolidationResultLine(res)];
		if (dryRun && res.changes.length > 0) {
			for (const ch of res.changes) {
				if (ch.proposedContent) {
					lines.push(`\n--- [${ch.scope}] 预览 (${ch.beforeChars}→${ch.afterChars}/${ch.maxChars}) ---`);
					lines.push(ch.proposedContent.slice(0, 1200));
				}
			}
		}
		report(ctx, lines.join("\n"), res.status === "error" ? "error" : "info");
		return;
	}

	if (sub === "rollback") {
		const scope: MemoryScope = rest[0] === "global" ? "global" : "project";
		const backupArg = rest[1];
		const res = rollbackMemory({
			scope,
			cwd,
			backupPath: backupArg,
			maxBackups: consolidator.getConfig().maxBackups,
			agentDir,
		});
		if (res.ok) {
			report(ctx, `已回滚 ${scope} 记忆至 ${res.restoredFrom}（${res.chars} 字符）。`);
		} else {
			report(ctx, res.message, "warning");
		}
		return;
	}

	if (sub === "log") {
		report(ctx, formatRecentLog(consolidator));
		return;
	}

	if (sub === "reload") {
		hooks.reloadConfig();
		consolidator.resetCircuitBreaker();
		report(ctx, "已重新加载 dual-memory.json 配置。");
		return;
	}

	report(
		ctx,
		"用法：/memory [status | init | consolidate [global|project|both] [--dry-run] | auto <on|off> | compact <on|off> | model | thinking | limits | rollback [global|project] | log | reload]",
		"warning",
	);
}

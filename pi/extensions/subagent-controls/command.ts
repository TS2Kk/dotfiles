import type { ExtensionCommandContext, Theme } from "@earendil-works/pi-coding-agent";
import type {
	AutocompleteItem,
	Component,
	TUI,
	TuiMouseEvent,
	TuiMouseEventResult,
} from "@earendil-works/pi-tui";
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
	type PanelThinkingLevel,
	renderBottomPanel,
	resolveEffectiveThinkingLevel,
	THINKING_SHORT_DESC,
	truncateToWidth,
	visibleWidth,
	wrapPlainText,
} from "../shared/bottom-panel.ts";
import {
	CONSUMED_RETENTION_PRESETS,
	DAY_COST_PRESETS,
	DEFAULT_MAX_TURNS_PRESETS,
	getGlobalAgentsDir,
	getGlobalControlsConfigPath,
	getGlobalSubagentsSettingsPath,
	getGlobalWorktreesConfigPath,
	isValidAgentName,
	listAgentProfiles,
	loadSubagentRuntimeSettings,
	MAX_CONCURRENT_PRESETS,
	MAX_TURNS_PRESETS,
	saveControlsConfigPatch,
	saveSubagentRuntimePatch,
	setAgentWorktreeEnabled,
	TURN_COST_PRESETS,
	UNCONSUMED_RETENTION_PRESETS,
	updateGlobalAgentFrontmatter,
	WRAP_UP_TURNS_PRESETS,
} from "./config.ts";
import {
	formatDuration,
	formatTurnBudget,
	getSubagentsService,
	type SubagentPreviewController,
} from "./preview.ts";
import type {
	AgentProfile,
	CostGuardSnapshot,
	LiveSubagentSnapshot,
	SubagentControlsConfig,
	SubagentPreviewStyle,
} from "./types.ts";

export interface SubagentCommandHooks {
	agentDir: string;
	preview: SubagentPreviewController;
	getControlsConfig: () => SubagentControlsConfig;
	setControlsConfig: (next: SubagentControlsConfig) => void;
	reloadControlsConfig: () => void;
	getCostSnapshot: () => CostGuardSnapshot;
}

const SUBCOMMANDS: ReadonlyArray<{ value: string; description: string }> = [
	{ value: "status", description: "查看全部子代理角色、运行状态与配置" },
	{ value: "model", description: "切换子代理模型 (model [agent] [provider/id|chat])" },
	{ value: "thinking", description: "设置子代理思考档位 (thinking <agent> <level|inherit>)" },
	{ value: "worktree", description: "开关子代理 Git Worktree 隔离 (worktree <agent> [on|off])" },
	{ value: "preview", description: "设置派发实时预览 (timeline|minimal|off|dock-on|dock-off)" },
	{ value: "runs", description: "查看运行中与最近子代理任务" },
	{ value: "abort", description: "中止运行中或排队中的子代理 (abort <id|all>)" },
	{ value: "runtime", description: "调整并发、默认轮数、ESC 中断与费用提醒" },
	{ value: "reload", description: "重新加载本地配置" },
];

export function getSubagentArgumentCompletions(
	argumentPrefix: string,
	agentDir?: string,
): AutocompleteItem[] | null {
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
	const secondPrefix = (parts.length === 1 || (parts.length === 2 && !argumentPrefix.endsWith(" "))
		? (argumentPrefix.endsWith(" ") ? "" : (parts[1] ?? ""))
		: ""
	).toLowerCase();

	if (sub === "preview") {
		return (["timeline", "minimal", "on", "off", "dock-on", "dock-off"] as const)
			.filter((opt) => opt.startsWith(secondPrefix))
			.map((opt) => ({ value: `preview ${opt}`, label: opt }));
	}

	if (sub === "model" || sub === "thinking" || sub === "worktree") {
		if (parts.length <= 2 && !(parts.length === 2 && argumentPrefix.endsWith(" "))) {
			const profiles = listAgentProfiles(agentDir);
			return profiles
				.filter((p) => p.name.toLowerCase().startsWith(secondPrefix))
				.map((p) => ({
					value: `${sub} ${p.name}`,
					label: p.name,
					description: p.model ? `${p.model}${p.thinking ? ` · ${p.thinking}` : ""}` : "跟随主会话",
				}));
		}
		const agentName = parts[1] ?? "";
		const thirdPrefix = (argumentPrefix.endsWith(" ") ? "" : (parts[2] ?? "")).toLowerCase();
		if (sub === "thinking") {
			return (["inherit", ...ALL_THINKING_LEVELS] as const)
				.filter((lvl) => lvl.startsWith(thirdPrefix))
				.map((lvl) => ({
					value: `thinking ${agentName} ${lvl}`,
					label: lvl,
					description: lvl === "inherit" ? "跟随主会话思考档位" : THINKING_SHORT_DESC[lvl],
				}));
		}
		if (sub === "worktree") {
			return (["on", "off"] as const)
				.filter((v) => v.startsWith(thirdPrefix))
				.map((v) => ({ value: `worktree ${agentName} ${v}`, label: v }));
		}
	}

	return null;
}

export function getSubagentModelArgumentCompletions(
	argumentPrefix: string,
	agentDir?: string,
): AutocompleteItem[] | null {
	const trimmedStart = argumentPrefix.trimStart();
	const parts = trimmedStart.split(/\s+/);
	if (parts.length <= 1 && !argumentPrefix.endsWith(" ")) {
		const prefix = (parts[0] ?? "").toLowerCase();
		return listAgentProfiles(agentDir)
			.filter((p) => p.name.toLowerCase().startsWith(prefix))
			.map((p) => ({
				value: p.name,
				label: p.name,
				description: p.model ?? "跟随主会话",
			}));
	}
	return null;
}

function report(
	ctx: ExtensionCommandContext,
	message: string,
	level: "info" | "warning" | "error" = "info",
): void {
	if (ctx.hasUI && typeof ctx.ui?.notify === "function") {
		ctx.ui.notify(message, level);
		return;
	}
	if (ctx.mode !== "rpc") {
		process.stderr.write(`${message}\n`);
	}
}

function cycleList<T>(list: readonly T[], current: T, delta: 1 | -1): T {
	let idx = list.indexOf(current);
	if (idx === -1) idx = 0;
	return list[(idx + delta + list.length) % list.length];
}

function cycleNumberPreset(presets: readonly number[], current: number, delta: 1 | -1): number {
	let idx = presets.indexOf(current);
	if (idx === -1) {
		idx = presets.findIndex((p) => p >= current);
		if (idx === -1) idx = presets.length - 1;
	}
	return presets[(idx + delta + presets.length) % presets.length];
}

function resolveModelObject(
	ctx: Pick<ExtensionCommandContext, "model" | "modelRegistry">,
	spec: string | undefined,
) {
	if (!spec) return ctx.model;
	const slash = spec.indexOf("/");
	if (slash <= 0 || slash === spec.length - 1) return undefined;
	return ctx.modelRegistry.find(spec.slice(0, slash), spec.slice(slash + 1));
}

function formatPreviewModeLabel(cfg: SubagentControlsConfig): string {
	if (!cfg.livePreview) return "○ 关闭";
	const style = cfg.previewStyle === "timeline" ? "详细时间线" : "极简两行";
	return cfg.dockBar ? `● ${style} + 上方单行栏` : `● ${style}`;
}

function formatAgentModelShort(
	profile: AgentProfile,
	ctx: Pick<ExtensionCommandContext, "model" | "modelRegistry">,
): { text: string; color: "accent" | "muted" | "warning" } {
	if (!profile.model) {
		const fallback = ctx.model ? `跟随会话 (${ctx.model.id})` : "跟随会话";
		return { text: fallback, color: "muted" };
	}
	const found = resolveModelObject(ctx, profile.model);
	if (!found) {
		return { text: `${profile.model} (回退)`, color: "warning" };
	}
	return { text: profile.model, color: "accent" };
}

function formatAgentSummaryRow(profile: AgentProfile): { value: string; color: "accent" | "muted" } {
	if (!profile.enabled) {
		return { value: "○ 已禁用 ▸", color: "muted" };
	}
	const parts: string[] = [];
	if (profile.maxTurns !== undefined) {
		parts.push(profile.maxTurns === 0 ? "不限轮" : `${profile.maxTurns}轮`);
	}
	if (profile.runInBackground === true) parts.push("后台");
	if (profile.worktree) parts.push("wt");
	if (profile.hasProjectOverride) parts.push("项目覆盖");
	return {
		value: `${parts.join(" · ") || "运行设置"} ▸`,
		color: "accent",
	};
}

export function formatSubagentStatusReport(
	ctx: ExtensionCommandContext,
	hooks: SubagentCommandHooks,
): string {
	const cwd = ctx.cwd || process.cwd();
	const profiles = listAgentProfiles(hooks.agentDir, cwd);
	const { settings: rt } = loadSubagentRuntimeSettings(hooks.agentDir, cwd);
	const cfg = hooks.getControlsConfig();
	const cost = hooks.getCostSnapshot();
	const snapshots = hooks.preview.listSnapshots();
	const activeCount = snapshots.filter((s) => s.status === "running" || s.status === "queued").length;

	const lines: string[] = [
		"Subagent Controls 状态:",
		`  预测模型 ${cfg.predictionModel ?? "跟随主会话"}`,
		`  对话预测 ${cfg.predictNext ? "开启" : "关闭"} · 派发预览: ${cfg.livePreview ? `开启 (${cfg.previewStyle})` : "关闭"} · 活跃任务: ${activeCount} / 总记录 ${snapshots.length}`,
		`  运行策略: 并发=${rt.maxConcurrent} · 默认轮数=${rt.defaultMaxTurns === 0 ? "不限" : rt.defaultMaxTurns} · 收尾提醒=${rt.wrapUpTurns} · ESC中断=${rt.abortAllOnInterrupt ? "开" : "关"} · 中途汇报=${rt.midRunUpdates ? "开" : "关"}`,
		`  费用提醒: ${cost.enabled ? `开启 (单轮 $${cost.warnTurnUsd.toFixed(2)} / 单日 $${cost.warnDayUsd.toFixed(2)})` : "关闭"} · 本轮 $${cost.turnUsd.toFixed(2)} / 今日 $${cost.dayUsd.toFixed(2)}`,
		"  角色配置:",
	];

	for (const p of profiles) {
		const modelText = p.model
			? `${p.model}${resolveModelObject(ctx, p.model) ? "" : " (未注册，将回退)"}`
			: `跟随主会话 (${ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : "未选定"})`;
		const flags = [
			p.source === "project" ? "项目覆盖" : p.source === "builtin" ? "内置" : "全局",
			p.thinking ? `think:${p.thinking}` : "think:inherit",
			p.maxTurns !== undefined ? (p.maxTurns === 0 ? "turns:不限" : `turns:${p.maxTurns}`) : "",
			p.runInBackground === true ? "bg" : p.runInBackground === false ? "fg" : "",
			p.worktree ? "worktree" : "",
			!p.enabled ? "disabled" : "",
		].filter(Boolean);
		lines.push(`    - ${p.name}: ${modelText} [${flags.join(", ")}]`);
	}

	lines.push(`  角色目录: ${getGlobalAgentsDir(hooks.agentDir)}`);
	lines.push(`  运行策略: ${getGlobalSubagentsSettingsPath(hooks.agentDir)}`);
	lines.push(`  Worktree: ${getGlobalWorktreesConfigPath(hooks.agentDir)}`);
	lines.push(`  控制配置: ${getGlobalControlsConfigPath(hooks.agentDir)}`);
	return lines.join("\n");
}

function formatRunsText(snapshots: readonly LiveSubagentSnapshot[]): string {
	if (snapshots.length === 0) return "本会话暂无子代理运行记录。";
	const lines = ["本会话子代理运行记录："];
	for (const item of snapshots.slice(0, 15)) {
		const dur = formatDuration((item.completedAt ?? Date.now()) - item.startedAt);
		const mode = item.isBackground ? "BG" : "FG";
		const budget = formatTurnBudget(item.turnBudget);
		const meta = [mode, item.status, item.modelName, budget, item.toolUses > 0 ? `${item.toolUses} tools` : "", dur]
			.filter(Boolean)
			.join(" · ");
		const idTag = item.id ? `[${item.id.slice(0, 8)}] ` : "";
		lines.push(`  ${idTag}${item.displayName} (${meta}) — ${item.description || "(无描述)"}`);
	}
	return lines.join("\n");
}

type PanelView = "models" | "main" | "agent" | "model" | "runtime" | "runs";

interface MainRowDef {
	kind: "agent" | "action";
	id: string;
	agentName?: string;
	label: string;
	value: string;
	valueColor: "success" | "muted" | "accent" | "warning" | "error";
	description: string;
}

interface AgentFieldRowDef {
	id: "maxTurns" | "runInBackground" | "inheritContext" | "worktree" | "enabled";
	label: string;
	value: string;
	valueColor: "success" | "muted" | "accent" | "warning" | "error";
	description: string;
}

interface RuntimeRowDef {
	id:
		| "dockBar"
		| "maxConcurrent"
		| "defaultMaxTurns"
		| "wrapUpTurns"
		| "abortAllOnInterrupt"
		| "midRunUpdates"
		| "consumedRetention"
		| "unconsumedRetention"
		| "costGuardEnabled"
		| "costWarnTurn"
		| "costWarnDay"
		| "reload";
	label: string;
	value: string;
	valueColor: "success" | "muted" | "accent" | "warning";
	description: string;
}

export interface OpenPanelOptions {
	initialView?: PanelView;
	initialAgentName?: string;
}

export async function openSubagentSettingsPanel(
	ctx: ExtensionCommandContext,
	hooks: SubagentCommandHooks,
	options: OpenPanelOptions = {},
): Promise<void> {
	const cwd = ctx.cwd || process.cwd();

	await ctx.ui.custom<void>(
		(tui: TUI, theme: Theme, _kb: unknown, done: (res: void) => void): Component => {
			let view: PanelView = options.initialView ?? "main";
			let mainIdx = 0;
			let selectedAgentName = options.initialAgentName ?? "";
			let agentFieldIdx = 0;
			let runtimeIdx = 0;
			let notice: string | undefined;
			let noticeTone: "success" | "warning" | "error" | "info" = "success";

			// Model picker subview state
			let allModels: ModelOption[] = [];
			let modelSearchMode = false;
			let modelQuery = "";
			let modelIdx = 0;
			let modelScroll = 0;
			let modelReturnView: "main" | "models" = "models";

			// Runs subview state
			let runIdx = 0;
			let runScroll = 0;
			const expandedRuns = new Set<string>();

			let rowHits: Array<{ y: number; action: () => void }> = [];

			const setFeedback = (
				msg: string,
				tone: "success" | "warning" | "error" | "info" = "success",
			) => {
				notice = msg;
				noticeTone = tone;
			};

			const getProfiles = (): AgentProfile[] => listAgentProfiles(hooks.agentDir, cwd);

			const getCurrentProfile = (): AgentProfile | undefined => {
				const profiles = getProfiles();
				return profiles.find((p) => p.name === selectedAgentName);
			};

			const openModelPickerFor = (agentName: string, returnView: "main" | "models") => {
				selectedAgentName = agentName;
				modelReturnView = returnView;
				const profile = getProfiles().find((p) => p.name === agentName);
				allModels = collectModelOptions(ctx);
				modelQuery = "";
				modelSearchMode = false;
				const curSpec = profile?.model ?? "chat";
				const foundIdx = allModels.findIndex((m) => m.spec === curSpec);
				modelIdx = foundIdx >= 0 ? foundIdx : 0;
				modelScroll = 0;
				view = "model";
			};

			if (view === "model" && selectedAgentName) {
				openModelPickerFor(selectedAgentName, "models");
			}

			const getMainRows = (): MainRowDef[] => {
				const profiles = getProfiles();
				const cfg = hooks.getControlsConfig();
				const { settings: rt } = loadSubagentRuntimeSettings(hooks.agentDir, cwd);
				const cost = hooks.getCostSnapshot();
				const snapshots = hooks.preview.listSnapshots();
				const activeCount = snapshots.filter(
					(s) => s.status === "running" || s.status === "queued",
				).length;

				const rows: MainRowDef[] = profiles.map((p) => {
					const summary = formatAgentSummaryRow(p);
					const sourceNote =
						p.source === "project"
							? "项目级覆盖 (.pi/agents)"
							: p.source === "builtin"
								? "内置默认角色（修改后自动写入全局覆盖）"
								: p.description;
					return {
						kind: "agent",
						id: `agent:${p.name}`,
						agentName: p.name,
						label: p.name,
						value: summary.value,
						valueColor: summary.color,
						description: `${sourceNote} · Enter 进入详情，m 直接切换模型`,
					};
				});

				const runValue =
					activeCount > 0
						? `${activeCount} 运行中 · 共 ${snapshots.length} 条 ▸`
						: snapshots.length > 0
							? `共 ${snapshots.length} 条记录 ▸`
							: "暂无 ▸";

				rows.push(
					{
						kind: "action",
						id: "preview",
						label: "派发实时预览",
						value: formatPreviewModeLabel(cfg),
						valueColor: cfg.livePreview ? "success" : "muted",
						description: "对话流详细实时时间线 + 输入框上方单行状态栏（Enter/←→ 切换）",
					},
					{
						kind: "action",
						id: "runs",
						label: "运行中/最近",
						value: runValue,
						valueColor: activeCount > 0 ? "accent" : "muted",
						description: "查看正在执行与最近完成的子代理进度、输出预览并支持一键中止",
					},
					{
						kind: "action",
						id: "runtime",
						label: "运行策略与费用",
						value: `并发 ${rt.maxConcurrent} · ESC:${rt.abortAllOnInterrupt ? "断" : "留"} · 今日 $${cost.dayUsd.toFixed(2)} ▸`,
						valueColor: "muted",
						description: "调整并发上限、默认轮数、ESC 中断策略、会话保留时长与费用提醒阈值",
					},
					{
						kind: "action",
						id: "models",
						label: "模型选择",
						value: "子代理模型与思考深度 ▸",
						valueColor: "accent",
						description: "按角色设置执行模型和思考深度",
					},
					{
						kind: "action",
						id: "predictNext",
						label: "对话预测",
						value: cfg.predictNext ? "● 开启" : "○ 关闭",
						valueColor: cfg.predictNext ? "success" : "muted",
						description: "输入框内预览下一句（额外请求），Tab 或 → 接受，不自动发送",
					},
				);

				return rows;
			};

			const cyclePreviewMode = (dir: 1 | -1) => {
				const cfg = hooks.getControlsConfig();
				const states: ReadonlyArray<{ livePreview: boolean; previewStyle: SubagentPreviewStyle }> = [
					{ livePreview: true, previewStyle: "timeline" },
					{ livePreview: true, previewStyle: "minimal" },
					{ livePreview: false, previewStyle: cfg.previewStyle },
				];
				const curIdx = !cfg.livePreview ? 2 : cfg.previewStyle === "minimal" ? 1 : 0;
				const next = states[(curIdx + dir + states.length) % states.length];
				const saved = saveControlsConfigPatch(next, hooks.agentDir);
				hooks.setControlsConfig(saved);
				hooks.preview.refreshLiveUI();
				setFeedback(
					saved.livePreview
						? `派发实时预览已设为：${saved.previewStyle === "timeline" ? "无边框时间线" : "极简两行"}`
						: "已关闭派发实时预览（回退插件原生样式）",
					"success",
				);
			};

			const activateMainRow = (row: MainRowDef, dir: 1 | -1 = 1) => {
				notice = undefined;
				if (row.kind === "agent" && row.agentName) {
					selectedAgentName = row.agentName;
					agentFieldIdx = 0;
					view = "agent";
				} else if (row.id === "preview") {
					cyclePreviewMode(dir);
				} else if (row.id === "models") {
					selectedAgentName = getProfiles()[0]?.name ?? "";
					view = "models";
				} else if (row.id === "predictNext") {
					try {
						const predictNext = !hooks.getControlsConfig().predictNext;
						hooks.setControlsConfig(saveControlsConfigPatch({ predictNext }, hooks.agentDir));
						setFeedback(predictNext ? "已开启对话预测 · Tab 或 → 接受" : "已关闭对话预测", "success");
					} catch {
						setFeedback("保存对话预测设置失败", "error");
					}
				} else if (row.id === "runs") {
					runIdx = 0;
					runScroll = 0;
					view = "runs";
				} else if (row.id === "runtime") {
					runtimeIdx = 0;
					view = "runtime";
				}
				tui.requestRender();
			};

			const getAgentRows = (profile: AgentProfile): AgentFieldRowDef[] => {
				const maxTurnsValue =
					profile.maxTurns === undefined
						? "跟随全局默认"
						: profile.maxTurns === 0
							? "不限 (0)"
							: `${profile.maxTurns} 轮`;

				const bgValue =
					profile.runInBackground === undefined
						? "调用方决定"
						: profile.runInBackground
							? "● 默认后台"
							: "○ 默认前台";

				const ctxValue =
					profile.inheritContext === undefined
						? "默认 (全新上下文)"
						: profile.inheritContext
							? "● 继承主会话"
							: "○ 全新上下文";

				return [

					{
						id: "maxTurns",
						label: "最大轮数",
						value: maxTurnsValue,
						valueColor: profile.maxTurns === undefined ? "muted" : "accent",
						description: "单次派发允许的最大代理轮数（Enter/←→ 循环切换预设档位）",
					},
					{
						id: "runInBackground",
						label: "后台派发",
						value: bgValue,
						valueColor: profile.runInBackground ? "success" : "muted",
						description: "控制该角色默认在前台还是后台运行（调用方显式传参时优先）",
					},
					{
						id: "inheritContext",
						label: "继承上下文",
						value: ctxValue,
						valueColor: profile.inheritContext ? "accent" : "muted",
						description: "开启后子代理会分叉主会话历史，关闭则以干净上下文启动",
					},
					{
						id: "worktree",
						label: "Worktree 隔离",
						value: profile.worktree ? "● 开启" : "○ 关闭",
						valueColor: profile.worktree ? "success" : "muted",
						description: "写入 subagents-worktrees.json，在独立 Git Worktree 中隔离改动（/reload 后生效）",
					},
					{
						id: "enabled",
						label: "启用状态",
						value: profile.enabled ? "● 已启用" : "○ 已禁用",
						valueColor: profile.enabled ? "success" : "warning",
						description: "禁用后该角色不会出现在子代理可用类型列表中",
					},
				];
			};

			const applyAgentPatch = (
				profile: AgentProfile,
				patch: Parameters<typeof updateGlobalAgentFrontmatter>[1],
				successMsg: string,
			) => {
				const res = updateGlobalAgentFrontmatter(profile.name, patch, hooks.agentDir);
				if (!res.ok) {
					setFeedback(res.error, "error");
					return;
				}
				const overrideHint = profile.hasProjectOverride
					? "（注意：当前项目存在 .pi/agents 覆盖文件）"
					: "（下次派发立即生效）";
				setFeedback(`${successMsg}${overrideHint}`, profile.hasProjectOverride ? "warning" : "success");
			};

			const cycleAgentThinking = (profile: AgentProfile, dir: 1 | -1) => {
				const resolvedModel = resolveModelObject(ctx, profile.model);
				const supported = getModelSupportedThinkingLevels(resolvedModel);
				const choices: ReadonlyArray<PanelThinkingLevel | undefined> = [undefined, ...supported];
				const cur = profile.thinking
					? resolveEffectiveThinkingLevel(resolvedModel, profile.thinking)
					: undefined;
				const next = cycleList(choices, cur, dir);
				applyAgentPatch(
					profile,
					{ thinking: next ?? null },
					next ? `${profile.name} 思考档位已设为 ${next}` : `${profile.name} 思考档位已设为跟随主会话`,
				);
				tui.requestRender();
			};

			const activateAgentField = (profile: AgentProfile, id: AgentFieldRowDef["id"], dir: 1 | -1 = 1) => {
				notice = undefined;
				if (id === "maxTurns") {
					const next = cycleList(MAX_TURNS_PRESETS, profile.maxTurns as (typeof MAX_TURNS_PRESETS)[number], dir);
					applyAgentPatch(
						profile,
						{ max_turns: next === undefined ? null : next },
						next === undefined
							? `${profile.name} 最大轮数已设为跟随全局默认`
							: next === 0
								? `${profile.name} 最大轮数已设为不限`
								: `${profile.name} 最大轮数已设为 ${next} 轮`,
					);
				} else if (id === "runInBackground") {
					const choices = [undefined, true, false] as const;
					const next = cycleList(choices, profile.runInBackground, dir);
					applyAgentPatch(
						profile,
						{ run_in_background: next === undefined ? null : next },
						next === undefined
							? `${profile.name} 后台策略已设为调用方决定`
							: next
								? `${profile.name} 已设为默认后台派发`
								: `${profile.name} 已设为默认前台派发`,
					);
				} else if (id === "inheritContext") {
					const choices = [undefined, true, false] as const;
					const next = cycleList(choices, profile.inheritContext, dir);
					applyAgentPatch(
						profile,
						{ inherit_context: next === undefined ? null : next },
						next === undefined
							? `${profile.name} 上下文策略已恢复默认`
							: next
								? `${profile.name} 已设为继承主会话上下文`
								: `${profile.name} 已设为全新上下文`,
					);
				} else if (id === "worktree") {
					const next = !profile.worktree;
					try {
						setAgentWorktreeEnabled(profile.name, next, hooks.agentDir);
						setFeedback(
							`${profile.name} Worktree 隔离已${next ? "开启" : "关闭"}（/reload 后生效）`,
							"success",
						);
					} catch (err) {
						setFeedback(`更新 subagents-worktrees.json 失败：${String(err)}`, "error");
					}
				} else if (id === "enabled") {
					const next = !profile.enabled;
					applyAgentPatch(
						profile,
						{ enabled: next ? null : false },
						`${profile.name} 已${next ? "启用" : "禁用"}`,
					);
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
				const profile = getCurrentProfile();
				if (!profile) {
					view = modelReturnView;
					tui.requestRender();
					return;
				}
				if (option.spec === "chat") {
					applyAgentPatch(profile, { model: null }, `${profile.name} 模型已设为跟随主会话`);
				} else {
					applyAgentPatch(profile, { model: option.spec }, `${profile.name} 模型已切换为 ${option.spec}`);
				}
				view = modelReturnView;
				tui.requestRender();
			};

			const getRuntimeRows = (): RuntimeRowDef[] => {
				const { settings: rt } = loadSubagentRuntimeSettings(hooks.agentDir, cwd);
				const cfg = hooks.getControlsConfig();
				const cost = hooks.getCostSnapshot();
				return [
					{
						id: "dockBar",
						label: "上方单行状态条",
						value: cfg.dockBar ? "● 开启" : "○ 关闭",
						valueColor: cfg.dockBar ? "success" : "muted",
						description: "输入框正上方严格单行子代理状态栏（前/后台统一，替代插件原生多行树）",
					},
					{
						id: "maxConcurrent",
						label: "最大并发数",
						value: `${rt.maxConcurrent}`,
						valueColor: "accent",
						description: "允许同时运行的后台子代理数量上限（写入 subagents.json，/reload 后生效）",
					},
					{
						id: "defaultMaxTurns",
						label: "默认最大轮数",
						value: rt.defaultMaxTurns === 0 ? "不限 (0)" : `${rt.defaultMaxTurns} 轮`,
						valueColor: rt.defaultMaxTurns === 0 ? "muted" : "accent",
						description: "未在角色文件中声明 max_turns 时的默认轮数上限",
					},
					{
						id: "wrapUpTurns",
						label: "收尾提醒轮数",
						value: `${rt.wrapUpTurns} 轮`,
						valueColor: "muted",
						description: "距离轮数上限还剩多少轮时提醒子代理尽快收尾汇总",
					},
					{
						id: "abortAllOnInterrupt",
						label: "ESC 中断全部",
						value: rt.abortAllOnInterrupt ? "● 开启" : "○ 关闭",
						valueColor: rt.abortAllOnInterrupt ? "success" : "muted",
						description: "主会话按 Esc 中断时是否同时中止所有后台/排队子代理",
					},
					{
						id: "midRunUpdates",
						label: "后台中途汇报",
						value: rt.midRunUpdates ? "● 开启" : "○ 关闭",
						valueColor: rt.midRunUpdates ? "success" : "muted",
						description: "允许后台子代理在运行中通过 notify_parent 汇报阶段性发现",
					},
					{
						id: "consumedRetention",
						label: "已读会话保留",
						value: `${rt.consumedSessionRetentionMinutes} 分钟`,
						valueColor: "muted",
						description: "已取回结果的后台子代理会话在内存中保留可 resume 的时长",
					},
					{
						id: "unconsumedRetention",
						label: "未读会话保留",
						value: `${rt.unconsumedSessionRetentionMinutes} 分钟`,
						valueColor: "muted",
						description: "未取回结果的后台子代理会话最长保留时长",
					},
					{
						id: "costGuardEnabled",
						label: "费用提醒开关",
						value: cfg.costGuardEnabled ? "● 开启" : "○ 关闭",
						valueColor: cfg.costGuardEnabled ? "success" : "muted",
						description: `本轮已用 $${cost.turnUsd.toFixed(2)} · 今日累计 $${cost.dayUsd.toFixed(2)}（仅提醒不中断）`,
					},
					{
						id: "costWarnTurn",
						label: "单轮费用阈值",
						value: `$${cfg.costWarnTurnUsd.toFixed(2)}`,
						valueColor: "warning",
						description: "单轮累计费用超过该金额时弹出提醒",
					},
					{
						id: "costWarnDay",
						label: "单日费用阈值",
						value: `$${cfg.costWarnDayUsd.toFixed(2)}`,
						valueColor: "warning",
						description: "当日累计费用超过该金额时弹出提醒",
					},
					{
						id: "reload",
						label: "重载配置",
						value: "subagent-controls.json",
						valueColor: "muted",
						description: "从磁盘重新加载控制扩展配置并刷新预览状态",
					},
				];
			};

			const activateRuntimeRow = (id: RuntimeRowDef["id"], dir: 1 | -1 = 1) => {
				notice = undefined;
				const { settings: rt } = loadSubagentRuntimeSettings(hooks.agentDir, cwd);
				const cfg = hooks.getControlsConfig();

				const saveRt = (patch: Partial<typeof rt>, msg: string) => {
					try {
						const { syncedProject } = saveSubagentRuntimePatch(patch, hooks.agentDir, cwd);
						const suffix = syncedProject ? "（已同步项目配置，/reload 后生效）" : "（/reload 后生效）";
						setFeedback(`${msg}${suffix}`, "success");
					} catch (err) {
						setFeedback(`保存 subagents.json 失败：${String(err)}`, "error");
					}
				};

				const saveCtrl = (patch: Partial<SubagentControlsConfig>, msg: string) => {
					try {
						const next = saveControlsConfigPatch(patch, hooks.agentDir);
						hooks.setControlsConfig(next);
						setFeedback(msg, "success");
					} catch (err) {
						setFeedback(`保存配置失败：${String(err)}`, "error");
					}
				};

				if (id === "dockBar") {
					const next = !cfg.dockBar;
					saveCtrl({ dockBar: next }, next ? "已开启输入框上方单行状态条" : "已关闭输入框上方状态条（仅对话流 + 底栏显示）");
					hooks.preview.refreshLiveUI();
				} else if (id === "maxConcurrent") {
					const next = cycleNumberPreset(MAX_CONCURRENT_PRESETS, rt.maxConcurrent, dir);
					saveRt({ maxConcurrent: next }, `最大并发数已设为 ${next}`);
				} else if (id === "defaultMaxTurns") {
					const next = cycleNumberPreset(DEFAULT_MAX_TURNS_PRESETS, rt.defaultMaxTurns, dir);
					saveRt({ defaultMaxTurns: next }, `默认最大轮数已设为 ${next === 0 ? "不限" : `${next} 轮`}`);
				} else if (id === "wrapUpTurns") {
					const next = cycleNumberPreset(WRAP_UP_TURNS_PRESETS, rt.wrapUpTurns, dir);
					saveRt({ wrapUpTurns: next }, `收尾提醒轮数已设为 ${next} 轮`);
				} else if (id === "abortAllOnInterrupt") {
					const next = !rt.abortAllOnInterrupt;
					saveRt({ abortAllOnInterrupt: next }, `ESC 中断全部子代理：${next ? "已开启" : "已关闭"}`);
				} else if (id === "midRunUpdates") {
					const next = !rt.midRunUpdates;
					saveRt({ midRunUpdates: next }, `后台中途汇报：${next ? "已开启" : "已关闭"}`);
				} else if (id === "consumedRetention") {
					const next = cycleNumberPreset(CONSUMED_RETENTION_PRESETS, rt.consumedSessionRetentionMinutes, dir);
					saveRt({ consumedSessionRetentionMinutes: next }, `已读会话保留时长已设为 ${next} 分钟`);
				} else if (id === "unconsumedRetention") {
					const next = cycleNumberPreset(UNCONSUMED_RETENTION_PRESETS, rt.unconsumedSessionRetentionMinutes, dir);
					saveRt({ unconsumedSessionRetentionMinutes: next }, `未读会话保留时长已设为 ${next} 分钟`);
				} else if (id === "costGuardEnabled") {
					const next = !cfg.costGuardEnabled;
					saveCtrl({ costGuardEnabled: next }, `费用提醒已${next ? "开启" : "关闭"}`);
				} else if (id === "costWarnTurn") {
					const next = cycleNumberPreset(TURN_COST_PRESETS, cfg.costWarnTurnUsd, dir);
					saveCtrl({ costWarnTurnUsd: next }, `单轮费用提醒阈值已设为 $${next.toFixed(2)}`);
				} else if (id === "costWarnDay") {
					const next = cycleNumberPreset(DAY_COST_PRESETS, cfg.costWarnDayUsd, dir);
					saveCtrl({ costWarnDayUsd: next }, `单日费用提醒阈值已设为 $${next.toFixed(2)}`);
				} else if (id === "reload") {
					hooks.reloadControlsConfig();
					hooks.preview.refreshLiveUI();
					setFeedback("已重新加载子代理控制配置", "success");
				}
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

			const renderFeedbackLine = (safeW: number, fallbackDescription: string): string => {
				const text = notice
					? theme.fg(
							noticeTone === "error"
								? "error"
								: noticeTone === "warning"
									? "warning"
									: noticeTone === "info"
										? "accent"
										: "success",
							noticeTone === "error" ? `✗ ${notice}` : noticeTone === "info" ? `… ${notice}` : `✓ ${notice}`,
						)
					: theme.fg("dim", fallbackDescription);
				return `  ${truncateToWidth(text, Math.max(8, safeW - 4), "…")}`;
			};

			const renderMainView = (width: number): string[] => {
				const rows = getMainRows();
				mainIdx = clampIndex(mainIdx, 0, rows.length - 1);
				const safeW = Math.max(16, width);
				const snapshots = hooks.preview.listSnapshots();
				const activeCount = snapshots.filter(
					(s) => s.status === "running" || s.status === "queued",
				).length;
				const badge =
					activeCount > 0
						? theme.fg("success", `[${activeCount} 运行中]`)
						: theme.fg("muted", `[${getProfiles().length} 个角色]`);

				const body: Array<{ line: string; onClick?: () => void }> = [];
				const labelCol = 16;
				let insertedSep = false;

				rows.forEach((row, idx) => {
					if (row.kind === "action" && !insertedSep) {
						insertedSep = true;
						if (body.length > 0) body.push({ line: "" });
					}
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
							activateMainRow(row, 1);
						},
					});
				});

				const selectedRow = rows[mainIdx];
				body.push({ line: "" });
				body.push({ line: renderFeedbackLine(safeW, selectedRow?.description ?? "") });

				const footer = theme.fg("dim", "↑↓/jk 移动 · Enter 配置 · m 切模型 · ←→ 切换 · Esc/q 关闭");
				return renderPanel(width, "Subagent Controls", badge, body, footer);
			};

			const renderAgentView = (width: number): string[] => {
				const profile = getCurrentProfile();
				if (!profile) {
					view = "main";
					return renderMainView(width);
				}
				const rows = getAgentRows(profile);
				agentFieldIdx = clampIndex(agentFieldIdx, 0, rows.length - 1);
				const safeW = Math.max(16, width);
				const badge =
					profile.source === "project"
						? theme.fg("warning", "[项目覆盖]")
						: profile.source === "builtin"
							? theme.fg("muted", "[内置]")
							: theme.fg("success", "[全局]");

				const body: Array<{ line: string; onClick?: () => void }> = [];
				const labelCol = 15;

				rows.forEach((row, idx) => {
					const selected = idx === agentFieldIdx;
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
							agentFieldIdx = idx;
							activateAgentField(profile, row.id, 1);
						},
					});
				});

				const selectedRow = rows[agentFieldIdx];
				body.push({ line: "" });
				body.push({ line: renderFeedbackLine(safeW, selectedRow?.description ?? "") });

				const footer = theme.fg("dim", "↑↓/jk 移动 · Enter/←→ 切换 · Esc/h 返回");
				return renderPanel(width, `子代理 · ${profile.name}`, badge, body, footer);
			};

			const renderAgentModels = (width: number): string[] => {
				const profiles = getProfiles();
				const index = Math.max(0, profiles.findIndex(p => p.name === selectedAgentName));
				const limit = Math.max(3, (tui.terminal.rows || 24) - 10);
				const start = Math.max(0, index - limit + 1);
				const labelWidth = Math.min(20, Math.max(8, Math.floor(width / 4)));
				const body = profiles.slice(start, start + limit).map((profile, i) => {
					const info = formatAgentModelShort(profile, ctx);
					const model = resolveModelObject(ctx, profile.model);
					const effort = profile.thinking ? resolveEffectiveThinkingLevel(model, profile.thinking) : "跟随";
					const cursor = start + i === index ? theme.fg("accent", " ❯ ") : "   ";
					const name = padToWidth(profile.name, labelWidth);
					const spec = padToWidth(info.text, Math.max(6, width - labelWidth - 16));
					return {
						line: cursor + name + theme.fg(info.color, spec) + theme.fg("accent", `‹ ${effort} ›`),
						onClick: () => { openModelPickerFor(profile.name, "models"); tui.requestRender(); },
					};
				});
				const current = profiles[index];
				const detail = current
					? `${current.name} · ${formatAgentModelShort(current, ctx).text}${current.hasProjectOverride ? " · 项目覆盖" : ""}`
					: "暂无可配置的子代理";
				return renderPanel(width, "子代理模型选择", `[${profiles.length}]`,
					[...body, { line: "" }, { line: renderFeedbackLine(width, detail) }],
					theme.fg("dim", "↑↓ 选择角色 · Enter 选模型 · ←→ 思考深度 · Esc 返回"));
			};

			const renderModelView = (width: number): string[] => {
				const profile = getCurrentProfile();
				const curSpec = profile?.model ?? "chat";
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
						const cursor = selected
							? theme.fg("accent", "❯")
							: isCurrent
								? theme.fg("success", "●")
								: " ";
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
				return renderPanel(
					width,
					`选择 ${profile?.name ?? "子代理"} 模型`,
					countBadge,
					body,
					footer,
				);
			};

			const renderRuntimeView = (width: number): string[] => {
				const rows = getRuntimeRows();
				runtimeIdx = clampIndex(runtimeIdx, 0, rows.length - 1);
				const safeW = Math.max(16, width);
				const body: Array<{ line: string; onClick?: () => void }> = [];
				const labelCol = 15;

				rows.forEach((row, idx) => {
					const selected = idx === runtimeIdx;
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
							runtimeIdx = idx;
							activateRuntimeRow(row.id, 1);
						},
					});
				});

				const selectedRow = rows[runtimeIdx];
				body.push({ line: "" });
				body.push({ line: renderFeedbackLine(safeW, selectedRow?.description ?? "") });

				const footer = theme.fg("dim", "↑↓/jk 移动 · Enter/←→ 切换 · Esc/h 返回");
				return renderPanel(width, "子代理运行策略", theme.fg("dim", "[subagents.json]"), body, footer);
			};

			const renderRunsView = (width: number): string[] => {
				const entries = hooks.preview.listSnapshots();
				runIdx = clampIndex(runIdx, 0, Math.max(0, entries.length - 1));
				const safeW = Math.max(16, width);
				const maxLines = Math.max(6, Math.min(12, (tui.terminal.rows || 24) - 10));

				const renderedRows: Array<{ entryIdx: number; line: string; onClick?: () => void }> = [];
				if (entries.length === 0) {
					renderedRows.push({ entryIdx: 0, line: theme.fg("dim", "  本会话暂无子代理运行记录") });
				} else {
					entries.forEach((item, idx) => {
						const selected = idx === runIdx;
						const expanded = expandedRuns.has(item.key);
						const cursor = selected ? theme.fg("accent", "❯") : " ";
						const chev = theme.fg("dim", expanded ? "▾" : "▸");
						const icon =
							item.status === "running"
								? theme.fg("accent", "●")
								: item.status === "queued"
									? theme.fg("muted", "◌")
									: item.status === "completed"
										? theme.fg("success", "✓")
										: item.status === "error"
											? theme.fg("error", "✗")
											: theme.fg("warning", "⚠");
						const modeTag = theme.fg("dim", `[${item.isBackground ? "BG" : "FG"}]`);
						const dur = theme.fg("dim", formatDuration((item.completedAt ?? Date.now()) - item.startedAt));
						const prefix = `  ${cursor}${chev} ${icon} ${modeTag} ${selected ? theme.bold(theme.fg("text", item.displayName)) : theme.fg("text", item.displayName)} `;
						const descBudget = Math.max(8, safeW - visibleWidth(prefix) - visibleWidth(dur) - 4);
						const descText = truncateToWidth(item.description || "(无描述)", descBudget, "…");
						const toggleEntry = () => {
							runIdx = idx;
							if (expandedRuns.has(item.key)) expandedRuns.delete(item.key);
							else expandedRuns.add(item.key);
							tui.requestRender();
						};
						renderedRows.push({
							entryIdx: idx,
							line: `${prefix}${theme.fg("muted", descText)} ${theme.fg("dim", "·")} ${dur}`,
							onClick: toggleEntry,
						});

						if (expanded) {
							const metaBits = [
								`状态: ${item.status}`,
								item.id ? `id: ${item.id.slice(0, 8)}` : "",
								item.modelName ?? "",
								formatTurnBudget(item.turnBudget),
								item.toolUses > 0 ? `${item.toolUses} tools` : "",
								item.tokens ?? "",
							].filter(Boolean);
							for (const l of wrapPlainText(metaBits.join(" · "), Math.max(10, safeW - 10))) {
								renderedRows.push({
									entryIdx: idx,
									line: `${theme.fg("dim", "      │ ")}${theme.fg("dim", l)}`,
									onClick: toggleEntry,
								});
							}
							if (item.latestTool) {
								renderedRows.push({
									entryIdx: idx,
									line: `${theme.fg("dim", "      │ ")}${theme.fg("accent", `⚙ ${item.latestTool}`)}`,
									onClick: toggleEntry,
								});
							}
							if (item.activity) {
								for (const l of wrapPlainText(`活动: ${item.activity}`, Math.max(10, safeW - 10)).slice(0, 2)) {
									renderedRows.push({
										entryIdx: idx,
										line: `${theme.fg("dim", "      │ ")}${theme.fg("muted", l)}`,
										onClick: toggleEntry,
									});
								}
							}
							if (item.error) {
								for (const l of wrapPlainText(`错误: ${item.error}`, Math.max(10, safeW - 10)).slice(0, 2)) {
									renderedRows.push({
										entryIdx: idx,
										line: `${theme.fg("dim", "      │ ")}${theme.fg("error", l)}`,
										onClick: toggleEntry,
									});
								}
							} else if (item.outputPreview && item.outputPreview.length > 0) {
								for (const pl of item.outputPreview.slice(0, 3)) {
									renderedRows.push({
										entryIdx: idx,
										line: `${theme.fg("dim", "      │ ")}${theme.fg("text", truncateToWidth(pl, Math.max(10, safeW - 10), "…"))}`,
										onClick: toggleEntry,
									});
								}
							}
						}
					});
				}

				const selectedRowPos = renderedRows.findIndex((r) => r.entryIdx === runIdx);
				if (selectedRowPos >= 0) {
					if (selectedRowPos < runScroll) runScroll = selectedRowPos;
					if (selectedRowPos >= runScroll + maxLines) runScroll = selectedRowPos - maxLines + 1;
				}
				runScroll = clampIndex(runScroll, 0, Math.max(0, renderedRows.length - maxLines));
				const visible = renderedRows.slice(runScroll, runScroll + maxLines);
				if (notice) {
					visible.push({ entryIdx: -1, line: "" });
					visible.push({ entryIdx: -1, line: renderFeedbackLine(safeW, "") });
				}

				const badge = theme.fg("dim", `[${entries.length}]`);
				const footer = theme.fg("dim", "↑↓/jk 移动 · Enter/Space 展开 · x 中止选中 · Esc/h 返回");
				return renderPanel(width, "子代理运行列表", badge, visible, footer);
			};

			return {
				render(width: number): string[] {
					if (view === "models") return renderAgentModels(width);
					if (view === "agent") return renderAgentView(width);
					if (view === "model") return renderModelView(width);
					if (view === "runtime") return renderRuntimeView(width);
					if (view === "runs") return renderRunsView(width);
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

					if (view === "models") {
						notice = undefined;
						const profiles = getProfiles();
						const i = Math.max(0, profiles.findIndex(p => p.name === selectedAgentName));
						const current = profiles[i];
						const char = key.kind === "char" ? key.char : "";
						if (key.kind === "escape" || char === "q" || char === "Q") view = "main";
						else if (current) {
							if (key.kind === "up" || key.kind === "ctrl+k" || char === "k")
								selectedAgentName = profiles[(i + profiles.length - 1) % profiles.length].name;
							else if (key.kind === "down" || key.kind === "ctrl+j" || char === "j")
								selectedAgentName = profiles[(i + 1) % profiles.length].name;
							else if (key.kind === "enter" || char === "m") openModelPickerFor(current.name, "models");
							else if (key.kind === "left" || char === "h") cycleAgentThinking(current, -1);
							else if (key.kind === "right" || key.kind === "space" || char === "l") cycleAgentThinking(current, 1);
						}
						tui.requestRender();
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
						if (key.kind === "char" && (key.char === "m" || key.char === "M")) {
							const row = rows[mainIdx];
							if (row?.kind === "agent" && row.agentName) {
								notice = undefined;
								openModelPickerFor(row.agentName, "main");
								tui.requestRender();
							}
							return;
						}
						if (key.kind === "left" || (key.kind === "char" && key.char === "h")) {
							const row = rows[mainIdx];
							if (row?.id === "preview" || row?.id === "predictNext") {
								activateMainRow(row, -1);
							}
							return;
						}
						if (
							key.kind === "enter" ||
							key.kind === "space" ||
							key.kind === "right" ||
							(key.kind === "char" && key.char === "l")
						) {
							const row = rows[mainIdx];
							if (row) activateMainRow(row, 1);
							return;
						}
						return;
					}

					if (view === "agent") {
						const profile = getCurrentProfile();
						if (!profile) {
							view = "main";
							tui.requestRender();
							return;
						}
						const rows = getAgentRows(profile);
						if (
							key.kind === "escape" ||
							(key.kind === "char" && (key.char === "q" || key.char === "Q"))
						) {
							notice = undefined;
							view = "main";
							tui.requestRender();
							return;
						}
						if (key.kind === "up" || (key.kind === "char" && key.char === "k") || key.kind === "ctrl+k") {
							agentFieldIdx = (agentFieldIdx - 1 + rows.length) % rows.length;
							notice = undefined;
							tui.requestRender();
							return;
						}
						if (key.kind === "down" || (key.kind === "char" && key.char === "j") || key.kind === "ctrl+j") {
							agentFieldIdx = (agentFieldIdx + 1) % rows.length;
							notice = undefined;
							tui.requestRender();
							return;
						}
						if (key.kind === "left" || (key.kind === "char" && key.char === "h")) {
							const row = rows[agentFieldIdx];
							if (row) {
								activateAgentField(profile, row.id, -1);
							} else {
								notice = undefined;
								view = "main";
								tui.requestRender();
							}
							return;
						}
						if (
							key.kind === "enter" ||
							key.kind === "space" ||
							key.kind === "right" ||
							(key.kind === "char" && key.char === "l")
						) {
							const row = rows[agentFieldIdx];
							if (row) activateAgentField(profile, row.id, 1);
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
							view = modelReturnView;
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

					if (view === "runtime") {
						const rows = getRuntimeRows();
						if (
							key.kind === "escape" ||
							(key.kind === "char" && (key.char === "q" || key.char === "Q"))
						) {
							notice = undefined;
							view = "main";
							tui.requestRender();
							return;
						}
						if (key.kind === "up" || (key.kind === "char" && key.char === "k") || key.kind === "ctrl+k") {
							runtimeIdx = (runtimeIdx - 1 + rows.length) % rows.length;
							notice = undefined;
							tui.requestRender();
							return;
						}
						if (key.kind === "down" || (key.kind === "char" && key.char === "j") || key.kind === "ctrl+j") {
							runtimeIdx = (runtimeIdx + 1) % rows.length;
							notice = undefined;
							tui.requestRender();
							return;
						}
						if (key.kind === "left" || (key.kind === "char" && key.char === "h")) {
							const row = rows[runtimeIdx];
							if (row && row.id !== "reload") {
								activateRuntimeRow(row.id, -1);
							} else {
								notice = undefined;
								view = "main";
								tui.requestRender();
							}
							return;
						}
						if (
							key.kind === "enter" ||
							key.kind === "space" ||
							key.kind === "right" ||
							(key.kind === "char" && key.char === "l")
						) {
							const row = rows[runtimeIdx];
							if (row) activateRuntimeRow(row.id, 1);
							return;
						}
						return;
					}

					if (view === "runs") {
						const entries = hooks.preview.listSnapshots();
						if (
							key.kind === "escape" ||
							key.kind === "left" ||
							(key.kind === "char" && (key.char === "h" || key.char === "q" || key.char === "Q"))
						) {
							notice = undefined;
							view = "main";
							tui.requestRender();
							return;
						}
						if (key.kind === "up" || (key.kind === "char" && key.char === "k") || key.kind === "ctrl+k") {
							if (entries.length > 0) runIdx = (runIdx - 1 + entries.length) % entries.length;
							notice = undefined;
							tui.requestRender();
							return;
						}
						if (key.kind === "down" || (key.kind === "char" && key.char === "j") || key.kind === "ctrl+j") {
							if (entries.length > 0) runIdx = (runIdx + 1) % entries.length;
							notice = undefined;
							tui.requestRender();
							return;
						}
						if (key.kind === "char" && (key.char === "x" || key.char === "X")) {
							const target = entries[runIdx];
							const svc = getSubagentsService();
							if (target?.id && svc && (target.status === "running" || target.status === "queued")) {
								const ok = svc.abort(target.id);
								setFeedback(
									ok ? `已中止子代理 ${target.displayName} (${target.id.slice(0, 8)})` : "中止失败或任务已结束",
									ok ? "warning" : "info",
								);
								hooks.preview.refreshLiveUI();
								tui.requestRender();
							}
							return;
						}
						if (
							key.kind === "enter" ||
							key.kind === "space" ||
							key.kind === "right" ||
							(key.kind === "char" && key.char === "l")
						) {
							const target = entries[runIdx];
							if (target) {
								if (expandedRuns.has(target.key)) expandedRuns.delete(target.key);
								else expandedRuns.add(target.key);
								tui.requestRender();
							}
						}
					}
				},
			};
		},
	);
}

async function applyModelCli(
	agentName: string,
	modelSpec: string,
	ctx: ExtensionCommandContext,
	hooks: SubagentCommandHooks,
): Promise<void> {
	const cwd = ctx.cwd || process.cwd();
	if (!isValidAgentName(agentName)) {
		report(ctx, `非法的子代理名称：${agentName}`, "error");
		return;
	}

	const profiles = listAgentProfiles(hooks.agentDir, cwd);
	const matched = profiles.find((p) => p.name.toLowerCase() === agentName.toLowerCase());
	const canonicalName = matched?.name ?? agentName;

	const lowerSpec = modelSpec.toLowerCase();
	if (lowerSpec === "chat" || lowerSpec === "session" || lowerSpec === "inherit" || lowerSpec === "default") {
		const res = updateGlobalAgentFrontmatter(canonicalName, { model: null }, hooks.agentDir);
		if (!res.ok) {
			report(ctx, res.error, "error");
			return;
		}
		const projectHint = matched?.hasProjectOverride
			? `\n注意：项目级 ${matched.projectPath} 存在覆盖优先级，本次仅修改全局文件。`
			: "";
		report(ctx, `已将 ${canonicalName} 的模型设为跟随主会话（${res.path}，下次派发立即生效）。${projectHint}`);
		return;
	}

	const slash = modelSpec.indexOf("/");
	if (slash <= 0 || slash === modelSpec.length - 1) {
		report(ctx, "模型格式应为 provider/modelId（或 chat / inherit）。", "error");
		return;
	}
	const provider = modelSpec.slice(0, slash).trim();
	const modelId = modelSpec.slice(slash + 1).trim();
	const found = ctx.modelRegistry.find(provider, modelId);
	if (!found) {
		report(ctx, `未在模型注册表中找到 ${provider}/${modelId}，未修改配置。`, "error");
		return;
	}

	const res = updateGlobalAgentFrontmatter(canonicalName, { model: `${provider}/${modelId}` }, hooks.agentDir);
	if (!res.ok) {
		report(ctx, res.error, "error");
		return;
	}
	const projectHint = matched?.hasProjectOverride
		? `\n注意：项目级 ${matched.projectPath} 存在覆盖优先级，本次仅修改全局文件。`
		: "";
	report(
		ctx,
		`已将 ${canonicalName} 的模型设为 ${provider}/${modelId}（${res.path}，下次派发立即生效）。${projectHint}`,
	);
}

export async function handleSubagentModelCommand(
	args: string,
	ctx: ExtensionCommandContext,
	hooks: SubagentCommandHooks,
): Promise<void> {
	const tokens = typeof args === "string" ? args.trim().split(/\s+/).filter(Boolean) : [];
	const agentArg = tokens[0] ?? "";
	const modelArg = tokens[1] ?? "";

	if (agentArg && modelArg) {
		await applyModelCli(agentArg, modelArg, ctx, hooks);
		return;
	}

	if (ctx.mode === "tui" && ctx.hasUI && typeof ctx.ui?.custom === "function") {
		if (agentArg) {
			const profiles = listAgentProfiles(hooks.agentDir, ctx.cwd);
			const matched = profiles.find((p) => p.name.toLowerCase() === agentArg.toLowerCase());
			if (!matched) {
				report(ctx, `未找到子代理角色：${agentArg}`, "error");
				return;
			}
			await openSubagentSettingsPanel(ctx, hooks, {
				initialView: "model",
				initialAgentName: matched.name,
			});
			return;
		}
		await openSubagentSettingsPanel(ctx, hooks, { initialView: "models" });
		return;
	}

	// Non-TUI UI fallback (e.g. RPC) using modelRegistry options instead of manual text input
	if (ctx.hasUI && typeof ctx.ui?.select === "function") {
		const profiles = listAgentProfiles(hooks.agentDir, ctx.cwd);
		let chosenAgent = agentArg;
		if (!chosenAgent) {
			const picked = await ctx.ui.select(
				"选择子代理：",
				profiles.map((p) => `${p.name} — ${p.model ?? "跟随主会话"}`),
			);
			if (!picked) return;
			chosenAgent = picked.split(/\s+—\s+/)[0]?.trim() ?? "";
		}
		const options = collectModelOptions(ctx);
		const pickedModel = await ctx.ui.select(
			`选择 ${chosenAgent} 模型：`,
			options.map((o) => `${o.spec} — ${o.hint}`),
		);
		if (!pickedModel) return;
		const spec = pickedModel.split(/\s+—\s+/)[0]?.trim() ?? "";
		if (spec) await applyModelCli(chosenAgent, spec, ctx, hooks);
		return;
	}

	report(ctx, "用法：/subagent-model <agentName> <provider/modelId | chat>", "warning");
}

export async function handleSubagentCommand(
	args: string,
	ctx: ExtensionCommandContext,
	hooks: SubagentCommandHooks,
): Promise<void> {
	const raw = (args ?? "").trim();
	const tokens = raw.split(/\s+/).filter(Boolean);
	const sub = (tokens[0] ?? "").toLowerCase();
	const rest = tokens.slice(1);
	const cwd = ctx.cwd || process.cwd();

	if (!sub || sub === "settings" || sub === "ui") {
		if (ctx.mode === "tui" && ctx.hasUI && typeof ctx.ui?.custom === "function") {
			await openSubagentSettingsPanel(ctx, hooks, { initialView: "main" });
			return;
		}
		report(ctx, formatSubagentStatusReport(ctx, hooks));
		return;
	}

	if (sub === "status") {
		report(ctx, formatSubagentStatusReport(ctx, hooks));
		return;
	}

	if (sub === "model") {
		await handleSubagentModelCommand(rest.join(" "), ctx, hooks);
		return;
	}

	if (sub === "thinking" || sub === "effort" || sub === "level") {
		const agentArg = rest[0] ?? "";
		const levelArg = (rest[1] ?? "").toLowerCase();
		if (!agentArg) {
			if (ctx.mode === "tui" && ctx.hasUI && typeof ctx.ui?.custom === "function") {
				await openSubagentSettingsPanel(ctx, hooks, { initialView: "models" });
				return;
			}
			report(ctx, `用法：/subagent thinking <agentName> <inherit|${ALL_THINKING_LEVELS.join("|")}>`, "warning");
			return;
		}
		const profiles = listAgentProfiles(hooks.agentDir, cwd);
		const matched = profiles.find((p) => p.name.toLowerCase() === agentArg.toLowerCase());
		const canonicalName = matched?.name ?? agentArg;
		if (!levelArg) {
			if (ctx.mode === "tui" && ctx.hasUI && typeof ctx.ui?.custom === "function" && matched) {
				await openSubagentSettingsPanel(ctx, hooks, {
					initialView: "models",
					initialAgentName: matched.name,
				});
				return;
			}
			report(ctx, `用法：/subagent thinking ${canonicalName} <inherit|${ALL_THINKING_LEVELS.join("|")}>`, "warning");
			return;
		}
		if (levelArg === "inherit" || levelArg === "default") {
			const res = updateGlobalAgentFrontmatter(canonicalName, { thinking: null }, hooks.agentDir);
			if (!res.ok) report(ctx, res.error, "error");
			else report(ctx, `${canonicalName} 思考档位已设为跟随主会话（下次派发立即生效）。`);
			return;
		}
		if (!isValidThinkingLevel(levelArg)) {
			report(ctx, `无效思考档位：${levelArg}（可选 inherit|${ALL_THINKING_LEVELS.join("|")}）`, "warning");
			return;
		}
		const res = updateGlobalAgentFrontmatter(canonicalName, { thinking: levelArg }, hooks.agentDir);
		if (!res.ok) report(ctx, res.error, "error");
		else report(ctx, `${canonicalName} 思考档位已设为 ${levelArg}（下次派发立即生效）。`);
		return;
	}

	if (sub === "worktree" || sub === "wt") {
		const agentArg = rest[0] ?? "";
		const modeArg = (rest[1] ?? "").toLowerCase();
		if (!agentArg) {
			report(ctx, "用法：/subagent worktree <agentName> [on|off]", "warning");
			return;
		}
		const profiles = listAgentProfiles(hooks.agentDir, cwd);
		const matched = profiles.find((p) => p.name.toLowerCase() === agentArg.toLowerCase());
		const canonicalName = matched?.name ?? agentArg;
		if (!isValidAgentName(canonicalName)) {
			report(ctx, `非法的子代理名称：${canonicalName}`, "error");
			return;
		}
		const current = matched?.worktree ?? false;
		const next =
			modeArg === "on" || modeArg === "true"
				? true
				: modeArg === "off" || modeArg === "false"
					? false
					: !current;
		setAgentWorktreeEnabled(canonicalName, next, hooks.agentDir);
		report(ctx, `${canonicalName} Worktree 隔离已${next ? "开启" : "关闭"}（/reload 后生效）。`);
		return;
	}

	if (sub === "preview") {
		const arg = (rest[0] ?? "").toLowerCase();
		const cfg = hooks.getControlsConfig();
		let patch: Partial<SubagentControlsConfig>;
		if (arg === "off" || arg === "false") {
			patch = { livePreview: false };
		} else if (arg === "minimal" || arg === "compact") {
			patch = { livePreview: true, previewStyle: "minimal" };
		} else if (arg === "timeline" || arg === "card") {
			patch = { livePreview: true, previewStyle: "timeline" };
		} else if (arg === "dock-on") {
			patch = { dockBar: true };
		} else if (arg === "dock-off") {
			patch = { dockBar: false };
		} else if (arg === "on" || arg === "true") {
			patch = { livePreview: true };
		} else {
			patch = { livePreview: !cfg.livePreview };
		}
		const saved = saveControlsConfigPatch(patch, hooks.agentDir);
		hooks.setControlsConfig(saved);
		hooks.preview.refreshLiveUI();
		report(
			ctx,
			saved.livePreview
				? `子代理派发预览：已开启（${saved.previewStyle === "timeline" ? "无边框时间线" : "极简两行"}${saved.dockBar ? " + 上方单行" : ""}）`
				: "子代理派发预览：已关闭",
		);
		return;
	}

	if (sub === "runs" || sub === "list") {
		if (ctx.mode === "tui" && ctx.hasUI && typeof ctx.ui?.custom === "function") {
			await openSubagentSettingsPanel(ctx, hooks, { initialView: "runs" });
			return;
		}
		report(ctx, formatRunsText(hooks.preview.listSnapshots()));
		return;
	}

	if (sub === "runtime") {
		if (ctx.mode === "tui" && ctx.hasUI && typeof ctx.ui?.custom === "function") {
			await openSubagentSettingsPanel(ctx, hooks, { initialView: "runtime" });
			return;
		}
		report(ctx, formatSubagentStatusReport(ctx, hooks));
		return;
	}

	if (sub === "abort" || sub === "stop") {
		const target = rest[0] ?? "";
		const svc = getSubagentsService();
		if (!svc) {
			report(ctx, "未检测到运行中的 @gotgenes/pi-subagents 服务。", "warning");
			return;
		}
		if (!target) {
			report(ctx, "用法：/subagent abort <agentId | all>", "warning");
			return;
		}
		if (target.toLowerCase() === "all") {
			const active = svc.listAgents().filter((a) => a.status === "running" || a.status === "queued");
			let count = 0;
			for (const a of active) {
				if (svc.abort(a.id)) count += 1;
			}
			hooks.preview.refreshLiveUI();
			report(ctx, count > 0 ? `已中止 ${count} 个活跃子代理。` : "当前没有运行中或排队中的子代理。");
			return;
		}
		const match = svc
			.listAgents()
			.find((a) => a.id === target || a.id.startsWith(target));
		if (!match) {
			report(ctx, `未找到匹配的子代理 ID：${target}`, "warning");
			return;
		}
		const ok = svc.abort(match.id);
		hooks.preview.refreshLiveUI();
		report(
			ctx,
			ok ? `已中止子代理 ${match.type} (${match.id.slice(0, 8)})。` : `子代理 ${match.id.slice(0, 8)} 已结束或无法中止。`,
			ok ? "info" : "warning",
		);
		return;
	}

	if (sub === "reload") {
		hooks.reloadControlsConfig();
		hooks.preview.refreshLiveUI();
		report(ctx, "已重新加载子代理控制配置。");
		return;
	}

	report(
		ctx,
		"用法：/subagent [status | model | thinking | worktree | preview | runs | abort | runtime | reload]",
		"warning",
	);
}

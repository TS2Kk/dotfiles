import { isKeyRelease, matchesKey, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { execFile } from "node:child_process";
import { join } from "node:path";
import { promisify } from "node:util";
import { compact, getAgentDir, SettingsManager, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";

const run = promisify(execFile);
const flash = "rainyun/deepseek-v4.1-flash-1214";
const modes = { native: "Pi 原生", structured: "当前模型 · 结构化", deepseek: "Rainyun DeepSeek Flash · low" };
type Mode = keyof typeof modes;

// Never allow a project's settings to opt the user into another upstream.
function globalSettings(ctx: ExtensionContext) {
	return SettingsManager.create(ctx.cwd, getAgentDir(), { projectTrusted: false }).getGlobalSettings();
}
function summaryMode(ctx: ExtensionContext): Mode {
	const value = (globalSettings(ctx) as { mycfgContextSummary?: string }).mycfgContextSummary;
	return value === "deepseek" || value === "structured" ? value : "native";
}

async function sync(ctx: ExtensionContext, args: string[] = [], explicit = false) {
	try {
		const dir = getAgentDir();
		const { stdout, stderr } = await run("/usr/bin/python3", ["-I", join(dir, "context-sync.py"),
			"--agent-dir", dir, "--apply", ...args], { timeout: 10000 });
		if (stderr.trim()) ctx.ui.notify(`上下文配置有 ${stderr.trim().split("\n").length} 项警告，请运行 context-sync.py 预览`, "warning");
		if (stdout.includes("已更新")) ctx.ui.notify(args[0] === "--summary" ? "摘要设置已保存" : "上下文配置已同步，请重启 Pi 载入窗口和阈值", "info");
		else if (explicit || args.length) ctx.ui.notify("设置已是最新", "info");
	} catch (error) {
		const stderr = (error as { stderr?: string }).stderr ?? "";
		const reason = ["Pi 设置正在写入", "模型目录已变化", "模型窗口不可用", "触发比例应为", "JSON 无效"].find(s => stderr.includes(s));
		ctx.ui.notify(reason ? `上下文同步失败 · ${reason === "触发比例应为" ? "预算超出范围" : reason}` : "上下文同步失败，请检查配置和 context-sync.py", "warning");
	}
}

type Row = [label: string, value?: string, hint?: string];
const number = (n: number) => n.toLocaleString("en-US");
const modelName = (id: string) => id.split("/").at(-1) ?? id;

// Keep the editor mounted. Each child dialog returns to its caller on Esc.
async function panel(ctx: ExtensionContext, title: string, rows: Row[], options: {
	start?: number; info?: string[]; root?: boolean; numeric?: number;
} = {}) {
	return ctx.ui.custom<{ index: number; values: string[] } | undefined>((tui, theme, _, done) => {
		let index = Math.max(0, options.start ?? 0);
		const values = rows.map(row => row[1] ?? "");
		let replace = true;
		return {
			invalidate() {},
			handleInput(key) {
				if (isKeyRelease(key)) return;
				if (matchesKey(key, "escape") || matchesKey(key, "ctrl+c") || key === "q") return done(undefined);
				if (matchesKey(key, "up") || key === "k" || matchesKey(key, "shift+tab")) {
					index = (index + rows.length - 1) % rows.length;
					replace = true;
				} else if (matchesKey(key, "down") || key === "j" || matchesKey(key, "tab")) {
					index = (index + 1) % rows.length;
					replace = true;
				} else if (matchesKey(key, "enter")) {
					if (index >= (options.numeric ?? 0)) return done({ index, values });
					index++;
					replace = true;
				} else if (index < (options.numeric ?? 0)) {
					if (matchesKey(key, "backspace")) values[index] = values[index].slice(0, -1);
					else if (/^[0-9]$/.test(key)) values[index] = ((replace ? "" : values[index]) + key).slice(0, 9);
					else return;
					replace = false;
				}
				tui.requestRender();
			},
			render(width) {
				const inner = Math.max(1, width - 6);
				const border = (s: string) => theme.fg("border", s);
				const line = (s: string) => {
					const body = truncateToWidth(s, inner, "…");
					return border("│") + "  " + body + " ".repeat(inner - visibleWidth(body) + 2) + border("│");
				};
				const edge = (l: string, r: string) => border(l + "─".repeat(Math.max(0, width - 2)) + r);
				const info = (options.info ?? []).flatMap(s => wrapTextWithAnsi(s, inner));
				const count = Math.max(1, Math.min(rows.length, tui.terminal.rows - info.length - 10));
				const first = Math.max(0, Math.min(index - Math.floor(count / 2), rows.length - count));
				const lines = [edge("╭","╮"), line(theme.bold(theme.fg("accent", title))),
					...info.map(s => line(theme.fg("muted", s))), line("")];
				for (let i = first; i < first + count; i++) {
					const active = index === i;
					const label = (active ? "› " : "  ") + rows[i][0];
					const value = truncateToWidth(values[i], Math.max(0, inner - visibleWidth(label) - 1), "…");
					const gap = " ".repeat(Math.max(1, inner - visibleWidth(label) - visibleWidth(value)));
					lines.push(line((active ? theme.bold(theme.fg("accent", label)) : label) + gap +
						theme.fg(active ? "accent" : "muted", value)));
				}
				lines.push(line(""), line(theme.fg("muted", rows[index][2] ?? "")),
					line(theme.fg("dim", "↑↓ 选择   Enter 确认   Esc " + (options.root ? "关闭" : "返回"))), edge("╰","╯"));
				return lines.map(s => truncateToWidth(s, width));
			},
		};
	}, { overlay: true, overlayOptions: { width: 64, margin: 1, anchor: "center" } });
}

function usageLines(pi: ExtensionAPI, ctx: ExtensionContext, global: ReturnType<typeof globalSettings>) {
	const model = ctx.model;
	if (!model) return ["尚未选择对话模型"];
	const cfg = pi.getSettings().compaction;
	const entry = cfg?.modelOverrides?.[model.provider + "/" + model.id];
	const window = model.contextWindow;
	const limit = window - (entry?.reserveTokens ?? cfg?.reserveTokens ?? 16384);
	const used = ctx.getContextUsage()?.tokens;
	const usage = (used == null ? "待计量" : number(used)) + " / " + number(window);
	const lines = [usage + (cfg?.enabled === false ? "   自动压缩已关" : "   触发点 " + number(limit))];
	const saved = global.compaction;
	const preset = saved?.modelOverrides?.[model.provider + "/" + model.id];
	if ((preset?.reserveTokens ?? saved?.reserveTokens ?? 16384) !== window - limit ||
		(preset?.keepRecentTokens ?? saved?.keepRecentTokens ?? 20000) !== (entry?.keepRecentTokens ?? cfg?.keepRecentTokens ?? 20000) ||
		(saved?.enabled ?? true) !== (cfg?.enabled ?? true) ||
		(global.notices?.compactionCosts ?? false) !== (pi.getSettings().notices?.compactionCosts ?? false)) {
		lines.push("当前值与全局设置不同 · 请重启或检查项目覆盖");
	}
	return lines;
}

async function chooseModel(pi: ExtensionAPI, ctx: ExtensionContext) {
	const models = ctx.scopedModels?.length ? ctx.scopedModels.map(s => s.model) : ctx.modelRegistry.getAvailable();
	if (!models.length) return ctx.ui.notify("没有可用模型", "warning");
	const start = models.findIndex(m => m.id === ctx.model?.id && m.provider === ctx.model?.provider);
	const pick = await panel(ctx, "对话模型", models.map((m, i) =>
		[(i === start ? "✓ " : "") + (models.some(other => other.id === m.id && other.provider !== m.provider) ? m.provider + "/" : "") + m.id, number(m.contextWindow), m.provider + " · 切换对话模型会改变上下文窗口"]), { start });
	if (!pick || pick.index === start) return;
	try {
		if (!await pi.setModel(models[pick.index])) ctx.ui.notify("模型切换失败，请检查可用性", "warning");
	} catch { ctx.ui.notify("无法切换对话模型", "warning"); }
}

async function chooseSummary(ctx: ExtensionContext) {
	const keys = Object.keys(modes) as Mode[];
	let start = keys.indexOf(summaryMode(ctx));
	for (;;) {
		const pick = await panel(ctx, "压缩模型", [
			["跟随对话模型", "Pi 原生", "沿用当前模型和思考强度"],
			["跟随对话模型", "结构化", "保留结论、验证结果与待办事项"],
			["DeepSeek V4.1 Flash", "Rainyun · low", "通过 Magpie 请求 Rainyun，失败回退原生压缩"],
		], { start, info: ["全局生效 · 不改变对话模型和长期记忆"] });
		if (!pick) return;
		start = pick.index;
		const mode = keys[start];
		if (mode === summaryMode(ctx)) return;
		if (mode === "deepseek") {
			const consent = await panel(ctx, "允许发送到 Rainyun？", [["返回"], ["允许并设为全局压缩模型"]], {
				info: ["所有使用该扩展的会话将通过 Magpie 发送", "待压缩的历史消息、工具输出和旧摘要。"],
			});
			if (consent?.index !== 1) continue;
		}
		await sync(ctx, ["--summary", mode]);
		return;
	}
}

const instructions = "保留目标、约束、用户决策、关键文件与行号、验证结果、未决问题及下一步。区分 [observed]、[inferred]、[unverified] 和 [refuted]，不要把假设写成事实。避免记录敏感值。";

async function showHistory(ctx: ExtensionContext, last: string) {
	const records = ctx.sessionManager.getBranch().filter(e => e.type === "compaction");
	const lines = records.slice(-5).map(e => {
		const cost = e.usage?.cost?.total;
		return `${e.tokensBefore.toLocaleString()} → 摘要请求 ${e.usage?.totalTokens?.toLocaleString() ?? "?"} tokens${typeof cost === "number" ? ` · $${cost.toFixed(4)}` : ""}`;
	});
	await panel(ctx, "压缩记录 · " + records.length + " 次", [["返回"]], {
		info: [...(lines.length ? lines : ["当前分支暂无压缩记录"]), last].filter(Boolean),
	});
}

export default function contextSettings(pi: ExtensionAPI) {
	let last = "";
	let started = 0;
	let route = "";
	let waitingForUsage = false;
	function publish(ctx: ExtensionContext) {
		if (ctx.mode !== "tui") return;
		const model = ctx.model;
		const usage = ctx.getContextUsage();
		const cfg = pi.getSettings().compaction;
		let label = "";
		if (model && usage?.contextWindow) {
			const reserve = cfg?.modelOverrides?.[`${model.provider}/${model.id}`]?.reserveTokens ?? cfg?.reserveTokens ?? 16384;
			const limit = usage.contextWindow - reserve;
			const left = usage.tokens == null ? "…" : `${Math.floor(Math.max(0, limit - usage.tokens) / 1000)}k`;
			label = cfg?.enabled === false ? "Compact off" : `Compact ${Math.round(100 * limit / usage.contextWindow)}% · ${left} left`;
			if (waitingForUsage && usage.tokens != null) {
				last += ` · 下轮上下文 ${usage.tokens.toLocaleString()}`;
				waitingForUsage = false;
			}
		}
		pi.events.emit("mycfg:context", label);
	}
	pi.on("turn_end", (_, ctx) => publish(ctx));
	pi.on("model_select", (_, ctx) => publish(ctx));
	pi.on("session_switch", (_, ctx) => { last = ""; waitingForUsage = false; publish(ctx); });
	pi.on("session_tree", (_, ctx) => { last = ""; waitingForUsage = false; publish(ctx); });
	pi.on("session_compact", (event, ctx) => {
		last = `${event.fromExtension ? route : `Pi · ${ctx.model?.id ?? "?"}`} · ${((Date.now() - started) / 1000).toFixed(1)}s`;
		waitingForUsage = true;
		publish(ctx);
	});
	pi.on("session_before_compact", async (event, ctx) => {
		started = Date.now();
		route = "";
		const { signal, preparation } = event;
		if (signal.aborted) return { cancel: true };
		try {
			const mode = summaryMode(ctx);
			// Pi skips details on hook-generated entries when collecting cumulative file lists.
			const previous = event.branchEntries.findLast(e => e.type === "compaction");
			if (previous?.fromHook) {
				const data = previous.details as { mycfg?: boolean; readFiles?: string[]; modifiedFiles?: string[] } | undefined;
				if (data?.mycfg) {
					for (const name of data.readFiles ?? []) preparation.fileOps.read.add(name);
					for (const name of data.modifiedFiles ?? []) preparation.fileOps.edited.add(name);
				}
			}
			if (mode === "native") return;
			const model = mode === "deepseek" ? ctx.modelRegistry.find("magpie", flash) : ctx.model;
			if (!model) throw new Error("unavailable");
			route = `${model.provider}/${model.id}`;
			const result = await compact(preparation, model, undefined, undefined,
				[instructions, event.customInstructions].filter(Boolean).join("\n"),
				AbortSignal.any([signal, AbortSignal.timeout(120000)]), mode === "deepseek" ? "low" : ctx.thinkingLevel,
				async (m, context, options) => {
					const stream = ctx.modelRegistry.streamSimple(m, context, options);
					const response = await stream.result();
					if (response.stopReason !== "stop" || !response.content.some(b => b.type === "text" && b.text.trim())) {
						throw new Error("incomplete summary");
					}
					return stream;
				});
			if (signal.aborted) return { cancel: true };
			if (!result.summary.trim()) throw new Error("empty");
			return { compaction: { ...result, details: { ...result.details as object, mycfg: true } } };
		} catch {
			if (signal.aborted) return { cancel: true };
			if (ctx.hasUI) ctx.ui.notify("自定义摘要失败，回退 Pi 原生压缩", "warning");
		}
	});
	pi.on("session_start", async (_, ctx) => {
		if (ctx.mode === "tui" && ctx.model?.provider === "magpie") await sync(ctx);
		publish(ctx);
	});
	pi.registerCommand("ctx", {
		description: "上下文使用量、压缩预算、摘要模型与成本提示",
		async handler(_, ctx) {
			let start = 0;
			for (;;) {
				const global = globalSettings(ctx);
				const model = ctx.model;
				const id = model ? model.provider + "/" + model.id : "";
				const cfg = global.compaction;
				const entry = cfg?.modelOverrides?.[id];
				const window = model?.contextWindow ?? 0;
				const percent = window ? Math.round(100 * (1 - (entry?.reserveTokens ?? cfg?.reserveTokens ?? 16384) / window)) : 0;
				const keep = entry?.keepRecentTokens ?? cfg?.keepRecentTokens ?? 20000;
				const mode = summaryMode(ctx);
				const choice = await panel(ctx, "上下文", [
					["对话模型", model ? modelName(model.id) : "未选择", "切换当前会话模型 · 完整列表见 /model"],
					["压缩模型", mode === "deepseek" ? "DeepSeek Flash" : mode === "native" ? "跟随对话" : "跟随对话 · 结构化", "仅影响会话摘要 · 全局生效"],
					["自动压缩", cfg?.enabled === false ? "关" : "开", "全局开关 · 重启生效，项目设置优先"],
					["压缩预算", window ? percent + "%  /  " + number(keep) : "—", "触发比例 / 近期保留 tokens · 重启生效"],
					["成本提示", global.notices?.compactionCosts ? "开" : "关", "显示压缩及分支摘要费用 · 重启生效"],
					["压缩记录", "›", "查看本分支最近五次压缩"],
					["同步模型目录", "›", "按 Magpie 本地目录更新预算，保留手动设置"],
				], { start, root: true, info: usageLines(pi, ctx, global) });
				if (!choice) return;
				start = choice.index;
				if (start === 0) await chooseModel(pi, ctx);
				if (start === 1) await chooseSummary(ctx);
				if (start === 2) await sync(ctx, ["--auto", cfg?.enabled === false ? "on" : "off"]);
				if (start === 4) await sync(ctx, ["--costs", global.notices?.compactionCosts ? "off" : "on"]);
				if (start === 5) await showHistory(ctx, last);
				if (start === 6) await sync(ctx, [], true);
				if (start !== 3) continue;
				if (model?.provider !== "magpie") {
					ctx.ui.notify("仅支持 Magpie 目录中的模型", "warning");
					continue;
				}
				const args = ["--model", id];
				let hint = "直接输入数字，Enter 切换到下一项";
				let fields = [String(percent), String(keep)];
				let field = 0;
				for (;;) {
					const budget = await panel(ctx, "压缩预算", [
						["触发比例 (%)", fields[0], hint], ["近期保留 (tokens)", fields[1], hint],
						["保存", "", "全局模型预算 · 重启生效"],
						["恢复默认", "", "移除手动覆盖，恢复分档策略"],
					], { start: field, numeric: 2, info: [model.id + " · " + number(window)] });
					if (!budget) break;
					fields = budget.values.slice(0, 2);
					if (budget.index === 3) {
						const pick = await panel(ctx, "恢复默认预算？", [["返回"], ["移除手动覆盖"]], { info: [model.id] });
						if (pick?.index !== 1) { field = 3; continue; }
						await sync(ctx, [...args, "--reset"]);
						break;
					}
					const [p, k] = fields.map(Number);
					if (!fields.every(v => /^\d+$/.test(v)) || p < 10 || p > 95 || k > Math.floor((window - Math.round(window * (100 - p) / 100)) / 2)) {
						field = !fields[0] || p < 10 || p > 95 ? 0 : 1;
						hint = "比例 10–95，保留量不得超过触发点一半";
						continue;
					}
					await sync(ctx, [...args, "--budget", ...fields]);
					break;
				}
			}
		},
	});
}

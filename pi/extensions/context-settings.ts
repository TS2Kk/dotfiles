import {
	collectModelOptions, decodeInputKey, isKeyReleaseSeq, padToWidth, renderBottomPanel,
	resolveEffectiveThinkingLevel, truncateToWidth, visibleWidth, wrapPlainText,
	type BottomPanelHit, type BottomPanelRow,
} from "./shared/bottom-panel.ts";
import { execFile } from "node:child_process";
import { join } from "node:path";
import { promisify } from "node:util";
import { compact, getAgentDir, SettingsManager, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";

const run = promisify(execFile);
const legacyFlash = "magpie/rainyun/deepseek-v4.1-flash-1214";

// Never allow a project's settings to opt the user into another upstream.
function globalSettings(ctx: ExtensionContext) {
	return SettingsManager.create(ctx.cwd, getAgentDir(), { projectTrusted: false }).getGlobalSettings();
}
function summaryMode(ctx: ExtensionContext): string {
	const value = (globalSettings(ctx) as { mycfgContextSummary?: string }).mycfgContextSummary;
	if (value === "deepseek") return legacyFlash;
	return typeof value === "string" && (value === "structured" || /^[^/\s]+\/\S+$/.test(value)) ? value : "native";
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

async function panel(ctx: ExtensionContext, title: string, rows: Row[], options: {
	start?: number; info?: string[]; root?: boolean; numeric?: number;
	picker?: { current: number; query: string };
} = {}) {
	return ctx.ui.custom<{ index: number; values: string[]; query: string } | undefined>((tui, theme, _, done) => {
		let index = Math.max(0, options.start ?? 0);
		const values = rows.map(row => row[1] ?? "");
		let replace = true;
		let searching = false;
		let query = options.picker?.query ?? "";
		let hits: BottomPanelHit[] = [];
		const filtered = () => rows.map((_, i) => i).filter(i => !query ||
			query.toLowerCase().trim().split(/\s+/).every(term => rows[i][0].toLowerCase().includes(term)));
		const select = (i: number) => {
			if (i < (options.numeric ?? 0)) {
				index = i;
				replace = true;
				tui.requestRender();
			} else done({ index: i, values, query });
		};
		return {
			invalidate() {},
			handleMouse(event) {
				if (event.type !== "click" || event.button !== "left") return;
				const hit = hits.find(h => h.y === event.y);
				if (hit) { hit.action(); return { handled: true }; }
			},
			handleInput(data) {
				if (isKeyReleaseSeq(data)) return;
				const key = decodeInputKey(data);
				const ch = key.kind === "char" ? key.char : "";
				const list = filtered();
				const move = (step: number) => {
					if (list.length) index = list[(list.indexOf(index) + step + list.length) % list.length];
					replace = true;
				};
				if (key.kind === "ctrl+c") return done(undefined);
				if (key.kind === "up" || key.kind === "ctrl+k" || data === "\x1b[Z") move(-1);
				else if (key.kind === "down" || key.kind === "ctrl+j" || data === "\t") move(1);
				else if (key.kind === "enter") {
					if (index < (options.numeric ?? 0)) move(1);
					else if (list.includes(index)) return select(index);
				} else if (searching) {
					if (key.kind === "escape") searching = false;
					else {
						if (key.kind === "backspace") query = query.slice(0, -1);
						else if (ch || key.kind === "space") query += ch || " ";
						else return;
						index = filtered()[0] ?? -1;
					}
				} else if (key.kind === "escape" || ch === "q" || ch === "Q" ||
					(!options.root && (key.kind === "left" || ch === "h"))) return done(undefined);
				else if (options.picker && ch === "/") searching = true;
				else if (ch === "k") move(-1);
				else if (ch === "j") move(1);
				else if (key.kind === "right" || ch === "l" || key.kind === "space" ||
					(options.root && (index === 1 || index === 3) && (key.kind === "left" || ch === "h"))) {
					if (list.includes(index)) return select(index);
				} else if (index >= 0 && index < (options.numeric ?? 0)) {
					if (key.kind === "backspace") values[index] = values[index].slice(0, -1);
					else if (/^[0-9]$/.test(ch)) values[index] = ((replace ? "" : values[index]) + ch).slice(0, 9);
					else return;
					replace = false;
				}
				tui.requestRender();
			},
			render(width) {
				const body: BottomPanelRow[] = [];
				const list = filtered();
				const position = list.indexOf(index);
				const badge = options.picker ? "[" + (position + 1) + "/" + list.length + "]" : "";
				if (options.picker) {
					body.push({ line: "  " + theme.fg(searching ? "accent" : "dim", "/ " +
						(query || (searching ? "输入筛选模型…" : "搜索模型")) + (searching ? "▏" : "")) });
					if (!list.length) body.push({ line: theme.fg("dim", "  无匹配模型") });
				}
				for (const info of options.info ?? []) {
					for (const line of wrapPlainText(info, Math.max(1, width - 4))) body.push({ line: theme.fg("muted", "  " + line) });
				}
				const count = Math.max(1, Math.min(10, (tui.terminal.rows || 24) - body.length - 8));
				const first = Math.max(0, Math.min(position - Math.floor(count / 2), list.length - count));
				for (const i of list.slice(first, first + count)) {
					const active = index === i;
					const current = options.picker?.current === i;
					const cursor = active ? theme.fg("accent", "❯") : current ? theme.fg("success", "●") : " ";
					const value = values[i];
					const available = Math.max(0, Math.min(width, 92) - 6);
					const hint = options.picker ? truncateToWidth(value, Math.min(26, Math.floor(available / 3))) : value;
					const col = options.picker ? available - visibleWidth(hint) - 1 : Math.min(14, Math.floor(available * 0.6));
					const label = padToWidth(rows[i][0], col);
					const styled = active ? theme.bold(theme.fg("text", label)) : theme.fg(current ? "success" : options.picker ? "text" : "muted", label);
					const color = value === "开" ? "success" : value === "关" || (options.picker && !value.startsWith("★")) ? "dim" : "accent";
					body.push({ line: "  " + cursor + " " + styled + " " + theme.fg(color, hint), onClick: () => select(i) });
				}
				if (!options.picker && rows[index]?.[2]) body.push({ line: "  " + theme.fg("dim", rows[index][2]!) });
				const footer = searching ? "输入筛选 · ↑↓ 移动 · Enter 确认 · Esc 退出搜索"
					: options.picker ? "↑↓/jk 移动 · / 搜索 · Enter 选择 · Esc/h 返回"
					: options.root ? "↑↓/jk 移动 · Enter/←→ 切换 · Esc/q 关闭" : "↑↓/jk 移动 · Enter 确认 · Esc/h 返回";
				const rendered = renderBottomPanel(width, theme, title, theme.fg("dim", badge), body, theme.fg("dim", footer));
				hits = rendered.hits;
				return rendered.lines;
			},
		};
	});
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

async function chooseSummary(ctx: ExtensionContext) {
	const models = collectModelOptions(ctx);
	const rows: Row[] = [
		["跟随主会话", "Pi 原生"], ["跟随主会话 · 结构化", "当前思考强度"],
		...models.slice(1).map((m): Row => {
			const split = m.spec.indexOf("/");
			const model = ctx.modelRegistry.find(m.spec.slice(0, split), m.spec.slice(split + 1));
			const window = model?.contextWindow ? Math.round(model.contextWindow / 1000) + "k · " : "";
			return [m.label, (m.isScoped ? "★ " : "") + window + resolveEffectiveThinkingLevel(model, "low")];
		}),
	];
	const specs = ["native", "structured", ...models.slice(1).map(m => m.spec)];
	const current = specs.indexOf(summaryMode(ctx));
	let start = Math.max(0, current);
	let query = "";
	for (;;) {
		const pick = await panel(ctx, "选择压缩模型", rows, { start, picker: { current, query } });
		if (!pick || pick.index === current) return;
		start = pick.index;
		query = pick.query;
		const spec = specs[start];
		if (start >= 2) {
			const consent = await panel(ctx, "确认全局压缩模型", [["返回"], ["确认使用"]], {
				info: [spec, "所有会话的待压缩历史、工具输出和旧摘要会发送给该模型，可能跨上游。失败时回退主会话模型。"],
			});
			if (consent?.index !== 1) continue;
		}
		await sync(ctx, ["--summary", spec]);
		return;
	}
}

const instructions = [
	"仅输出纯文本摘要，不要调用任何工具。",
	"按以下 4 块精简结构组织，保留后续无缝续作所需的最小高密度状态：",
	"1. 目标与约束：用户的原始目标、已确认的方案决策、硬边界与范围限制。",
	"2. 已验证进展与关键文件：精确文件路径/符号/行号、已完成的改动，以及实际执行过的命令与 [observed] 通过/失败结果。",
	"3. 已证伪方向与避坑：明确标注 [refuted] 的错误假设或死路及原因，防止压缩后重复踩坑。",
	"4. 未决事项与下一步：待完成项、当前阻塞、[unverified] 假设及紧接着要执行的最小动作。",
	"严格区分 [observed]、[inferred]、[unverified] 与 [refuted]，绝不把推测写成事实；丢弃冗长原始日志与已过期的中间尝试；严禁记录任何凭据、Token、密钥或敏感环境变量值。",
].join("\n");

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
			const slash = mode.indexOf("/");
			const model = slash < 0 ? ctx.model : ctx.modelRegistry.find(mode.slice(0, slash), mode.slice(slash + 1));
			if (!model) throw new Error("unavailable");
			route = `${model.provider}/${model.id}`;
			const result = await compact(preparation, model, undefined, undefined,
				[instructions, event.customInstructions].filter(Boolean).join("\n"),
				AbortSignal.any([signal, AbortSignal.timeout(120000)]), slash < 0 ? ctx.thinkingLevel : resolveEffectiveThinkingLevel(model, "low"),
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
				const magpie = model?.provider === "magpie";
				const choice = await panel(ctx, "上下文", [
					["压缩模型", mode === "native" ? "跟随主会话" : mode === "structured" ? "跟随主会话 · 结构化" : mode,
						"仅用于全局会话摘要 · 指定模型优先使用 low，失败回退原生压缩"],
					["自动压缩", cfg?.enabled === false ? "关" : "开", "全局开关 · 重启生效，项目设置优先"],
					["压缩预算", window ? percent + "%  /  " + number(keep) : "—", "触发比例 / 近期保留 tokens · 重启生效"],
					["成本提示", global.notices?.compactionCosts ? "开" : "关", "显示压缩及分支摘要费用 · 重启生效"],
					["压缩记录", "›", "查看本分支最近五次压缩"],
					...(magpie ? [["同步模型目录", "›", "按 Magpie 本地目录更新预算，保留手动设置"] as Row] : []),
				], { start, root: true, info: usageLines(pi, ctx, global) });
				if (!choice) return;
				start = choice.index;
				if (start === 0) await chooseSummary(ctx);
				if (start === 1) await sync(ctx, ["--auto", cfg?.enabled === false ? "on" : "off"]);
				if (start === 3) await sync(ctx, ["--costs", global.notices?.compactionCosts ? "off" : "on"]);
				if (start === 4) await showHistory(ctx, last);
				if (start === 5) await sync(ctx, [], true);
				if (start !== 2) continue;
				if (!model || !Number.isSafeInteger(window) || window < 2) {
					ctx.ui.notify(model ? "模型窗口不可用" : "尚未选择对话模型", "warning");
					continue;
				}
				const args = ["--model", id];
				if (!magpie) args.push("--window", String(window));
				let hint = "直接输入数字，Enter 切换到下一项";
				let fields = [String(percent), String(keep)];
				let field = 0;
				for (;;) {
					const budget = await panel(ctx, "压缩预算", [
						["触发比例 (%)", fields[0], hint], ["近期保留 (tokens)", fields[1], hint],
						["保存", "", "全局模型预算 · 重启生效"],
						["恢复默认", "", magpie ? "移除手动覆盖，恢复分档策略" : "移除当前模型覆盖，跟随 Pi 全局预算"],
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

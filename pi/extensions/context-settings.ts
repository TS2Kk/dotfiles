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

function describe(pi: ExtensionAPI, ctx: ExtensionContext) {
	const model = ctx.model;
	if (!model) return "未选择模型";
	const id = `${model.provider}/${model.id}`;
	const cfg = pi.getSettings().compaction;
	const entry = cfg?.modelOverrides?.[id];
	const window = model.contextWindow;
	const threshold = window - (entry?.reserveTokens ?? cfg?.reserveTokens ?? 16384);
	const keep = entry?.keepRecentTokens ?? cfg?.keepRecentTokens ?? 20000;
	const used = ctx.getContextUsage()?.tokens;
	const remaining = used == null ? "待计量" : `距压缩 ${Math.max(0, threshold - used).toLocaleString()}`;
	return `${id} · ${used?.toLocaleString() ?? "?"} / ${window.toLocaleString()}\n` +
		`${cfg?.enabled === false ? "自动压缩关闭" : `${remaining} · 超过 ${threshold.toLocaleString()} (${(100 * threshold / window).toFixed(1)}%)`} · 保留 ${keep.toLocaleString()}`;
}

const instructions = "保留目标、约束、用户决策、关键文件与行号、验证结果、未决问题及下一步。区分 [observed]、[inferred]、[unverified] 和 [refuted]，不要把假设写成事实。避免记录敏感值。";

function showHistory(ctx: ExtensionContext, last: string) {
	const records = ctx.sessionManager.getBranch().filter(e => e.type === "compaction");
	const lines = records.slice(-5).map(e => {
		const cost = e.usage?.cost?.total;
		return `${e.tokensBefore.toLocaleString()} → 摘要请求 ${e.usage?.totalTokens?.toLocaleString() ?? "?"} tokens${typeof cost === "number" ? ` · $${cost.toFixed(4)}` : ""}`;
	});
	ctx.ui.notify([`当前分支压缩 ${records.length} 次 · 最近 5 条`, ...lines, last].filter(Boolean).join("\n"), "info");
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
			const global = globalSettings(ctx);
			const options = ["查看压缩记录", `自动压缩 · ${global.compaction?.enabled === false ? "关" : "开"}`,
				"调整当前模型的触发比例和保留量", "恢复当前模型的分档策略", `摘要 · ${modes[summaryMode(ctx)]}`,
				`压缩成本提示 · ${global.notices?.compactionCosts ? "开" : "关"}`, "同步 Magpie 模型目录"];
			const choice = await ctx.ui.select(`${describe(pi, ctx)}\n全局设置 · 项目覆盖优先，预算更改需重启`, options);
			if (!choice) return;
			const index = options.indexOf(choice);
			if (index === 0) return showHistory(ctx, last);
			if (index === 1) return sync(ctx, ["--auto", global.compaction?.enabled === false ? "on" : "off"]);
			if (index === 5) return sync(ctx, ["--costs", global.notices?.compactionCosts ? "off" : "on"]);
			if (index === 6) return sync(ctx, [], true);
			if (index === 4) {
				const selected = await ctx.ui.select("全局会话摘要 · 不影响分支和长期记忆", Object.values(modes));
				const mode = Object.keys(modes).find(k => modes[k as Mode] === selected);
				if (!mode) return;
				if (mode === "deepseek" && !await ctx.ui.confirm("允许跨上游摘要？", "所有加载此扩展的会话将经 Magpie 向 Rainyun DeepSeek 发送待压缩历史、工具输出和旧摘要。失败时回退当前模型。")) return;
				return sync(ctx, ["--summary", mode]);
			}
			if (ctx.model?.provider !== "magpie") return ctx.ui.notify("仅支持 Magpie 目录中的模型", "warning");
			const model = ["--model", `magpie/${ctx.model.id}`];
			if (index === 3) {
				if (await ctx.ui.confirm("恢复分档策略？", "此模型的全局手动覆盖将被替换。")) await sync(ctx, [...model, "--reset"]);
				return;
			}
			const input = await ctx.ui.input("触发百分比和保留 tokens，用空格分隔", "55 60000");
			if (!input) return;
			const parts = input.trim().split(/\s+/);
			const [percent, keep] = parts.map(Number);
			if (parts.length !== 2 || !parts.every(p => /^\d+$/.test(p)) || percent < 10 || percent > 95 || keep > Math.floor((ctx.model.contextWindow - Math.round(ctx.model.contextWindow * (100 - percent) / 100)) / 2)) {
				return ctx.ui.notify("比例须为 10–95 的整数，保留量不超过触发点的一半", "warning");
			}
			await sync(ctx, [...model, "--budget", ...parts]);
		},
	});
}

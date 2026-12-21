import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { getGlobalGuardianConfigPath, getGlobalGuardianPolicyPath, saveGlobalGuardianPatch } from "./config.ts";
import { evaluateExecPolicy, formatPattern } from "./execpolicy.ts";
import type { GuardianEngine } from "./engine.ts";
import type { ReviewerMode } from "./types.ts";

export interface GuardianCommandHooks {
	engine: GuardianEngine;
	agentDir: string;
	reloadConfig: (ctx: ExtensionCommandContext) => void;
	refreshStatus: (ctx: ExtensionCommandContext) => void;
}

function formatStatusReport(engine: GuardianEngine, ctx: ExtensionCommandContext, agentDir: string): string {
	const cfg = engine.getConfig();
	const stats = engine.getStats();
	const resolvedModel = engine.resolveReviewModel(ctx);
	const modelText =
		cfg.provider && cfg.model
			? `${cfg.provider}/${cfg.model}${resolvedModel ? "" : " (未找到，回退会话模型)"}`
			: `跟随主会话模型 (${resolvedModel ? `${resolvedModel.provider}/${resolvedModel.id}` : "未选定"})`;
	const breakerMs = engine.breakerRemainingMs();
	const lines = [
		`Codex Guardian 状态:`,
		`  reviewer: ${cfg.reviewer} (${cfg.reviewer === "auto" ? "严格 Auto-Review，不弹窗" : "人工确认模式"})`,
		`  profile: ${cfg.profile} | maxAutoApproveRisk: ${cfg.maxAutoApproveRisk} | minAuth(medium): ${cfg.minAuthorizationForMedium}`,
		`  reviewModel: ${modelText}`,
		`  execpolicy rules: ${cfg.rules.length} 条 | timeout: ${cfg.timeoutMs}ms`,
		`  session stats: ✓allow=${stats.allowed} ⛨net=${stats.allowedNet} ✗deny=${stats.denied} ?user=${stats.deferred} (policy=${stats.execpolicyHits}, llm=${stats.llmReviews})`,
	];
	if (breakerMs > 0) {
		lines.push(`  circuit-breaker: OPEN (${Math.ceil(breakerMs / 1000)}s remaining)`);
	}
	if (stats.lastDecision) {
		const last = stats.lastDecision;
		lines.push(
			`  last: [${last.outcome} · ${last.riskLevel}/${last.riskScore} · ${last.decisionSource}] ${last.value}`,
		);
	}
	lines.push(`  policy: ${getGlobalGuardianPolicyPath(agentDir)}`);
	lines.push(`  config: ${getGlobalGuardianConfigPath(agentDir)}`);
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
		lines.push(
			`  ${time} [${entry.outcome} · ${entry.riskLevel}/${entry.riskScore} · ${entry.decisionSource}] ${entry.surface}: ${entry.value} — ${entry.rationale}`,
		);
	}
	return lines.join("\n");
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
			mode === "auto"
				? "Codex Guardian 已切换为 auto（严格自动审批，不弹窗）。"
				: "Codex Guardian 已切换为 user（人工确认模式）。",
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
		ctx.ui.notify("已重新加载 codex-guardian.json。", "info");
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
		ctx.ui.notify(`已将 Guardian 自动放行最高风险阈值设为 ${tail}。`, "info");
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
				`execpolicy 未命中静态规则 -> 将进入 ${cfg.reviewer === "auto" ? "Guardian LLM 审查" : "人工确认"}。`,
				"info",
			);
			return;
		}
		ctx.ui.notify(
			`execpolicy 命中 [${hit.decision}] 规则 \`${formatPattern(hit.rule.pattern)}\`（单元：${hit.matchedUnit}）— ${hit.reason}`,
			hit.decision === "deny" ? "warning" : "info",
		);
		return;
	}

	if (sub === "model") {
		let spec = tail;
		if (!spec && ctx.hasUI) {
			const available = ctx.modelRegistry.getAvailable();
			const options = [
				"chat — 跟随主会话模型",
				...available.map((m) => `${m.provider}/${m.id}`),
			];
			const picked = await ctx.ui.select("选择 Codex Guardian 审查模型", options);
			if (!picked) return;
			spec = picked.startsWith("chat ") ? "chat" : picked;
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
			ctx.ui.notify("Guardian 审查模型已设为跟随主会话模型。", "info");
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
		ctx.ui.notify(`Guardian 审查模型已切换为 ${provider}/${model}。`, "info");
		return;
	}

	// Interactive menu when called with no arguments in TUI
	if (!sub && ctx.hasUI) {
		const cfg = engine.getConfig();
		const picked = await ctx.ui.select(
			`Codex Guardian (current: ${cfg.reviewer}, risk<=${cfg.maxAutoApproveRisk})`,
			[
				"auto — 启用严格 Codex 自动审批（低/中风险放行，高风险/异常拒绝不弹窗）",
				"user — 切换回人工确认模式",
				"model — 切换 Guardian 审查模型",
				"status — 查看状态与统计",
				"log — 查看本会话最近审批记录",
				"reload — 重新加载 codex-guardian.json",
			],
		);
		if (!picked) return;
		if (picked.startsWith("auto ")) {
			switchMode("auto");
		} else if (picked.startsWith("user ")) {
			switchMode("user");
		} else if (picked.startsWith("model ")) {
			await handleGuardianCommand("model", ctx, hooks);
		} else if (picked.startsWith("status ")) {
			ctx.ui.notify(formatStatusReport(engine, ctx, agentDir), "info");
		} else if (picked.startsWith("log ")) {
			ctx.ui.notify(formatRecentLog(engine), "info");
		} else if (picked.startsWith("reload ")) {
			hooks.reloadConfig(ctx);
			hooks.refreshStatus(ctx);
			ctx.ui.notify("已重新加载 codex-guardian.json。", "info");
		}
		return;
	}

	ctx.ui.notify(
		"用法：/guardian [auto | user | status | model <provider/id|chat> | risk <low|medium> | check <cmd> | log | reload]",
		"info",
	);
}

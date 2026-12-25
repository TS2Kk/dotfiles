import type { ExtensionCommandContext, Theme } from "@earendil-works/pi-coding-agent";
import type { TUI } from "@earendil-works/pi-tui";
import { loadMemoryConfig, saveGlobalMemoryPatch } from "../dual-memory/config.ts";
import { loadControlsConfig, saveControlsConfigPatch } from "../subagent-controls/config.ts";
import {
	collectModelOptions, getModelSupportedThinkingLevels, resolveEffectiveThinkingLevel,
	padToWidth, type BottomPanelRow, type DecodedKey, type ModelOption, type PanelThinkingLevel,
} from "./bottom-panel.ts";

export const modelMenuRow = {
	id: "models", label: "模型选择", value: "配置模型与思考深度 ▸", valueColor: "accent",
	description: "分别设置记忆整理、标题总结和对话预测的模型与思考深度",
} as const;

type Role = "memory" | "title" | "prediction";
type Selection = { role: Role; label: string; spec?: string; effort: PanelThinkingLevel };

export function createModelMenu(ctx: ExtensionCommandContext, tui: TUI, theme: Theme, agentDir: string,
	changed: () => void, close: () => void) {
	const memory = loadMemoryConfig(agentDir);
	const controls = loadControlsConfig(agentDir);
	const rows: Selection[] = [
		{ role: "memory", label: "记忆整理", spec: memory.provider && memory.model ? `${memory.provider}/${memory.model}` : undefined, effort: memory.thinkingLevel },
		{ role: "title", label: "标题总结", spec: memory.titleModel, effort: memory.titleThinking },
		{ role: "prediction", label: "对话预测", spec: controls.predictionModel, effort: controls.predictionThinking },
	];
	let row = 0, index = 0;
	let choices: ModelOption[] | undefined;
	let searching = false, query = "", error = "";
	const selected = () => rows[row];
	const filtered = () => (choices ?? []).filter(m => query.toLowerCase().trim().split(/\s+/).every(
		term => `${m.spec} ${m.label} ${m.hint}`.toLowerCase().includes(term)));
	function resolve(spec?: string) {
		if (!spec) return ctx.model;
		const slash = spec.indexOf("/");
		return ctx.modelRegistry.find(spec.slice(0, slash), spec.slice(slash + 1));
	}
	function save(spec: string | undefined, effort: PanelThinkingLevel) {
		const item = selected();
		try {
			if (item.role === "prediction") saveControlsConfigPatch({ predictionModel: spec, predictionThinking: effort }, agentDir);
			else if (item.role === "title") saveGlobalMemoryPatch({ titleModel: spec, titleThinking: effort }, agentDir);
			else {
				const slash = spec?.indexOf("/") ?? -1;
				saveGlobalMemoryPatch({ provider: spec?.slice(0, slash), model: spec?.slice(slash + 1), thinkingLevel: effort }, agentDir);
			}
			Object.assign(item, { spec, effort });
			choices = undefined;
			searching = false;
			error = "";
			changed();
		} catch { error = "保存设置失败，请检查配置文件权限"; }
		tui.requestRender();
	}
	function cycle(delta: number) {
		const item = selected();
		const model = resolve(item.spec);
		if (!model) return;
		const levels = getModelSupportedThinkingLevels(model);
		const i = levels.indexOf(resolveEffectiveThinkingLevel(model, item.effort));
		save(item.spec, levels[(i + delta + levels.length) % levels.length]);
	}
	function open(i: number) {
		row = i;
		choices = collectModelOptions(ctx);
		index = Math.max(0, choices.findIndex(m => m.spec === (selected().spec ?? "chat")));
		query = error = "";
		searching = false;
		tui.requestRender();
	}
	function choose(option: ModelOption) {
		const spec = option.spec === "chat" ? undefined : option.spec;
		save(spec, selected().effort);
	}
	function input(key: DecodedKey) {
		const char = key.kind === "char" ? key.char : "";
		const items = filtered();
		const move = key.kind === "up" || key.kind === "ctrl+k" || (!searching && char === "k") ? -1 :
			key.kind === "down" || key.kind === "ctrl+j" || (!searching && char === "j") ? 1 : 0;
		if (move) {
			if (!choices) row = (row + move + rows.length) % rows.length;
			else if (items.length) index = (index + move + items.length) % items.length;
		} else if (key.kind === "escape" || (!searching && char === "q")) {
			if (searching) searching = false;
			else if (choices) choices = undefined;
			else close();
		} else if (!choices) {
			if (key.kind === "enter" || char === "m") open(row);
			else if (key.kind === "left" || char === "h") cycle(-1);
			else if (key.kind === "right" || char === "l" || key.kind === "space") cycle(1);
		} else if (key.kind === "enter" || (!searching && (key.kind === "right" || char === "l"))) {
			if (items[index]) choose(items[index]);
		} else if (searching) {
			if (key.kind === "backspace") query = query.slice(0, -1);
			else query += key.kind === "space" ? " " : char;
			index = 0;
		} else if (char === "/") searching = true;
		else if (key.kind === "left" || char === "h") choices = undefined;
		tui.requestRender();
	}
	function render(width: number, panel: (width: number, title: string, badge: string, body: BottomPanelRow[], footer: string) => string[]) {
		const body: BottomPanelRow[] = [];
		const cursor = (active: boolean) => active ? theme.fg("accent", " ❯ ") : "   ";
		if (choices) {
			const items = filtered();
			const max = Math.max(3, Math.min(10, tui.terminal.rows - 10));
			const start = Math.max(0, index - max + 1);
			body.push({ line: `  / ${query}${searching ? "▏" : ""}` });
			for (const [i, item] of items.slice(start, start + max).entries()) {
				const mark = item.spec === (selected().spec ?? "chat") ? "● " : "  ";
				body.push({ line: cursor(start + i === index) + mark + item.label + theme.fg("dim", `  ${item.hint}`), onClick: () => choose(item) });
			}
			if (!items.length) body.push({ line: "  没有匹配的模型" });
			return panel(width, `选择${selected().label}模型`, `[${items.length}]`, body, error || "/ 搜索 · ↑↓ 移动 · Enter 选择 · Esc 返回");
		}
		for (const [i, item] of rows.entries()) {
			const model = resolve(item.spec);
			const level = model ? resolveEffectiveThinkingLevel(model, item.effort) : "不可用";
			const label = padToWidth(item.label, 10);
			const name = padToWidth(item.spec ?? "跟随主会话", Math.max(8, width - 26));
			body.push({ line: cursor(i === row) + label + name + theme.fg(model ? "accent" : "warning", `‹ ${level} ›`), onClick: () => open(i) });
		}
		const model = resolve(selected().spec);
		const detail = model ? `${model.provider}/${model.id} · ${getModelSupportedThinkingLevels(model).join(" / ")}` :
			selected().role === "memory" && ctx.model ? `配置模型未找到 · 实际 ${ctx.model.provider}/${ctx.model.id}` : "模型不可用，请重新选择";
		body.push({ line: "" }, { line: theme.fg(error ? "error" : "dim", `  ${error || detail}`) });
		return panel(width, "模型选择", "", body, "↑↓ 选择功能 · Enter 选模型 · ←→ 思考深度 · Esc 返回");
	}
	return { input, render };
}

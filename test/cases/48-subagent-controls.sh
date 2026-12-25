#!/usr/bin/env bash
set -euo pipefail
source "$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)/../lib/base-test.sh"

require_command node

node --input-type=module - "$ROOT" <<'JS' || fail 'Subagent Controls 单元测试（配置、底部统一设置面板、可搜索模型选择与派发实时预览）'
import assert from "node:assert/strict";
import {
	chmodSync,
	lstatSync,
	mkdtempSync,
	mkdirSync,
	readFileSync,
	readlinkSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const root = process.argv[2];
const loadMod = (rel) => import(pathToFileURL(join(root, rel)).href);

const {
	atomicWriteFile,
	isValidAgentName,
	listAgentProfiles,
	loadControlsConfig,
	loadSubagentRuntimeSettings,
	loadWorktreeAgents,
	parseAgentFrontmatter,
	saveControlsConfigPatch,
	saveSubagentRuntimePatch,
	setAgentWorktreeEnabled,
	updateFrontmatterFields,
	updateGlobalAgentFrontmatter,
} = await loadMod("pi/extensions/subagent-controls/config.ts");

const {
	createSubagentToolRenderers,
	readTranscriptTailPreview,
	sanitizeTerminalText,
	SubagentPreviewController,
} = await loadMod("pi/extensions/subagent-controls/preview.ts");

const {
	formatSubagentStatusReport,
	getSubagentArgumentCompletions,
	getSubagentModelArgumentCompletions,
	handleSubagentCommand,
	handleSubagentModelCommand,
} = await loadMod("pi/extensions/subagent-controls/command.ts");

const usageMod = await loadMod("pi/extensions/subagent-controls/usage.ts");

const subagentControlsExt = await loadMod("pi/extensions/subagent-controls/index.ts");
const { stripAnsi } = await loadMod("pi/extensions/shared/bottom-panel.ts");

// 1) Frontmatter parsing & safe update preserves nested permission block and body
const sampleAgentMd = [
	"---",
	"description: 快速只读探索",
	"tools: read, grep, find, ls, bash",
	"model: opencode-go/deepseek-v4.1-flash",
	"thinking: low",
	"max_turns: 20",
	"prompt_mode: replace",
	"permission:",
	"  write: deny",
	"  bash:",
	'    "*": deny',
	'    "git status": allow',
	"---",
	"",
	"你是只读探索子代理。",
].join("\n");

const parsed = parseAgentFrontmatter(sampleAgentMd);
assert.equal(parsed.hasFrontmatter, true);
assert.equal(parsed.fields.model, "opencode-go/deepseek-v4.1-flash");
assert.equal(parsed.fields.thinking, "low");
assert.equal(parsed.fields.max_turns, "20");
assert.equal(parsed.fields.write, undefined, "nested permission keys must not leak into top-level fields");

const updatedMd = updateFrontmatterFields(sampleAgentMd, {
	model: "rainyun/glm-5.4",
	thinking: "high",
	run_in_background: true,
});
assert.ok(updatedMd);
assert.ok(updatedMd.includes("model: rainyun/glm-5.4"));
assert.ok(updatedMd.includes("thinking: high"));
assert.ok(updatedMd.includes("run_in_background: true"));
assert.ok(updatedMd.includes('    "git status": allow'), "nested permission block preserved");
assert.ok(updatedMd.includes("你是只读探索子代理。"), "markdown body preserved");
assert.ok(
	updatedMd.indexOf("run_in_background: true") < updatedMd.indexOf("permission:"),
	"new top-level field inserted before permission block",
);

const clearedModelMd = updateFrontmatterFields(updatedMd, { model: null, thinking: null });
assert.ok(clearedModelMd);
assert.ok(!/^model\s*:/m.test(clearedModelMd), "model removed when set to null (inherit session model)");
assert.ok(!/^thinking\s*:/m.test(clearedModelMd), "thinking removed when set to null");
assert.equal(isValidAgentName("Explore"), true);
assert.equal(isValidAgentName(".hidden"), false, "hidden/dot-prefixed agent names rejected");
assert.equal(isValidAgentName("../escape"), false, "path separators rejected in agent names");
assert.equal(isValidAgentName("a:b"), false, "non-agent punctuation rejected");

// Untrusted transcript/model text must not be able to inject terminal escapes
assert.equal(sanitizeTerminalText("a\x1b[31mred\x1b[0mb"), "aredb");
assert.equal(sanitizeTerminalText("x\x1b]52;c;SGVsbG8=\x07y"), "xy");
assert.equal(sanitizeTerminalText("a\x00\x07\x08\x0bb\x7fc\x9bd"), "abcd");
assert.equal(sanitizeTerminalText("line1\n\tline2"), "line1\n\tline2", "newlines/tabs preserved");
const quotedFrontmatter = updateFrontmatterFields(sampleAgentMd, { model: "provider/model:with#yaml" });
assert.ok(quotedFrontmatter?.includes('model: "provider/model:with#yaml"'), "YAML-special model value is quoted");

// 2) Settings & profile management in isolated temp agentDir + project cwd
const tmp = mkdtempSync(join(tmpdir(), "subagent-controls-test-"));
const SERVICE_KEY = Symbol.for("@gotgenes/pi-subagents:service");
const prevService = globalThis[SERVICE_KEY];

try {
	const agentDir = join(tmp, "agent");
	const cwd = join(tmp, "project");
	mkdirSync(join(agentDir, "agents"), { recursive: true });
	mkdirSync(join(cwd, ".pi"), { recursive: true });
	writeFileSync(join(agentDir, "agents", "Explore.md"), sampleAgentMd, "utf8");
	writeFileSync(
		join(cwd, ".pi", "subagents.json"),
		JSON.stringify({ maxConcurrent: 2, defaultMaxTurns: 12 }, null, 2),
		"utf8",
	);
	// Symlinked agent files must keep the symlink and target mode when edited atomically.
	const linkedTarget = join(tmp, "linked-agent.md");
	writeFileSync(linkedTarget, sampleAgentMd, "utf8");
	chmodSync(linkedTarget, 0o640);
	const linkedAgent = join(agentDir, "agents", "Linked.md");
	symlinkSync(linkedTarget, linkedAgent);
	const linkedRes = updateGlobalAgentFrontmatter("Linked", { model: "rainyun/glm-5.4" }, agentDir);
	assert.equal(linkedRes.ok, true);
	assert.equal(lstatSync(linkedAgent).isSymbolicLink(), true, "atomic write preserves agent symlink");
	assert.equal(readlinkSync(linkedAgent), linkedTarget, "symlink target unchanged");
	assert.ok(readFileSync(linkedTarget, "utf8").includes("model: rainyun/glm-5.4"), "symlink target updated");
	assert.equal(statSync(linkedTarget).mode & 0o777, 0o640, "existing file mode preserved");
	// Direct atomicWriteFile symlink preservation (dangling link creates target, keeps link).
	const danglingTarget = join(tmp, "dangling-target.txt");
	const danglingLink = join(tmp, "dangling-link.txt");
	symlinkSync(danglingTarget, danglingLink);
	atomicWriteFile(danglingLink, "ok\n");
	assert.equal(lstatSync(danglingLink).isSymbolicLink(), true, "dangling symlink preserved");
	assert.equal(readFileSync(danglingTarget, "utf8"), "ok\n", "write-through to dangling target");
	writeFileSync(
		join(agentDir, "subagents-worktrees.json"),
		JSON.stringify({ worktreeAgents: ["general-purpose", "worker"] }, null, 2),
		"utf8",
	);
	writeFileSync(
		join(agentDir, "subagents.json"),
		JSON.stringify(
			{
				maxConcurrent: 4,
				excludedExtensionPackages: ["npm:keep-me"],
			},
			null,
			2,
		),
		"utf8",
	);

	// List profiles includes Explore + built-in general-purpose & Plan
	const profiles = listAgentProfiles(agentDir, cwd);
	const explore = profiles.find((p) => p.name === "Explore");
	const gp = profiles.find((p) => p.name === "general-purpose");
	assert.ok(explore && explore.source === "global");
	assert.equal(explore.worktree, false);
	assert.ok(gp && gp.source === "builtin" && gp.worktree === true);

	// Materialize built-in general-purpose when patching it
	const gpRes = updateGlobalAgentFrontmatter("general-purpose", { model: "rainyun/deepseek-v4.1-flash-1214" }, agentDir);
	assert.equal(gpRes.ok, true);
	assert.equal(gpRes.created, true);
	const gpAfter = listAgentProfiles(agentDir, cwd).find((p) => p.name === "general-purpose");
	assert.equal(gpAfter?.model, "rainyun/deepseek-v4.1-flash-1214");
	assert.equal(gpAfter?.source, "global");

	// Worktree toggle
	setAgentWorktreeEnabled("Explore", true, agentDir);
	assert.equal(loadWorktreeAgents(agentDir, cwd).has("Explore"), true);
	setAgentWorktreeEnabled("Explore", false, agentDir);
	assert.equal(loadWorktreeAgents(agentDir, cwd).has("Explore"), false);

	// Runtime settings save preserves unknown keys and only updates existing project overrides
	const rtSaved = saveSubagentRuntimePatch({ maxConcurrent: 6, abortAllOnInterrupt: false }, agentDir, cwd);
	assert.equal(rtSaved.settings.maxConcurrent, 6);
	assert.equal(rtSaved.settings.abortAllOnInterrupt, false);
	assert.equal(rtSaved.settings.defaultMaxTurns, 12, "existing project override retained");
	assert.equal(rtSaved.syncedProject, true, "existing project override key synced");
	assert.deepEqual(rtSaved.settings.excludedExtensionPackages, ["npm:keep-me"]);
	const projAfter = JSON.parse(readFileSync(join(cwd, ".pi", "subagents.json"), "utf8"));
	assert.equal(projAfter.maxConcurrent, 6);
	assert.equal(projAfter.defaultMaxTurns, 12);
	assert.equal(projAfter.abortAllOnInterrupt, undefined, "unrelated patch key not added to project file");
	const reloadedRt = loadSubagentRuntimeSettings(agentDir, cwd);
	assert.equal(reloadedRt.settings.maxConcurrent, 6);

	// Controls config persistence (and legacy card/compact normalization)
	const ctrlSaved = saveControlsConfigPatch({ previewStyle: "minimal", dockBar: true, costWarnTurnUsd: 5.0 }, agentDir);
	assert.equal(ctrlSaved.previewStyle, "minimal");
	assert.equal(ctrlSaved.dockBar, true);
	assert.equal(ctrlSaved.costWarnTurnUsd, 5.0);
	assert.equal(loadControlsConfig(agentDir).previewStyle, "minimal");
	saveControlsConfigPatch({ previewStyle: "timeline", dockBar: true, livePreview: true }, agentDir);

	// 3) Unified bottom-docked panel UI test (keyboard + searchable model picker + click, NO manual model ID typing)
	const models = [
		{
			provider: "rainyun",
			id: "deepseek-v4.1-flash-1214",
			reasoning: true,
			thinkingLevelMap: { off: null, minimal: null, low: "low", medium: null, high: "high", xhigh: null, max: "max" },
		},
		{
			provider: "rainyun",
			id: "glm-5.4",
			reasoning: true,
			thinkingLevelMap: { off: null, minimal: null, low: "low", medium: null, high: "high", xhigh: null, max: "max" },
		},
		{
			provider: "opencode-go",
			id: "deepseek-v4.1-flash",
			reasoning: true,
		},
	];
	const theme = {
		fg: (_color, text) => text,
		bold: (text) => text,
		getBgAnsi: () => "",
	};

	let controlsCfg = loadControlsConfig(agentDir);
	const previewCtrl = new SubagentPreviewController(agentDir, () => controlsCfg);
	const notices = [];
	const hooks = {
		agentDir,
		preview: previewCtrl,
		getControlsConfig: () => controlsCfg,
		setControlsConfig: (next) => {
			controlsCfg = next;
		},
		reloadControlsConfig: () => {
			controlsCfg = loadControlsConfig(agentDir);
		},
		getCostSnapshot: () => ({
			date: "2026-12-22",
			turnUsd: 0.12,
			dayUsd: 0.45,
			warnTurnUsd: controlsCfg.costWarnTurnUsd,
			warnDayUsd: controlsCfg.costWarnDayUsd,
			enabled: controlsCfg.costGuardEnabled,
		}),
	};

	const baseCtx = {
		cwd,
		mode: "tui",
		hasUI: true,
		model: models[0],
		scopedModels: [{ model: models[0] }, { model: models[1] }],
		modelRegistry: {
			getAvailable: () => models,
			find: (p, id) => models.find((m) => m.provider === p && m.id === id),
		},
		ui: {
			theme,
			notify: (msg, level) => notices.push({ msg, level }),
			setStatus: () => {},
			setWidget: () => {},
			custom: async (factory) => {
				let closed = false;
				const tui = { terminal: { columns: 100, rows: 30 }, requestRender: () => {} };
				const comp = factory(tui, theme, {}, () => {
					closed = true;
				});
				const mainLines = comp.render(100).map(stripAnsi);
				assert.ok(mainLines.some((l) => l.includes("Subagent Controls")), "renders unified bottom panel title");
				assert.ok(mainLines.some((l) => l.includes("Explore")), "lists Explore agent row");
				assert.ok(mainLines.some((l) => l.includes("派发实时预览")), "lists live preview toggle");

				assert.ok(mainLines.some(l => l.includes("对话预测")));
				comp.handleInput("k");
				comp.handleInput("\r");
				assert.equal(loadControlsConfig(agentDir).predictNext, true);
				comp.handleInput("\r");
				assert.equal(loadControlsConfig(agentDir).predictNext, false);
				comp.handleInput("k");
				comp.handleInput("\r");
				const roles = comp.render(100).map(stripAnsi).join("\n");
				assert.match(roles, /子代理模型选择/);
				assert.match(roles, /Explore/);
				assert.match(roles, /general-purpose/);
				assert.doesNotMatch(roles, /记忆整理|标题总结|对话预测/);
				assert.doesNotMatch(mainLines.join("\n"), /rainyun\//);
				const before = loadControlsConfig(agentDir);
				comp.handleInput("\r");
				assert.ok(comp.render(100).map(stripAnsi).some(l => l.includes("选择 Explore 模型")));
				comp.handleInput("/");
				for (const ch of "glm-5.4") comp.handleInput(ch);
				comp.handleInput("\r");
				assert.match(comp.render(100).map(stripAnsi).join("\n"), /子代理模型选择/);
				comp.handleInput("l");
				assert.equal(listAgentProfiles(agentDir, cwd).find(p => p.name === "Explore").thinking, "high");
				assert.deepEqual(loadControlsConfig(agentDir), before);
				comp.handleInput("j");
				comp.handleInput("\r");
				assert.doesNotMatch(comp.render(100).map(stripAnsi).join("\n"), /选择 Explore 模型/);
				comp.handleInput("\x1b");
				comp.handleInput("\x1b");
				comp.handleInput("j");
				comp.handleInput("j");

				// Press 'm' on Explore (row 0) -> opens searchable model picker directly
				comp.handleInput("m");
				let pickerLines = comp.render(100).map(stripAnsi);
				assert.ok(pickerLines.some((l) => l.includes("选择 Explore 模型")), "m opens model picker");
				assert.ok(pickerLines.some((l) => l.includes("跟随主会话")), "includes follow-session option");
				assert.ok(pickerLines.some((l) => l.includes("rainyun/glm-5.4")), "includes registered models");

				// Press '/' and search 'glm-5.4', then Enter to apply without manually typing full provider/id
				comp.handleInput("/");
				for (const ch of "glm-5.4") comp.handleInput(ch);
				pickerLines = comp.render(100).map(stripAnsi);
				assert.ok(pickerLines.some((l) => l.includes("rainyun/glm-5.4")), "search filters to glm-5.4");
				comp.handleInput("\r");

				const afterModel = listAgentProfiles(agentDir, cwd).find((p) => p.name === "Explore");
				assert.equal(afterModel?.model, "rainyun/glm-5.4", "model updated via bottom panel picker");

				comp.handleInput("\r");
				const detailLines = comp.render(100).map(stripAnsi).join("\n");
				assert.match(detailLines, /子代理 · Explore/);
				assert.match(detailLines, /最大轮数/);
				assert.doesNotMatch(detailLines, /执行模型|思考档位/);
				const afterThink = listAgentProfiles(agentDir, cwd).find((p) => p.name === "Explore");
				assert.equal(afterThink?.thinking, "high", "thinking cycles through model-supported levels");

				// Esc back to main, Esc again closes panel
				comp.handleInput("\x1b");
				assert.equal(closed, false);
				comp.handleInput("q");
				assert.equal(closed, true);
			},
		},
	};

	await handleSubagentCommand("", baseCtx, hooks);

	// /subagent-model Explore opens model picker directly without ctx.ui.input
	let modelPickerOpened = false;
	await handleSubagentModelCommand(
		"Explore",
		{
			...baseCtx,
			ui: {
				...baseCtx.ui,
				custom: async (factory) => {
					const tui = { terminal: { columns: 100, rows: 30 }, requestRender: () => {} };
					const comp = factory(tui, theme, {}, () => {});
					const lines = comp.render(100).map(stripAnsi);
					modelPickerOpened = lines.some((l) => l.includes("选择 Explore 模型"));
					// Select first item ("跟随主会话")
					comp.handleInput("\x1b[A");
					comp.handleInput("\x1b[A");
					comp.handleInput("\x1b[A");
					comp.handleInput("q");
				},
			},
		},
		hooks,
	);
	assert.equal(modelPickerOpened, true, "/subagent-model Explore opens bottom model picker directly");

	// CLI commands: model chat, thinking, worktree, preview, status, completions
	await handleSubagentCommand("model Explore chat", baseCtx, hooks);
	assert.equal(listAgentProfiles(agentDir, cwd).find((p) => p.name === "Explore")?.model, undefined);
	await handleSubagentCommand("model Explore rainyun/deepseek-v4.1-flash-1214", baseCtx, hooks);
	assert.equal(
		listAgentProfiles(agentDir, cwd).find((p) => p.name === "Explore")?.model,
		"rainyun/deepseek-v4.1-flash-1214",
	);
	await handleSubagentCommand("thinking Explore high", baseCtx, hooks);
	assert.equal(listAgentProfiles(agentDir, cwd).find((p) => p.name === "Explore")?.thinking, "high");
	await handleSubagentCommand("preview minimal", baseCtx, hooks);
	assert.equal(controlsCfg.previewStyle, "minimal");
	await handleSubagentCommand("preview timeline", baseCtx, hooks);
	assert.equal(controlsCfg.previewStyle, "timeline");
	await handleSubagentCommand("preview dock-off", baseCtx, hooks);
	assert.equal(controlsCfg.dockBar, false);
	await handleSubagentCommand("preview dock-on", baseCtx, hooks);
	assert.equal(controlsCfg.dockBar, true);

	const statusText = formatSubagentStatusReport(baseCtx, hooks);
	assert.ok(statusText.includes("Subagent Controls 状态:"));
	assert.ok(statusText.includes("Explore:"));
	assert.ok((getSubagentArgumentCompletions("mo", agentDir) ?? []).some((i) => i.value === "model"));
	assert.ok((getSubagentModelArgumentCompletions("Ex", agentDir) ?? []).some((i) => i.value === "Explore"));

	// 4) Live dispatch preview: borderless tool timeline (✓/⠋/✗), optional 1-line dock bar, footer status
	const transcriptPath = join(tmp, "subagent-session.jsonl");
	writeFileSync(
		transcriptPath,
		[
			JSON.stringify({
				type: "message",
				message: {
					role: "assistant",
					content: [
						{ type: "toolCall", id: "tc-1", name: "read", arguments: { path: "pi/settings.json" } },
					],
				},
			}),
			JSON.stringify({
				type: "message",
				message: {
					role: "toolResult",
					toolCallId: "tc-1",
					toolName: "read",
					isError: false,
					content: [{ type: "text", text: "ok" }],
				},
			}),
			JSON.stringify({
				type: "message",
				message: {
					role: "assistant",
					content: [
						{ type: "toolCall", id: "tc-2", name: "grep", arguments: { pattern: "subagents", path: "pi/extensions" } },
						{ type: "text", text: "正在检查 powerline 配置与子代理状态。" },
					],
				},
			}),
		].join("\n") + "\n",
		"utf8",
	);

	const tail = readTranscriptTailPreview(transcriptPath);
	assert.equal(tail?.steps.length, 2, "parses paired toolCall/toolResult timeline steps");
	assert.equal(tail?.steps[0].status, "done", "completed toolCall marked done");
	assert.equal(tail?.steps[1].status, "running", "in-flight toolCall marked running");
	assert.ok(tail?.latestText?.includes("正在检查 powerline"));

	// Malicious transcript content (ANSI/OSC/C0) is sanitized before rendering.
	const dirtyTranscript = join(tmp, "dirty-session.jsonl");
	writeFileSync(
		dirtyTranscript,
		[
			JSON.stringify({
				type: "message",
				message: {
					role: "assistant",
					content: [
						{
							type: "toolCall",
							id: "dirty-1",
							name: "grep\x1b[31m",
							arguments: { pattern: "a\x1b]52;c;SGVsbG8=\x07b", path: "p\x07q" },
						},
						{ type: "text", text: "hello\x1b[2J world\x07" },
					],
				},
			}),
		].join("\n") + "\n",
		"utf8",
	);
	const dirtyTail = readTranscriptTailPreview(dirtyTranscript);
	assert.ok(dirtyTail);
	assert.equal(dirtyTail.steps[0].name, "grep", "ANSI stripped from tool name");
	assert.equal(dirtyTail.steps[0].target, '"ab" pq', "OSC/C0 stripped from tool target");
	assert.equal(dirtyTail.latestText, "hello world", "CSI/C0 stripped from latest text");
	assert.ok(!JSON.stringify(dirtyTail).includes("\\u001b"), "no raw ESC survives in parsed preview");

	const mockAgents = [
		{
			id: "bg-agent-1234",
			type: "worker",
			description: "修复 bottom panel 样式",
			status: "running",
			isBackground: true,
			toolUses: 3,
			turnBudget: { used: 2, maxTurns: 35, phase: "normal" },
			startedAt: Date.now() - 2500,
			lifetimeUsage: { input: 3200, output: 900, cacheWrite: 0 },
			outputFile: transcriptPath,
		},
	];
	let abortedId = null;
	globalThis[SERVICE_KEY] = {
		listAgents: () => mockAgents,
		getRecord: (id) => mockAgents.find((a) => a.id === id),
		abort: (id) => {
			abortedId = id;
			const found = mockAgents.find((a) => a.id === id);
			if (found) found.status = "stopped";
			return Boolean(found);
		},
	};

	let widgetSetCalls = 0;
	const widgets = new Map();
	const statuses = new Map();
	const sharedUi = {
		...baseCtx.ui,
		setWidget: (key, factory) => {
			widgetSetCalls += 1;
			const prev = widgets.get(key);
			if (prev?.dispose) prev.dispose();
			if (!factory) widgets.delete(key);
			else widgets.set(key, factory({ terminal: { columns: 100, rows: 30 }, requestRender: () => {} }, theme));
		},
		setStatus: (key, text) => {
			if (text === undefined) statuses.delete(key);
			else statuses.set(key, text);
		},
	};
	const makeWrappedCtx = () => ({ ...baseCtx, ui: sharedUi });

	previewCtrl.attachContext(makeWrappedCtx());
	assert.equal(statuses.size, 0, "bottom status bar publishes no status entries (above-editor bar only)");
	assert.equal(widgets.has("agents"), true, "replaces built-in 'agents' widget above editor");

	// Regression check: child subagent sessions load extensions in the same process and republish
	// the global service symbol; the parent controller must keep using the service captured at
	// root session_start so its records/widget/cards do not disappear.
	const rootService = globalThis[SERVICE_KEY];
	globalThis[SERVICE_KEY] = {
		listAgents: () => [],
		getRecord: () => undefined,
		abort: () => false,
	};
	assert.ok(previewCtrl.listSnapshots().length >= 1, "captured root service survives child session global overwrite");
	globalThis[SERVICE_KEY] = rootService;

	// Theme change: widget invalidate must re-register the factory so it captures the fresh theme.
	const callsBeforeInvalidate = widgetSetCalls;
	widgets.get("agents").invalidate();
	await Promise.resolve();
	assert.equal(widgetSetCalls, callsBeforeInvalidate + 1, "widget invalidate remounts with fresh theme");
	assert.equal(widgets.has("agents"), true);

	// Terminal lifecycle events are retained as a fallback when a service record is unavailable.
	previewCtrl.onSubagentEvent("subagents:completed", {
		id: "evt-agent-1",
		status: "completed",
		result: "事件结果",
		toolUses: 2,
	});
	assert.equal(previewCtrl.getEventStatus("evt-agent-1")?.status, "completed");
	assert.equal(previewCtrl.getEventStatus("evt-agent-1")?.result, "事件结果");
	previewCtrl.onSubagentEvent("subagents:started", { id: "evt-agent-1" });
	assert.equal(previewCtrl.getEventStatus("evt-agent-1"), undefined);

	// Regression check: Pi allocates a fresh ctx wrapper per event with the SAME ctx.ui;
	// attachContext MUST NOT wipe or re-mount the widget when ctx.ui is unchanged!
	const callsBeforeReattach = widgetSetCalls;
	previewCtrl.attachContext(makeWrappedCtx());
	assert.equal(widgetSetCalls, callsBeforeReattach, "fresh ctx wrapper with same ctx.ui does not wipe widget");
	assert.equal(widgets.has("agents"), true, "widget stays mounted across event ctx wrappers");

	const bgWidgetLines = widgets.get("agents").render(100).map(stripAnsi);
	assert.equal(bgWidgetLines.length, 1, "above-editor subagent status bar is strictly 1 line");
	const bgWidgetText = bgWidgetLines[0];
	assert.ok(bgWidgetText.includes("│"), "1-line status bar uses Guardian-style thin accent rail");
	assert.ok(!bgWidgetText.includes("● Agents"), "removes ugly built-in Agents heading");
	assert.ok(!bgWidgetText.includes("├─") && !bgWidgetText.includes("╭"), "removes broken ASCII tree pipes and boxes");
	assert.ok(bgWidgetText.includes("worker") && bgWidgetText.includes("grep"), "1-line bar shows active agent and current tool action");
	assert.ok(bgWidgetText.includes("1 运行"), "1-line bar shows right-aligned running count");

	// Multiple parallel background agents (1 running + 1 completed) STILL stay strictly 1 line
	mockAgents.push({
		id: "bg-agent-5678",
		type: "Explore",
		description: "测试用例数",
		status: "completed",
		isBackground: true,
		toolUses: 1,
		startedAt: Date.now() - 4000,
		completedAt: Date.now() - 900,
		result: "共 18 个测试用例",
	});
	const parallelLines = widgets.get("agents").render(110).map(stripAnsi);
	assert.equal(parallelLines.length, 1, "parallel subagents still fit strictly in 1 line");
	assert.ok(parallelLines[0].includes("1 运行") && parallelLines[0].includes("1 完成"), "parallel 1-line bar shows both counts");
	mockAgents.pop();

	// Simulate `@gotgenes/pi-subagents` overwriting key `"agents"` -> our controller auto-reclaims it on microtask
	sharedUi.setWidget("agents", () => ({ render: () => ["● Agents (legacy)"], invalidate: () => {} }));
	await Promise.resolve();
	const reclaimedLines = widgets.get("agents").render(100).map(stripAnsi);
	assert.equal(reclaimedLines.length, 1);
	assert.ok(!reclaimedLines[0].includes("legacy"), "auto-reclaims 'agents' widget after external overwrite");

	// Foreground dispatch shows strictly 1-line bar by default (dockBar=true), lingers after end, clears on turn_start
	mockAgents.length = 0;
	previewCtrl.refreshLiveUI();
	assert.equal(widgets.has("agents"), false, "clears 'agents' widget when no active runs exist");

	previewCtrl.onToolExecutionStart("call-fg-1", {
		subagent_type: "Explore",
		description: "扫描配置",
		prompt: "查找 subagent 相关配置并回报路径",
	}, cwd);
	previewCtrl.onToolExecutionUpdate("call-fg-1", {
		displayName: "Explore",
		description: "扫描配置",
		modelName: "rainyun/deepseek-v4.1-flash-1214",
		toolUses: 2,
		tokens: "4.1k token",
		activity: "reading…",
	});
	assert.equal(widgets.has("agents"), true, "dockBar=true shows 1-line above-editor bar for foreground runs");
	const fgBarLines = widgets.get("agents").render(100).map(stripAnsi);
	assert.equal(fgBarLines.length, 1, "foreground above-editor bar is strictly 1 line");
	assert.ok(fgBarLines[0].includes("Explore") && fgBarLines[0].includes("reading…"));

	// When foreground finishes, 1-line bar lingers cleanly as completed summary until next turn
	previewCtrl.onToolExecutionEnd("call-fg-1", false, { status: "completed", toolUses: 2 });
	assert.equal(widgets.has("agents"), true, "completed foreground subagent lingers in 1-line bar until next turn");
	const fgSettledBar = widgets.get("agents").render(100).map(stripAnsi);
	assert.equal(fgSettledBar.length, 1);
	assert.ok(fgSettledBar[0].includes("子代理已完成") && fgSettledBar[0].includes("1 完成"));
	previewCtrl.onTurnStart(makeWrappedCtx());
	await Promise.resolve();
	assert.equal(widgets.has("agents"), false, "foreground lingering bar clears on next turn_start");

	// Restore mock background agent for inline detailed left-rail card & click-to-expand checks
	mockAgents.push({
		id: "bg-agent-1234",
		type: "worker",
		description: "修复 bottom panel 样式",
		status: "running",
		isBackground: true,
		toolUses: 3,
		turnBudget: { used: 2, maxTurns: 35, phase: "normal" },
		startedAt: Date.now() - 2500,
		lifetimeUsage: { input: 3200, output: 900, cacheWrite: 0 },
		outputFile: transcriptPath,
	});
	previewCtrl.refreshLiveUI();

	// Inline GitHub-Dark left-rail card renders task summary + ✓ done + ⠋ running steps
	const renderers = createSubagentToolRenderers(previewCtrl, () => controlsCfg);
	const bgState = {};
	const bgCtx = {
		state: bgState,
		args: {
			subagent_type: "worker",
			description: "修复 bottom panel 样式",
			prompt: "统一子代理设置面板风格并替换原生树",
			run_in_background: true,
		},
		isPartial: false,
		isError: false,
		expanded: false,
		executionStarted: true,
		durationMs: 120,
		outputPad: 1,
		keyHint: () => "Ctrl+O 展开",
		invalidate: () => {},
		lastComponent: undefined,
	};
	const viewComp = renderers.renderCall(bgCtx.args, theme, bgCtx);
	renderers.renderResult(
		{
			content: [{ type: "text", text: "Agent started in background." }],
			details: {
				displayName: "worker",
				description: "修复 bottom panel 样式",
				subagentType: "worker",
				status: "background",
				agentId: "bg-agent-1234",
				toolUses: 0,
				tokens: "",
				durationMs: 0,
			},
		},
		{ expanded: false, isPartial: false },
		theme,
		bgCtx,
	);
	const liveLines = viewComp.render(96).map(stripAnsi).join("\n");
	assert.ok(liveLines.includes("▸") && liveLines.includes("运行中") && liveLines.includes("[worker·bg·wt]"), "card header matches Guardian chevron/status/role style");
	assert.ok(liveLines.includes("│"), "card detail lines use Guardian-style thin accent rail");
	assert.ok(liveLines.includes("统一子代理设置面板风格"), "inline card shows task prompt summary");
	assert.ok(!liveLines.includes("╭") && !liveLines.includes("╰"), "card has zero heavy 4-sided box borders");
	assert.ok(liveLines.includes("✓ read") && liveLines.includes("pi/settings.json"), "card shows completed tool step with ✓");
	assert.ok(liveLines.includes("grep") && liveLines.includes("subagents"), "card shows in-flight tool step");

	assert.ok(bgState.interval, 'live background card polls');
	const liveAgent = mockAgents.shift();
	await new Promise(resolve => setTimeout(resolve, 220));
	assert.equal(bgState.interval, undefined, 'lost record stops polling without another render');
	assert.match(viewComp.render(96).map(stripAnsi).join('\n'), /状态未知/);
	mockAgents.unshift(liveAgent);
	liveAgent.status = 'queued';
	assert.match(viewComp.render(96).map(stripAnsi).join('\n'), /排队/);

	// Replaying a dispatch receipt alone must never start a background polling loop.
	const historyCtrl = new SubagentPreviewController(agentDir, () => controlsCfg);
	const history = createSubagentToolRenderers(historyCtrl, () => controlsCfg);
	const replay = (agentId) => {
		const ctx = { ...bgCtx, state: {} };
		const card = history.renderCall(ctx.args, theme, ctx);
		history.renderResult({ content: [], details: { status: 'background', agentId } },
			{ expanded: false, isPartial: false }, theme, ctx);
		const text = card.render(96).map(stripAnsi).join('\n');
		assert.equal(ctx.state.interval, undefined, 'history must not poll');
		assert.doesNotMatch(text, /运行中|thinking…/);
		return text;
	};
	assert.match(replay('missing'), /状态未知/);
	const entry = (id, status, result) => ({ type: 'custom', customType: 'subagents:record',
		data: { id, status, result, startedAt: 1000, completedAt: 9800, toolUses: 3 } });
	historyCtrl.restoreBranch({ sessionManager: { getBranch: () => [
		entry('old','error'), entry('old','completed','已通过审查'), entry('bad','error'),
		entry('stop','stopped'), entry('missing','running'),
	] } });
	assert.match(replay('old'), /已通过审查/);
	assert.match(replay('bad'), /失败/);
	assert.match(replay('stop'), /已中止/);
	assert.match(replay('missing'), /状态未知/);
	historyCtrl.restoreBranch({ sessionManager: { getBranch: () => [] } });
	assert.match(replay('old'), /状态未知/);
	historyCtrl.detach();

	// When background agent completes, inline card keeps recent 3 tool steps + hairline + multi-line result conclusion
	mockAgents[0].status = "completed";
	mockAgents[0].completedAt = Date.now();
	mockAgents[0].result = "已完成子代理设置面板统一改造。\n输入框上方已切换为严格单行状态栏。\n第三行结论。\n第四行仅展开可见。";
	const settledText = viewComp.render(96).map(stripAnsi).join("\n");
	assert.ok(settledText.includes("✔") && settledText.includes("worker"), "settled header shows ✔");
	assert.ok(settledText.includes("✓ read") && settledText.includes("pi/settings.json"), "settled view preserves recent tool steps");
	assert.ok(settledText.includes("✓ grep") && settledText.includes("subagents"), "settled view settles previously running steps to ✓");
	assert.ok(settledText.includes("────"), "settled view includes subtle hairline separator before conclusion");
	assert.ok(settledText.includes("已完成子代理设置面板统一改造"), "settled view shows first line of result");
	assert.ok(settledText.includes("输入框上方已切换为严格单行状态栏"), "settled view shows second line of result");
	assert.ok(!settledText.includes("第四行仅展开可见"), "collapsed view caps conclusion to 3 lines");

	// Clicking the card toggles expanded view showing line 4
	viewComp.handleMouse?.({ type: "click", button: "left", x: 5, y: 0 });
	const expandedText = viewComp.render(96).map(stripAnsi).join("\n");
	assert.ok(expandedText.includes("第四行仅展开可见"), "click expands full conclusion");

	// Above-editor 1-line bar lingers as completed summary until next turn_start
	previewCtrl.refreshLiveUI();
	assert.equal(widgets.has("agents"), true, "completed background agent lingers in 1-line bar until next turn");
	const settledBar = widgets.get("agents").render(100).map(stripAnsi);
	assert.equal(settledBar.length, 1, "settled lingering bar stays strictly 1 line");
	assert.ok(settledBar[0].includes("子代理已完成") && settledBar[0].includes("1 完成"));
	previewCtrl.onTurnStart(makeWrappedCtx());
	await Promise.resolve();
	assert.equal(widgets.has("agents"), false, "completed background agent clears after turn_start");
	assert.equal(statuses.size, 0, "footer status stays empty when all subagents settle");

	// /subagent abort works against active service agent
	mockAgents[0].status = "running";
	await handleSubagentCommand("abort bg-agent", baseCtx, hooks);
	assert.equal(abortedId, "bg-agent-1234", "/subagent abort supports prefix matching");

	// 5) Extension registration sanity check
	const commands = new Map();
	let registeredToolRenderer = null;
	const fakePi = {
		on: () => {},
		events: { on: () => {}, emit: () => {} },
		registerCommand: (name, def) => commands.set(name, def),
		registerToolRenderer: (resolver) => {
			registeredToolRenderer = resolver;
		},
	};
	const prevEnv = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = agentDir;
	try {
		subagentControlsExt.default(fakePi);
	} finally {
		if (prevEnv === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = prevEnv;
	}
	assert.ok(commands.has("subagent"), "registers /subagent command");
	assert.ok(commands.has("subagent-model"), "keeps /subagent-model command");
	assert.equal(typeof registeredToolRenderer, "function", "registers live subagent tool renderer resolver");
	const fallbackRenderer = { renderCall: () => null, renderResult: () => null };
	const resolvedRenderer = registeredToolRenderer("subagent", () => fallbackRenderer);
	assert.notEqual(resolvedRenderer, fallbackRenderer, "resolver handles real tool name 'subagent'");
	assert.equal(typeof resolvedRenderer?.renderCall, "function");
	assert.equal(typeof resolvedRenderer?.renderResult, "function");
	assert.equal(registeredToolRenderer("bash", () => fallbackRenderer), fallbackRenderer, "passes through other tools");
	previewCtrl.detach();
} finally {
	if (prevService === undefined) delete globalThis[SERVICE_KEY];
	else globalThis[SERVICE_KEY] = prevService;
	rmSync(tmp, { recursive: true, force: true });
}

// 6) Repo pi/settings.json keeps subagent status only above the editor (no bottom secondary row)
const repoSettings = JSON.parse(readFileSync(join(root, "pi/settings.json"), "utf8"));
assert.ok(
	!repoSettings.powerline?.layout?.secondary?.includes("subagents"),
	"pi/settings.json no longer uses dead built-in subagents segment",
);
assert.equal(
	repoSettings.powerline?.customItems?.some((item) => item.id === "subagent_live"),
	false,
	"pi/settings.json no longer defines the bottom subagent_live custom item",
);
assert.deepEqual(repoSettings.powerline?.layout?.secondary, [], "powerline secondary row disabled");
assert.ok(
	repoSettings.powerline?.hiddenExtensionStatusKeys?.includes("subagent-live"),
	"pi/settings.json hides any stray subagent-live extension status",
);


	// 5) Usage accounting: aux LLM spend (guardian/memory/subagents) lands in the session ledger
	const costTmp = mkdtempSync(join(tmpdir(), "subagent-cost-test-"));
	const usageNow = new Date().toISOString();
	const costAgentDir = join(costTmp, "cost-agent");
	mkdirSync(join(costAgentDir, "state"), { recursive: true });
	const childSession = join(costTmp, "cost-child.jsonl");
	const usageObj = (cost, input = 100, output = 20, cacheRead = 10, cacheWrite = 5) => ({
		input,
		output,
		cacheRead,
		cacheWrite,
		totalTokens: input + output + cacheRead + cacheWrite,
		cost: { input: cost * 0.2, output: cost * 0.5, cacheRead: cost * 0.2, cacheWrite: cost * 0.1, total: cost },
	});
	const childLine = (obj) =>
		JSON.stringify({ ...obj, id: Math.random().toString(36).slice(2), parentId: null, timestamp: usageNow });
	const childBase = [
		childLine({ type: "message", message: { role: "assistant", provider: "magpie", model: "m1", usage: usageObj(0.4) } }),
		childLine({ type: "message", message: { role: "assistant", provider: "magpie", model: "m1", usage: usageObj(0.3) } }),
		childLine({ type: "usage", kind: "guardian", provider: "magpie", model: "rainyun/ds", usage: usageObj(0.1) }),
		childLine({ type: "compaction", usage: usageObj(0.05) }),
	];
	writeFileSync(childSession, childBase.join("\n") + "\n", "utf8");
	const childUsage = usageMod.parseSessionFileUsage(childSession);
	assert.equal(childUsage.size, 3, "child ledger groups usage by provider/model");
	assert.ok(Math.abs(childUsage.get("magpie/m1").costTotal - 0.7) < 1e-9);
	assert.ok(Math.abs(childUsage.get("magpie/rainyun/ds").costTotal - 0.1) < 1e-9);
	assert.ok(Math.abs(childUsage.get("pi/summary").costTotal - 0.05) < 1e-9);
	assert.deepEqual(usageMod.splitUsageKey("magpie/rainyun/ds"), { provider: "magpie", model: "rainyun/ds" });
	assert.equal(usageMod.usageDelta(usageMod.emptyUsageTotals(), undefined), undefined, "zero usage produces no delta");
	const piUsage = usageMod.toPiUsage(childUsage.get("magpie/m1"));
	assert.ok(Math.abs(piUsage.cost.total - 0.7) < 1e-9 && piUsage.totalTokens > 0);
	assert.equal(
		usageMod.entryCost({ type: "usage", usage: { cost: { input: 0.1, output: 0.2, cacheRead: 0.05, cacheWrite: 0.05 } } }),
		0.4,
		"entryCost falls back to cost components when cost.total is missing",
	);

	// Extension integration: subagent completion bills child ledger as usage entries; repeat/resume is delta-only
	const costHandlers = new Map();
	const costEvents = new Map();
	const costLedger = [];
	const appendedUsage = [];
	const costPi = {
		on(name, fn) {
			if (!costHandlers.has(name)) costHandlers.set(name, []);
			costHandlers.get(name).push(fn);
		},
		events: {
			on(channel, fn) {
				if (!costEvents.has(channel)) costEvents.set(channel, []);
				costEvents.get(channel).push(fn);
			},
		},
		registerCommand() {},
		registerToolRenderer() {},
		appendUsage(record) {
			appendedUsage.push(record);
			costLedger.push({
				type: "usage",
				kind: record.kind,
				provider: record.provider,
				model: record.model,
				usage: record.usage,
				note: record.note,
				timestamp: new Date().toISOString(),
			});
		},
	};
	const previousAgentDirEnv = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = costAgentDir;
	const costExt = (await loadMod("pi/extensions/subagent-controls/index.ts")).default;
	costExt(costPi);
	const costCwd = join(costTmp, "cost-project");
	mkdirSync(costCwd, { recursive: true });
	const costUiMutations = [];
	const costUi = {
		theme: { fg: (_color, text) => text, bold: (text) => text, getBgAnsi: () => "" },
		notify: () => {},
		setStatus: (...args) => costUiMutations.push(["status", args[0]]),
		setWidget: (...args) => costUiMutations.push(["widget", args[0]]),
	};
	const makeCostCtx = (sessionIdValue, ledgerRef, header = {}, mode = "tui", hasUI = true, sessionFile) => ({
		cwd: costCwd,
		mode,
		hasUI,
		ui: costUi,
		sessionManager: {
			getSessionId: () => sessionIdValue,
			getEntries: () => ledgerRef,
			getHeader: () => ({ type: "session", ...header }),
			getSessionFile: () => sessionFile,
		},
	});
	const readCostState = () => JSON.parse(readFileSync(join(costAgentDir, "state", "cost-guard.json"), "utf8"));
	const costCtx = makeCostCtx("cost-session", costLedger);
	costLedger.push(
		{ type: "message", message: { role: "assistant", provider: "magpie", model: "m1", usage: usageObj(0.2) }, timestamp: usageNow },
		{ type: "usage", kind: "guardian", provider: "magpie", model: "rainyun/ds", usage: usageObj(0.1), timestamp: usageNow },
	);
	const emitCost = (name, event, ctx = costCtx) => {
		for (const fn of costHandlers.get(name) ?? []) fn(event, ctx);
	};
	const emitSubagentEvent = (channel, payload) => {
		for (const fn of costEvents.get(channel) ?? []) fn(payload);
	};
	const costRecords = [{ id: "cost-agent-1", type: "worker", status: "running", outputFile: childSession }];
	globalThis[SERVICE_KEY] = {
		listAgents: () => costRecords,
		getRecord: (id) => costRecords.find((r) => r.id === id),
		abort: () => false,
	};
	emitCost("session_start", { type: "session_start" });
	costRecords[0].status = "completed";
	emitSubagentEvent("subagents:completed", { id: "cost-agent-1", status: "completed" });
	assert.equal(appendedUsage.length, 3, "child usage billed per provider/model");
	assert.ok(appendedUsage.every((r) => r.kind === "subagent" && r.note === childSession));
	assert.ok(Math.abs(appendedUsage.reduce((sum, r) => sum + r.usage.cost.total, 0) - 0.85) < 1e-9);
	const costState1 = readCostState();
	assert.ok(Math.abs(costState1.totalUsd - (0.2 + 0.1 + 0.85)) < 1e-9, "day total includes parent, guardian and subagent spend");
	assert.ok(Math.abs(costState1.sessions["cost-session"].usd - 1.15) < 1e-9, "per-session contribution recorded");
	emitSubagentEvent("subagents:completed", { id: "cost-agent-1", status: "completed" });
	assert.equal(appendedUsage.length, 3, "repeated completion does not double bill");
	writeFileSync(
		childSession,
		[...childBase, childLine({ type: "message", message: { role: "assistant", provider: "magpie", model: "m1", usage: usageObj(0.25) } })].join("\n") + "\n",
		"utf8",
	);
	emitSubagentEvent("subagents:resumed", { id: "cost-agent-1", status: "completed" });
	assert.equal(appendedUsage.length, 4, "resumed run bills only the new delta");
	assert.ok(Math.abs(appendedUsage[3].usage.cost.total - 0.25) < 1e-9);

	// message_end pending cost is notified but not persisted until the ledger holds the message
	emitCost("agent_start", {});
	emitCost("message_end", { message: { role: "assistant", usage: usageObj(0.5) } });
	assert.ok(Math.abs(readCostState().totalUsd - 1.4) < 1e-9, "pending message cost is not persisted before ledger flush");
	costLedger.push({ type: "message", message: { role: "assistant", provider: "magpie", model: "m1", usage: usageObj(0.5) }, timestamp: usageNow });
	emitCost("agent_settled", {});
	assert.ok(Math.abs(readCostState().totalUsd - 1.9) < 1e-9, "settled refresh persists the flushed message cost");

	// A -> B -> A same-day sessions never double count
	const ledgerB = [{ type: "message", message: { role: "assistant", provider: "magpie", model: "m1", usage: usageObj(0.3) }, timestamp: usageNow }];
	const ctxB = makeCostCtx("session-b", ledgerB);
	emitCost("session_start", { type: "session_start" }, ctxB);
	emitCost("message_end", { message: { role: "assistant", usage: usageObj(0.3) } }, ctxB);
	const stateB = readCostState();
	assert.ok(Math.abs(stateB.sessions["cost-session"].usd - 1.9) < 1e-9, "session A contribution preserved");
	assert.ok(Math.abs(stateB.sessions["session-b"].usd - 0.3) < 1e-9, "session B contribution recorded");
	emitCost("session_start", { type: "session_start" }, costCtx);
	const stateA2 = readCostState();
	assert.ok(Math.abs(stateA2.totalUsd - (1.9 + 0.3)) < 1e-9, "resuming session A replaces its contribution instead of adding again");

	// Child subagent session (parentSession = parent id) must never write the shared state file
	const childLedger = [{ type: "message", message: { role: "assistant", provider: "magpie", model: "m1", usage: usageObj(9) }, timestamp: usageNow }];
	const childCtx = makeCostCtx("child-session", childLedger, { parentSession: "cost-session" }, "print", false);
	const stateBeforeChild = readFileSync(join(costAgentDir, "state", "cost-guard.json"), "utf8");
	const mutationsBeforeChild = costUiMutations.length;
	emitCost("session_start", { type: "session_start" }, childCtx);
	emitCost("turn_start", {}, childCtx);
	emitCost("agent_start", {}, childCtx);
	emitCost("message_end", { message: { role: "assistant", usage: usageObj(9) } }, childCtx);
	emitCost("agent_settled", {}, childCtx);
	emitCost("session_shutdown", {}, childCtx);
	assert.equal(readFileSync(join(costAgentDir, "state", "cost-guard.json"), "utf8"), stateBeforeChild, "child session must not touch cost-guard.json");
	assert.equal(costUiMutations.length, mutationsBeforeChild, "child session must not touch root preview widget/status");
	emitSubagentEvent("subagents:completed", { id: "cost-agent-1", status: "completed" });
	assert.equal(appendedUsage.length, 4, "child session does not bill subagents");
	// Root session is still alive after child events: its next settled refresh keeps accumulating
	emitCost("agent_start", {}, costCtx);
	emitCost("message_end", { message: { role: "assistant", usage: usageObj(0.2) } }, costCtx);
	costLedger.push({ type: "message", message: { role: "assistant", provider: "magpie", model: "m1", usage: usageObj(0.2) }, timestamp: usageNow });
	emitCost("agent_settled", {}, costCtx);
	assert.ok(Math.abs(readCostState().sessions["cost-session"].usd - 2.1) < 1e-9, "root session keeps accounting after child events");

	// Forked session (parentSession = file path) excludes inherited ledger spend from its own contribution
	const forkLedger = [{ type: "message", message: { role: "assistant", provider: "magpie", model: "m1", usage: usageObj(1.0) }, timestamp: usageNow }];
	const forkCtx = makeCostCtx("fork-session", forkLedger, { parentSession: "/tmp/parent-session.jsonl" });
	emitCost("session_start", { type: "session_start" }, forkCtx);
	assert.ok(Math.abs(readCostState().sessions["fork-session"].usd) < 1e-9, "fork inherited spend excluded");
	forkLedger.push({ type: "message", message: { role: "assistant", provider: "magpie", model: "m1", usage: usageObj(0.4) }, timestamp: usageNow });
	emitCost("message_end", { message: { role: "assistant", usage: usageObj(0.4) } }, forkCtx);
	assert.ok(Math.abs(readCostState().sessions["fork-session"].usd - 0.4) < 1e-9, "fork counts only its own new spend");

	// Print-mode root session (no parentSession) still bills subagents
	const rootPrintLedger = [];
	const rootPrintCtx = makeCostCtx("print-root", rootPrintLedger, {}, "print", false);
	emitCost("session_start", { type: "session_start" }, rootPrintCtx);
	writeFileSync(childSession, [...childBase].join("\n") + "\n", "utf8");
	costRecords[0].status = "running";
	costRecords[0].status = "completed";
	emitSubagentEvent("subagents:completed", { id: "cost-agent-1", status: "completed" });
	assert.ok(appendedUsage.length > 4, "non-TUI root session still bills subagent usage");

	emitCost("session_shutdown", {}, rootPrintCtx);

	// Backfill: child sessions under <parent>/tasks/ are billed even when the completion event was missed
	const backfillParent = join(costTmp, "sessions", "parent-session.jsonl");
	mkdirSync(join(costTmp, "sessions", "parent-session", "tasks"), { recursive: true });
	const backfillChild = join(costTmp, "sessions", "parent-session", "tasks", "child-backfill.jsonl");
	writeFileSync(
		backfillChild,
		[childLine({ type: "message", message: { role: "assistant", provider: "magpie", model: "m1", usage: usageObj(0.6) } })].join("\n") + "\n",
		"utf8",
	);
	writeFileSync(backfillParent, JSON.stringify({ type: "session", version: 3, id: "backfill-session" }) + "\n", "utf8");
	const backfillChild2 = join(costTmp, "sessions", "parent-session", "tasks", "child-start.jsonl");
	writeFileSync(
		backfillChild2,
		[childLine({ type: "message", message: { role: "assistant", provider: "magpie", model: "m1", usage: usageObj(0.3) } })].join("\n") + "\n",
		"utf8",
	);
	const backfillCtx = makeCostCtx("backfill-session", costLedger, {}, "tui", true, backfillParent);
	emitCost("session_start", { type: "session_start" }, backfillCtx);
	await new Promise((resolve) => setTimeout(resolve, 20));
	const backfillEntries = appendedUsage.filter((r) => r.note === backfillChild);
	const startEntries = appendedUsage.filter((r) => r.note === backfillChild2);
	assert.equal(backfillEntries.length, 1, "session_start deferred backfill bills tasks directory child");
	assert.equal(startEntries.length, 1, "session_start deferred backfill covers every tasks child");
	assert.ok(Math.abs(backfillEntries[0].usage.cost.total - 0.6) < 1e-9);
	assert.ok(Math.abs(startEntries[0].usage.cost.total - 0.3) < 1e-9);
	// The service record pointing at the same child file must not bill it again.
	costRecords[0].outputFile = backfillChild;
	costRecords[0].status = "completed";
	const countAfterBackfill = appendedUsage.length;
	emitCost("agent_settled", {}, backfillCtx);
	assert.equal(appendedUsage.length, countAfterBackfill, "service record and tasks scan do not double bill the same file");
	emitCost("session_shutdown", {}, backfillCtx);
	if (previousAgentDirEnv === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = previousAgentDirEnv;
	rmSync(costTmp, { recursive: true, force: true });

console.log("all subagent-controls assertions passed");
JS
pass 'Subagent Controls 单元测试（配置、底部统一设置面板、可搜索模型选择与派发实时预览）'

# Native Pi jiti loader verification when Pi is installed
if [[ -f /usr/lib/node_modules/pi/packages/coding-agent/dist/core/extensions/loader.js ]]; then
  node --input-type=module - "$ROOT" <<'JS' || fail 'Pi 原生 jiti 扩展加载校验（subagent-controls）'
import assert from "node:assert/strict";
import { loadExtensions } from "/usr/lib/node_modules/pi/packages/coding-agent/dist/core/extensions/loader.js";

const root = process.argv[2];
const res = await loadExtensions([`${root}/pi/extensions/subagent-controls/index.ts`], root);
assert.equal(res.errors.length, 0, `extension load errors: ${JSON.stringify(res.errors)}`);
assert.equal(res.extensions.length, 1);
assert.ok(res.extensions[0].commands.has("subagent"), "Pi loaded /subagent command");
assert.ok(res.extensions[0].commands.has("subagent-model"), "Pi loaded /subagent-model command");
assert.ok((res.extensions[0].toolRenderers?.length ?? 0) >= 1, "Pi loaded subagent tool renderer");
JS
  pass 'Pi 原生 jiti 扩展加载零错误（subagent-controls）'
else
  skip 'Pi 原生 jiti 扩展加载零错误（subagent-controls）' '未安装系统 Pi 包'
fi

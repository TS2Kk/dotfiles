#!/usr/bin/env bash
set -euo pipefail
source "$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)/../lib/base-test.sh"

require_command node

node --input-type=module - "$ROOT" <<'JS' || fail 'Copy Format 单元测试（原文提取、剪贴板处理与键位配置）'
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const root = process.argv[2];
const loadMod = (rel) => import(pathToFileURL(join(root, rel)).href);

const { countRawLines, createCopyRawHandler, createTuiSelectionCopier, extractLastAssistantRawText } = await loadMod(
	"pi/extensions/copy-format/core.ts",
);

// 1) keybindings.json releases the shortcut key from app.message.copy but keeps built-in copy paths reachable
const keybindings = JSON.parse(readFileSync(join(root, "pi/keybindings.json"), "utf8"));
assert.equal(keybindings["app.message.copy"], "ctrl+alt+c");
assert.notEqual(keybindings["app.message.copy"], "ctrl+shift+c");

// 2) Extraction mirrors getLastAssistantText() and keeps raw Markdown untouched
const longCommand =
	"sudo install -Dm755 system-files/usr/local/sbin/thinkpad-charge-release.sh /usr/local/sbin/thinkpad-charge-release.sh --with-a-very-long-trailing-argument-that-exceeds-narrow-terminal-width";
const rawText = [
	"说明如下：",
	"",
	"```sh",
	`  ${longCommand}`,
	"sudo systemctl daemon-reload",
	"```",
	"",
	"`inline` **bold** text",
].join("\n");

const branch = [
	{ type: "message", id: "u1", message: { role: "user", content: "hi" } },
	{
		type: "message",
		id: "a1",
		message: {
			role: "assistant",
			stopReason: "stop",
			content: [
				{ type: "thinking", thinking: "ignored" },
				{ type: "text", text: rawText },
			],
		},
	},
	{ type: "message", id: "t1", message: { role: "toolResult", content: [{ type: "text", text: "out" }] } },
	// Aborted message without text is skipped, so the earlier normal reply stays copyable
	{
		type: "message",
		id: "a2",
		message: { role: "assistant", stopReason: "aborted", content: [{ type: "toolCall", id: "call-1" }] },
	},
];

const extracted = extractLastAssistantRawText(branch);
assert.equal(extracted, rawText, "raw Markdown must be preserved verbatim");
assert.ok(extracted.includes(longCommand), "long code line must not be wrapped");
assert.equal(countRawLines(extracted), rawText.split("\n").length);

// Projected messages (buildSessionProjection().messages) use bare message objects
const projectedMessages = [
	{ role: "user", content: "hi" },
	{
		role: "assistant",
		stopReason: "stop",
		content: [
			{ type: "thinking", thinking: "ignored" },
			{ type: "text", text: rawText },
		],
	},
	{ role: "toolResult", content: [{ type: "text", text: "out" }] },
	{ role: "assistant", stopReason: "aborted", content: [{ type: "toolCall", id: "call-1" }] },
];
assert.equal(extractLastAssistantRawText(projectedMessages), rawText);

// A failed turn that still produced partial text is still eligible, matching built-in behavior
assert.equal(
	extractLastAssistantRawText([
		{ type: "message", id: "a3", message: { role: "assistant", stopReason: "error", content: [{ type: "text", text: "部分输出" }] } },
	]),
	"部分输出",
);
assert.equal(extractLastAssistantRawText([]), undefined);
assert.equal(
	extractLastAssistantRawText([
		{ type: "message", id: "a4", message: { role: "assistant", stopReason: "aborted", content: [{ type: "text", text: "   " }] } },
	]),
	undefined,
);
assert.equal(extractLastAssistantRawText("not-an-array"), undefined);

// 3) Handler prefers buildSessionProjection().messages (same view as built-in /copy)
const copied = [];
const notices = [];
const ui = { notify: (message, level) => notices.push({ message, level }) };
const ctx = {
	ui,
	sessionManager: {
		buildSessionProjection: () => ({ messages: projectedMessages }),
		buildContextEntries: () => {
			throw new Error("buildContextEntries should not be used when projection exists");
		},
		getBranch: () => {
			throw new Error("getBranch should not be used when projection exists");
		},
	},
};
const handler = createCopyRawHandler(async (text) => {
	copied.push(text);
});
await handler(ctx);
assert.deepEqual(copied, [rawText]);
assert.equal(notices.length, 1);
assert.equal(notices[0].level, "info");
assert.match(notices[0].message, new RegExp(`^已复制原文（${rawText.split("\n").length} 行）$`));

// 4) Falls back to buildContextEntries when projection is unavailable or throws
copied.length = 0;
notices.length = 0;
await handler({
	ui,
	sessionManager: {
		buildSessionProjection: () => {
			throw new Error("projection unavailable");
		},
		buildContextEntries: () => branch,
	},
});
assert.deepEqual(copied, [rawText]);

// 5) Missing assistant text warns without touching the clipboard
copied.length = 0;
notices.length = 0;
await handler({ ui, sessionManager: { buildSessionProjection: () => ({ messages: [] }) } });
assert.equal(copied.length, 0);
assert.equal(notices[0].level, "warning");

// 6) Clipboard errors surface as an error notice
notices.length = 0;
const failingHandler = createCopyRawHandler(async () => {
	throw new Error("Clipboard unavailable");
});
await failingHandler(ctx);
assert.equal(notices[0].level, "error");
assert.ok(notices[0].message.includes("Clipboard unavailable"));

// 7) Handler tolerates a throwing session manager
copied.length = 0;
notices.length = 0;
await handler({
	ui,
	sessionManager: {
		buildSessionProjection: () => {
			throw new Error("boom");
		},
		buildContextEntries: () => {
			throw new Error("boom");
		},
		getBranch: () => {
			throw new Error("boom");
		},
	},
});
assert.equal(copied.length, 0);
assert.equal(notices[0].level, "warning");

// 8) Selection copy takes priority when a fullscreen selection exists
let selectionCopies = 0;
const selectionHandler = createCopyRawHandler(
	async (text) => {
		copied.push(text);
	},
	async () => {
		selectionCopies += 1;
		return true;
	},
);
copied.length = 0;
notices.length = 0;
await selectionHandler(ctx);
assert.equal(selectionCopies, 1);
assert.equal(copied.length, 0, "raw message copy must not run when selection was handled");
assert.equal(notices.length, 0, "selection copy relies on builtin TUI flash");

// No active selection falls back to raw assistant Markdown
copied.length = 0;
const fallbackHandler = createCopyRawHandler(
	async (text) => {
		copied.push(text);
	},
	async () => false,
);
await fallbackHandler(ctx);
assert.deepEqual(copied, [rawText]);

// Selection copy errors abort without leaking into raw copy
copied.length = 0;
notices.length = 0;
const failedSelectionHandler = createCopyRawHandler(
	async (text) => {
		copied.push(text);
	},
	async () => {
		throw new Error("selection boom");
	},
);
await failedSelectionHandler(ctx);
assert.equal(copied.length, 0);
assert.equal(notices[0].level, "error");
assert.ok(notices[0].message.includes("selection boom"));

// 9) createTuiSelectionCopier mirrors app.message.copy selection gating
let tuiCalls = 0;
const activeTui = {
	hasActiveSelection: () => true,
	getCopyOnSelect: () => false,
	copyActiveSelectionToClipboard: async () => {
		tuiCalls += 1;
		return true;
	},
};
assert.equal(await createTuiSelectionCopier(() => activeTui)(), true);
assert.equal(tuiCalls, 1);
assert.equal(
	await createTuiSelectionCopier(() => ({ ...activeTui, hasActiveSelection: () => false }))(),
	false,
);
let copyOnSelectCalls = 0;
assert.equal(
	await createTuiSelectionCopier(() => ({
		...activeTui,
		getCopyOnSelect: () => true,
		copyActiveSelectionToClipboard: async () => {
			copyOnSelectCalls += 1;
			return true;
		},
	}))(),
	false,
	"copyOnSelect mode keeps app.message.copy on raw assistant text",
);
assert.equal(copyOnSelectCalls, 0, "copyOnSelect mode must not re-copy the selection");
assert.equal(await createTuiSelectionCopier(() => undefined)(), false);
// TUI copy failures are terminal flashes; the selection path still handled the key
assert.equal(
	await createTuiSelectionCopier(() => ({
		hasActiveSelection: () => true,
		getCopyOnSelect: () => false,
		copyActiveSelectionToClipboard: async () => false,
	}))(),
	true,
);

console.log("all copy-format assertions passed");
JS
pass 'Copy Format 单元测试（原文提取、剪贴板处理与键位配置）'

# Native Pi jiti loader verification when Pi is installed
if [[ -f /usr/lib/node_modules/pi/packages/coding-agent/dist/core/extensions/loader.js ]]; then
  node --input-type=module - "$ROOT" <<'JS' || fail 'Pi 原生 jiti 扩展加载校验（copy-format）'
import assert from "node:assert/strict";
import { join } from "node:path";
import { KeybindingsManager } from "/usr/lib/node_modules/pi/packages/coding-agent/dist/core/keybindings.js";
import { loadExtensions } from "/usr/lib/node_modules/pi/packages/coding-agent/dist/core/extensions/loader.js";
import { ExtensionRunner } from "/usr/lib/node_modules/pi/packages/coding-agent/dist/core/extensions/runner.js";

const root = process.argv[2];
const res = await loadExtensions([`${root}/pi/extensions/copy-format/index.ts`], root);
assert.equal(res.errors.length, 0, `extension load errors: ${JSON.stringify(res.errors)}`);
assert.equal(res.extensions.length, 1);
const shortcuts = [...res.extensions[0].shortcuts.values()];
assert.equal(shortcuts.length, 1, "copy-format registers exactly one shortcut");
const shortcutKey = "ctrl+shift+c";
assert.equal(shortcuts[0].shortcut, shortcutKey);
assert.equal(typeof shortcuts[0].handler, "function");
assert.ok(res.extensions[0].handlers.has("session_start"), "copy-format installs the TUI probe on session_start");
assert.ok(res.extensions[0].handlers.has("session_shutdown"), "copy-format clears active TUI on shutdown");

// Wiring: session_start probe captures the TUI, selection wins, dispose drops it
let widgetFactory;
await res.extensions[0].handlers.get("session_start")[0]({}, {
	mode: "tui",
	ui: {
		setWidget(key, factory) {
			assert.equal(key, "copy-format-probe");
			widgetFactory = factory;
		},
	},
});
assert.equal(typeof widgetFactory, "function");
let selectionCopyCalls = 0;
const probeComponent = widgetFactory({
	hasActiveSelection: () => true,
	getCopyOnSelect: () => false,
	copyActiveSelectionToClipboard: async () => {
		selectionCopyCalls += 1;
		return true;
	},
});
const shortcutHandler = [...res.extensions[0].shortcuts.values()][0].handler;
await shortcutHandler({
	ui: { notify() {} },
	sessionManager: { buildSessionProjection: () => ({ messages: [] }) },
});
assert.equal(selectionCopyCalls, 1, "shortcut handler must use the captured TUI selection");
probeComponent.dispose?.();
const afterDisposeNotices = [];
await shortcutHandler({
	ui: { notify: (message, level) => afterDisposeNotices.push({ message, level }) },
	sessionManager: { buildSessionProjection: () => ({ messages: [] }) },
});
assert.equal(selectionCopyCalls, 1, "disposed probe must not trigger selection copy");
assert.equal(afterDisposeNotices[0]?.level, "warning");

// Real keybindings.json parses cleanly, binds built-in copy to its fallback key, and leaves the shortcut key free
const { bindings, error } = KeybindingsManager.loadFromFile(join(root, "pi/keybindings.json"));
assert.equal(error, undefined);
const keybindings = new KeybindingsManager(bindings);
assert.deepEqual(keybindings.getConflicts(), []);
const resolved = keybindings.getEffectiveConfig();
assert.equal(resolved["app.message.copy"], "ctrl+alt+c");
const normalizedShortcut = shortcutKey.toLowerCase();
const actionsOnShortcut = Object.entries(resolved).flatMap(([action, value]) => {
	const keys = Array.isArray(value) ? value : [value];
	return keys.some((key) => typeof key === "string" && key.toLowerCase() === normalizedShortcut) ? [action] : [];
});
assert.deepEqual(actionsOnShortcut, [], `shortcut key must not stay bound to builtin actions: ${actionsOnShortcut}`);

const runner = new ExtensionRunner(res.extensions, {}, root, undefined, undefined);
const activeShortcuts = runner.getShortcuts(resolved);
assert.ok(activeShortcuts.has(normalizedShortcut), "extension shortcut survives builtin conflict check");
assert.deepEqual(runner.getShortcutDiagnostics(), []);
JS
  pass 'Pi 原生 jiti 扩展加载零错误（copy-format）'
else
  skip 'Pi 原生 jiti 扩展加载零错误（copy-format）' '未安装系统 Pi 包'
fi

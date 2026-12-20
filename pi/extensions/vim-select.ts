import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { decodePrintableKey, isKeyRelease, matchesKey } from "@earendil-works/pi-tui";

interface InputLike {
	prompt?: string;
	focused?: boolean;
	getValue?: () => string;
}

interface FocusableLike {
	constructor?: { name?: string };
	capturesViewportInput?: boolean;
	autocompleteState?: unknown;
	autocompleteList?: unknown;
	getText?: () => string;
	submenuComponent?: FocusableLike | null;
	activeComponent?: FocusableLike | null;
	searchInput?: InputLike;
	getSearchInput?: () => InputLike | undefined;
	searchEnabled?: boolean;
	mode?: string;
	scope?: string;
	scopedModelItems?: unknown[];
	labelInput?: unknown;
	sessionList?: {
		searchInput?: InputLike;
		confirmingDeletePath?: string | null;
	};
	treeList?: {
		searchQuery?: string;
	};
	resourceList?: {
		searchInput?: InputLike;
	};
}

interface TuiLike {
	focusedComponent?: FocusableLike | null;
	requestRender(): void;
}

interface SelectorContext {
	focused: FocusableLike;
	target: FocusableLike;
	inSubmenu: boolean;
	searchInput: InputLike | undefined;
	searchable: boolean;
}

const EXCLUDED_INPUT_CLASSES = new Set([
	"Input",
	"ExtensionInputComponent",
	"ExtensionEditorComponent",
	"LoginDialogComponent",
	"LabelInput",
]);

const EXTRA_SELECTOR_CLASSES = new Set([
	"ThinkingSelectorComponent",
	"ThemeSelectorComponent",
	"ConfigSelectorComponent",
	"TrustSelectorComponent",
	"ExtensionSelectorComponent",
]);

function isEditorComponent(comp: FocusableLike): boolean {
	return typeof comp.getText === "function" || "autocompleteState" in comp;
}

function isAutocompleteOpen(comp: FocusableLike | null | undefined): boolean {
	return Boolean(comp && isEditorComponent(comp) && comp.autocompleteState && comp.autocompleteList);
}

function extractPrintable(data: string): string | undefined {
	const decoded = decodePrintableKey(data);
	if (decoded !== undefined) return decoded;
	if (!data || data.startsWith("\x1b")) return undefined;
	for (let i = 0; i < data.length; i++) {
		const code = data.charCodeAt(i);
		if (code < 0x20 || code === 0x7f) return undefined;
	}
	return data;
}

function findSearchInfo(target: FocusableLike): { searchInput: InputLike | undefined; searchable: boolean } {
	const directInput =
		target.searchInput ??
		(typeof target.getSearchInput === "function" ? target.getSearchInput() : undefined) ??
		target.sessionList?.searchInput ??
		target.resourceList?.searchInput;
	if (directInput && typeof directInput.getValue === "function") {
		if ("searchEnabled" in target && target.searchEnabled === false) {
			return { searchInput: undefined, searchable: false };
		}
		return { searchInput: directInput, searchable: true };
	}
	if (typeof target.treeList?.searchQuery === "string") {
		return { searchInput: undefined, searchable: true };
	}
	return { searchInput: undefined, searchable: false };
}

function resolveSelectorContext(focused: FocusableLike | null | undefined): SelectorContext | null {
	if (!focused) return null;
	if (isEditorComponent(focused)) return null;

	const className = focused.constructor?.name ?? "";
	if (EXCLUDED_INPUT_CLASSES.has(className)) return null;

	// Never intercept while typing a session rename, delete confirmation, or tree label.
	if (className === "SessionSelectorComponent") {
		if (focused.mode === "rename") return null;
		if (focused.sessionList?.confirmingDeletePath != null) return null;
	}
	if (className === "TreeSelectorComponent" && focused.labelInput != null) {
		return null;
	}

	const isSelector = focused.capturesViewportInput === true || EXTRA_SELECTOR_CLASSES.has(className);
	if (!isSelector) return null;

	let target: FocusableLike = focused;
	let inSubmenu = false;
	if (focused.submenuComponent) {
		target = focused.submenuComponent;
		inSubmenu = true;
		if (target.activeComponent) {
			target = target.activeComponent;
		}
	}

	const { searchInput, searchable } = findSearchInfo(target);
	return { focused, target, inSubmenu, searchInput, searchable };
}

export default function vimSelect(pi: ExtensionAPI) {
	let activeTui: TuiLike | undefined;
	let unsubInput: (() => void) | undefined;
	let lastTarget: FocusableLike | null = null;
	let searchMode = false;

	function applySearchVisuals(input: InputLike | undefined, inSearch: boolean): void {
		if (!input) return;
		input.prompt = inSearch ? "/ " : "> ";
		input.focused = inSearch;
	}

	function syncTarget(selectorCtx: SelectorContext | null): void {
		const nextTarget = selectorCtx?.target ?? null;
		if (nextTarget === lastTarget) {
			if (selectorCtx?.searchInput) {
				applySearchVisuals(selectorCtx.searchInput, searchMode);
			}
			return;
		}
		lastTarget = nextTarget;
		searchMode = false;
		if (selectorCtx?.searchInput) {
			applySearchVisuals(selectorCtx.searchInput, false);
		}
	}

	function handleHorizontal(selectorCtx: SelectorContext, dir: "left" | "right"): { consume?: boolean; data?: string } {
		const { focused, target, inSubmenu, searchable } = selectorCtx;
		const focusedName = focused.constructor?.name ?? "";

		if (inSubmenu) {
			if (dir === "left") return { data: "\x1b" };
			return { consume: true };
		}

		if (focusedName === "SettingsList") {
			if (dir === "right") return { data: "\r" };
			return { consume: true };
		}

		if (focusedName === "ModelSelectorComponent") {
			const hasScope = Array.isArray(focused.scopedModelItems) && focused.scopedModelItems.length > 0;
			if (!hasScope) return { consume: true };
			const desired = dir === "left" ? "all" : "scoped";
			return focused.scope !== desired ? { data: "\t" } : { consume: true };
		}

		if (focusedName === "SessionSelectorComponent") {
			const desired = dir === "left" ? "current" : "all";
			return focused.scope !== desired ? { data: "\t" } : { consume: true };
		}

		if (focusedName === "TreeSelectorComponent") {
			// Matches app.tree.foldOrUp (ctrl+left) / app.tree.unfoldOrDown (ctrl+right)
			return { data: dir === "left" ? "\x1b[1;5D" : "\x1b[1;5C" };
		}

		if (searchable || target.searchEnabled) {
			return { consume: true };
		}
		return { data: dir === "left" ? "\x1b[D" : "\x1b[C" };
	}

	function attachInput(ctx: ExtensionContext): void {
		unsubInput?.();
		unsubInput = undefined;
		if (ctx.mode !== "tui") return;

		unsubInput = ctx.ui.onTerminalInput((data: string) => {
			if (isKeyRelease(data)) return undefined;

			const focused = activeTui?.focusedComponent;

			// Editor autocomplete: keep typing & Tab completion native; allow Ctrl+J/Ctrl+K navigation.
			if (isAutocompleteOpen(focused)) {
				syncTarget(null);
				if (matchesKey(data, "ctrl+j")) return { data: "\x1b[B" };
				if (matchesKey(data, "ctrl+k")) return { data: "\x1b[A" };
				return undefined;
			}

			const selectorCtx = resolveSelectorContext(focused);
			syncTarget(selectorCtx);
			if (!selectorCtx) return undefined;

			// Search mode: pass typing through; Esc returns to Normal mode; Ctrl+J/K still navigate.
			if (searchMode) {
				if (matchesKey(data, "escape")) {
					searchMode = false;
					applySearchVisuals(selectorCtx.searchInput, false);
					activeTui?.requestRender();
					return { consume: true };
				}
				if (matchesKey(data, "ctrl+j")) return { data: "\x1b[B" };
				if (matchesKey(data, "ctrl+k")) return { data: "\x1b[A" };
				return undefined;
			}

			// Normal mode: Vim hjkl navigation + `/` to enter search.
			if (matchesKey(data, "j")) return { data: "\x1b[B" };
			if (matchesKey(data, "k")) return { data: "\x1b[A" };
			if (matchesKey(data, "h")) return handleHorizontal(selectorCtx, "left");
			if (matchesKey(data, "l")) return handleHorizontal(selectorCtx, "right");

			if (selectorCtx.searchable && matchesKey(data, "/")) {
				searchMode = true;
				applySearchVisuals(selectorCtx.searchInput, true);
				activeTui?.requestRender();
				return { consume: true };
			}

			// In Normal mode on searchable selectors, keep stray printable characters out of the search box.
			if (selectorCtx.searchable) {
				const printable = extractPrintable(data);
				if (printable !== undefined) {
					if (printable === " ") return undefined;
					if (
						selectorCtx.focused.constructor?.name === "TreeSelectorComponent" &&
						(printable === "L" || printable === "T")
					) {
						return undefined;
					}
					return { consume: true };
				}
			}

			return undefined;
		});
	}

	function attachProbe(ctx: ExtensionContext): void {
		if (ctx.mode !== "tui") return;
		ctx.ui.setWidget("vim-select-probe", (tui) => {
			activeTui = tui as unknown as TuiLike;
			attachInput(ctx);
			return {
				render(): string[] {
					syncTarget(resolveSelectorContext(activeTui?.focusedComponent));
					return [];
				},
				invalidate() {},
				dispose() {
					unsubInput?.();
					unsubInput = undefined;
					lastTarget = null;
					searchMode = false;
				},
			};
		});
	}

	for (const ev of ["session_start", "session_switch", "session_tree", "session_fork"] as const) {
		pi.on(ev, (_event, ctx) => {
			attachProbe(ctx);
		});
	}

	pi.on("session_shutdown", () => {
		unsubInput?.();
		unsubInput = undefined;
		lastTarget = null;
		searchMode = false;
	});
}

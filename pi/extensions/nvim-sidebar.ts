import { execFile } from "node:child_process";
import {
	closeSync,
	mkdirSync,
	openSync,
	readdirSync,
	readFileSync,
	readSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, extname, join, relative, sep } from "node:path";
import type { ExtensionAPI, ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import type { Component, TUI, TuiMouseEvent, TuiMouseEventResult } from "@earendil-works/pi-tui";
import {
	compositeTuiLine,
	HStack,
	isViewportTUI,
	matchesKey,
	ScrollView,
	sliceByColumn,
	truncateToWidth,
	visibleWidth,
	VStack,
} from "@earendil-works/pi-tui";

const OWNER_SYM = Symbol.for("pi.nvim-sidebar.owner");
const ORIGINAL_SYM = Symbol.for("pi.nvim-sidebar.original");
const SELECTION_ADAPTER_SYM = Symbol.for("pi.nvim-sidebar.selection-adapter");
const USAGE_STATUS_EVENT = "subscription-usage/status/v1";
const MAGPIE_CODEX_QUOTA_ID = "magpie-codex-plus";

const STATE_PATH = join(homedir(), ".pi", "agent", "state", "nvim-sidebar.json");
const AUTH_PATH = join(homedir(), ".pi", "agent", "auth.json");
const MODELS_PATH = join(homedir(), ".pi", "agent", "models.json");

const DEFAULT_WIDTH = 30;
const MIN_WIDTH = 22;
const MAX_WIDTH = 56;
const COMPACT_WIDTH = 24;
const MIN_MAIN_WIDTH = 64;
const MAX_TREE_ENTRIES = 220;
const MAX_DIR_DEPTH = 6;
const QUOTA_POLL_MS = 5 * 60 * 1000;
const GIT_POLL_MS = 15 * 1000;
const SGR_MOUSE_RE = /^\x1b\[<(\d+);(\d+);(\d+)([Mm])$/;

const IGNORED_DIRS = new Set([
	".git",
	"node_modules",
	".next",
	"dist",
	"build",
	"target",
	"__pycache__",
	".venv",
	"venv",
	".cache",
	".turbo",
]);

type SidebarTab = "files" | "git" | "sessions";

interface PersistedState {
	width?: number;
	showHidden?: boolean;
	quotaCardCollapsed?: boolean;
	quotaProviders?: Record<string, boolean>;
}

interface GitFileStatus {
	path: string;
	code: string; // M, A, D, R, ?
	added: number;
	deleted: number;
}

interface GitSnapshot {
	isRepo: boolean;
	branch: string;
	ahead: number;
	behind: number;
	files: GitFileStatus[];
	byPath: Map<string, GitFileStatus>;
	dirtyDirs: Set<string>;
}

interface TreeEntry {
	relPath: string;
	displayName: string;
	isDir: boolean;
	depth: number;
	isLast: boolean;
	ancestorHasMore: boolean[];
}

interface SessionSummary {
	filePath: string;
	id: string;
	title: string;
	mtimeMs: number;
	isCurrent: boolean;
}

interface UsageStatusWindow {
	kind: string;
	label: string;
	remainingPercent: number;
	usedPercent: number;
	displayPercent: number;
	resetCountdown?: string;
	resetAt?: number;
}

interface UsageStatusEvent {
	v: 1;
	status: "ready" | "unavailable";
	providerId?: string;
	capturedAt?: number;
	displayMode?: "remaining" | "used";
	windows?: UsageStatusWindow[];
}

interface QuotaProviderSummary {
	id: string;
	label: string;
	kind: "subscription" | "balance";
	windows?: UsageStatusWindow[];
	balanceText?: string;
	detailText?: string;
}

interface MagpieQuotaFetchResult {
	summaries: QuotaProviderSummary[];
	presentIds: string[];
}

interface TodoTask {
	id: number;
	subject: string;
	description?: string;
	activeForm?: string;
	status: "pending" | "in_progress" | "completed" | "deleted";
	blockedBy?: number[];
}

type RowAction =
	| { kind: "header-click" }
	| { kind: "tab-bar" }
	| { kind: "toggle-dir"; relPath: string }
	| { kind: "pick-file"; relPath: string }
	| { kind: "open-sessions" }
	| { kind: "toggle-todos-card" }
	| { kind: "open-todos-modal" }
	| { kind: "quota-header" }
	| { kind: "open-quota-menu" }
	| { kind: "quota-provider"; providerId: string; primary: "expand" | "expand-card" | "refresh" }
	| { kind: "toggle-quota-visible"; providerId: string }
	| { kind: "refresh-quota" };

type SidebarRoot = HStack & {
	[OWNER_SYM]?: string;
	[ORIGINAL_SYM]?: Component;
};

type ViewportLike = TUI & {
	layoutRoot?: Component;
	setLayoutRoot(component: Component | undefined): void;
	terminal: { columns: number; rows: number };
};

interface SelectionPoint {
	scrollView?: boolean;
	column?: number;
}

interface SelectionState {
	start?: SelectionPoint;
	end?: SelectionPoint;
}

interface SelectionColumnsResult {
	start: number;
	end: number;
}

type GetSelectionColumnsFn = (
	this: SelectionAdapterHost,
	line: number,
	row: number,
	selection: SelectionState | undefined,
	minColumn: number,
	maxColumn: number,
) => SelectionColumnsResult;

type ApplySelectionFn = (
	this: SelectionAdapterHost,
	screen: string[],
	layout: unknown,
) => string[];

type SelectionAdapterHost = ViewportLike & {
	hasOverlay?: () => boolean;
	hasActiveSelection?: () => boolean;
	resetTextSelection?: () => void;
	copyActiveSelectionToClipboard?: () => Promise<boolean>;
	getSelectionColumns?: GetSelectionColumnsFn;
	applySelection?: ApplySelectionFn;
};

interface SelectionAdapterRecord {
	ownGetDescriptor?: PropertyDescriptor;
	ownApplyDescriptor?: PropertyDescriptor;
	ownCopyDescriptor?: PropertyDescriptor;
}

function findPropertyOwner(
	obj: object,
	name: string,
): { owner: object; descriptor: PropertyDescriptor } | undefined {
	let current: object | null = obj;
	while (current && current !== Object.prototype) {
		const descriptor = Object.getOwnPropertyDescriptor(current, name);
		if (descriptor) return { owner: current, descriptor };
		current = Object.getPrototypeOf(current) as object | null;
	}
	return undefined;
}

function prioritizeInputHandler(tui: unknown, handler: unknown): void {
	const listeners = (tui as { inputListeners?: Set<unknown> } | undefined)?.inputListeners;
	if (!(listeners instanceof Set) || !listeners.delete(handler)) return;
	const rest = [...listeners];
	listeners.clear();
	listeners.add(handler);
	for (const listener of rest) listeners.add(listener);
}

interface AuthEntry {
	type?: string;
	key?: string;
	access?: string;
	accountId?: string;
}

function clamp(n: number, min: number, max: number): number {
	return Math.max(min, Math.min(max, n));
}

function loadState(): PersistedState {
	try {
		const raw = readFileSync(STATE_PATH, "utf8");
		const parsed = JSON.parse(raw) as PersistedState;
		return typeof parsed === "object" && parsed ? parsed : {};
	} catch {
		return {};
	}
}

function saveState(state: PersistedState): void {
	try {
		mkdirSync(dirname(STATE_PATH), { recursive: true });
		writeFileSync(STATE_PATH, JSON.stringify(state, null, 2) + "\n", { mode: 0o600 });
	} catch {
		// ignore persistence errors
	}
}

function loadAuthState(): { entries: Record<string, AuthEntry>; readFailed: boolean } {
	try {
		const raw = readFileSync(AUTH_PATH, "utf8");
		const parsed = JSON.parse(raw) as Record<string, AuthEntry>;
		return { entries: typeof parsed === "object" && parsed ? parsed : {}, readFailed: false };
	} catch (error) {
		const code = (error as { code?: string } | undefined)?.code;
		return { entries: {}, readFailed: code !== "ENOENT" };
	}
}

function padLine(text: string, width: number): string {
	if (width <= 0) return "";
	const clipped = truncateToWidth(text, width, "…");
	const w = visibleWidth(clipped);
	return w < width ? clipped + " ".repeat(width - w) : clipped;
}

function leftRight(left: string, right: string, width: number): string {
	if (width <= 0) return "";
	const rW = visibleWidth(right);
	if (rW === 0) return padLine(left, width);
	if (rW >= width) return padLine(right, width);
	const lRoom = Math.max(1, width - rW - 1);
	const lClipped = truncateToWidth(left, lRoom, "…");
	const gap = Math.max(1, width - visibleWidth(lClipped) - rW);
	return lClipped + " ".repeat(gap) + right;
}

function formatAge(mtimeMs: number): string {
	const diffSec = Math.max(0, Math.floor((Date.now() - mtimeMs) / 1000));
	if (diffSec < 60) return "now";
	const mins = Math.floor(diffSec / 60);
	if (mins < 60) return `${mins}m`;
	const hrs = Math.floor(mins / 60);
	if (hrs < 24) return `${hrs}h`;
	return `${Math.floor(hrs / 24)}d`;
}

function formatCountdownMs(ms: number): string | undefined {
	if (!Number.isFinite(ms) || ms <= 0) return undefined;
	const mins = Math.floor(ms / 60_000);
	if (mins < 1) return "<1m";
	const days = Math.floor(mins / 1440);
	const hrs = Math.floor((mins % 1440) / 60);
	const remMins = mins % 60;
	if (days > 0) return hrs > 0 ? `${days}d${hrs}h` : `${days}d`;
	if (hrs > 0) return remMins > 0 ? `${hrs}h${remMins}m` : `${hrs}h`;
	return `${remMins}m`;
}

function fileIcon(name: string): { icon: string; role: "accent" | "warning" | "success" | "muted" | "error" | "text" } {
	const lower = name.toLowerCase();
	if (lower === "dockerfile" || lower.startsWith("dockerfile.")) return { icon: "", role: "accent" };
	if (lower === "makefile" || lower === "justfile") return { icon: "", role: "warning" };
	if (lower.startsWith(".git")) return { icon: "", role: "error" };
	if (lower.startsWith(".env")) return { icon: "", role: "warning" };
	if (lower === "license" || lower.startsWith("license.")) return { icon: "󰿃", role: "muted" };
	switch (extname(lower)) {
		case ".ts":
		case ".tsx":
		case ".mts":
			return { icon: "", role: "accent" };
		case ".js":
		case ".jsx":
		case ".mjs":
		case ".cjs":
			return { icon: "", role: "warning" };
		case ".py":
			return { icon: "", role: "accent" };
		case ".lua":
			return { icon: "", role: "accent" };
		case ".json":
		case ".jsonc":
			return { icon: "", role: "warning" };
		case ".md":
		case ".mdx":
			return { icon: "", role: "accent" };
		case ".sh":
		case ".bash":
		case ".zsh":
			return { icon: "", role: "success" };
		case ".rs":
			return { icon: "", role: "warning" };
		case ".go":
			return { icon: "", role: "accent" };
		case ".c":
		case ".h":
			return { icon: "", role: "accent" };
		case ".cc":
		case ".cpp":
		case ".hpp":
			return { icon: "", role: "accent" };
		case ".toml":
		case ".yaml":
		case ".yml":
		case ".conf":
		case ".ini":
		case ".service":
		case ".rules":
			return { icon: "", role: "muted" };
		case ".html":
			return { icon: "", role: "error" };
		case ".css":
		case ".scss":
			return { icon: "", role: "accent" };
		case ".tsv":
		case ".csv":
		case ".txt":
			return { icon: "󰈙", role: "muted" };
		default:
			return { icon: "󰈙", role: "muted" };
	}
}

function cwdToSessionDir(cwd: string): string {
	const slug = `--${cwd.replace(/^\/+/, "").replace(/[\/:\\]/g, "-")}--`;
	return join(homedir(), ".pi", "agent", "sessions", slug);
}

function readHeadChunk(filePath: string, maxBytes = 8192): string {
	let fd: number | undefined;
	try {
		fd = openSync(filePath, "r");
		const buf = Buffer.alloc(maxBytes);
		const n = readSync(fd, buf, 0, maxBytes, 0);
		return buf.subarray(0, n).toString("utf8");
	} catch {
		return "";
	} finally {
		if (fd !== undefined) {
			try {
				closeSync(fd);
			} catch {
				// ignore
			}
		}
	}
}

function extractSessionTitle(filePath: string): string {
	const chunk = readHeadChunk(filePath);
	if (!chunk) return "(empty)";
	let fallbackTitle = "";
	for (const rawLine of chunk.split("\n")) {
		if (!rawLine.trim()) continue;
		try {
			const obj = JSON.parse(rawLine) as Record<string, unknown>;
			if (obj.type === "session_info" && typeof obj.name === "string" && obj.name.trim()) {
				return obj.name.trim();
			}
			if (!fallbackTitle && obj.type === "message") {
				const msg = obj.message as Record<string, unknown> | undefined;
				if (msg?.role === "user") {
					const content = msg.content;
					if (typeof content === "string" && content.trim()) {
						fallbackTitle = content.trim().replace(/\s+/g, " ");
					} else if (Array.isArray(content)) {
						for (const part of content) {
							if (
								part &&
								typeof part === "object" &&
								(part as Record<string, unknown>).type === "text" &&
								typeof (part as Record<string, unknown>).text === "string"
							) {
								const t = ((part as Record<string, unknown>).text as string).trim().replace(/\s+/g, " ");
								if (t) {
									fallbackTitle = t;
									break;
								}
							}
						}
					}
				}
			}
		} catch {
			// truncated final line expected
		}
	}
	return fallbackTitle || basename(filePath, ".jsonl");
}

function loadProjectSessions(cwd: string, currentSessionId: string | undefined): SessionSummary[] {
	const dir = cwdToSessionDir(cwd);
	let entries: string[];
	try {
		entries = readdirSync(dir).filter((f) => f.endsWith(".jsonl"));
	} catch {
		return [];
	}

	const items: SessionSummary[] = [];
	for (const name of entries) {
		const full = join(dir, name);
		try {
			const st = statSync(full);
			const idPart = name.replace(/\.jsonl$/, "").split("_").pop() ?? name;
			items.push({
				filePath: full,
				id: idPart,
				title: extractSessionTitle(full),
				mtimeMs: st.mtimeMs,
				isCurrent: Boolean(currentSessionId && (idPart === currentSessionId || name.includes(currentSessionId))),
			});
		} catch {
			// skip unreadable
		}
	}
	items.sort((a, b) => b.mtimeMs - a.mtimeMs);
	return items.slice(0, 30);
}

function runGit(cwd: string, args: string[]): Promise<string | undefined> {
	return new Promise((resolve) => {
		execFile(
			"git",
			["-c", "core.quotepath=false", ...args],
			{ cwd, timeout: 2500, maxBuffer: 512 * 1024 },
			(err, stdout) => {
				if (err) resolve(undefined);
				else resolve(stdout);
			},
		);
	});
}

async function fetchGitSnapshot(cwd: string): Promise<GitSnapshot> {
	const empty: GitSnapshot = {
		isRepo: false,
		branch: "",
		ahead: 0,
		behind: 0,
		files: [],
		byPath: new Map(),
		dirtyDirs: new Set(),
	};

	const statusOut = await runGit(cwd, ["status", "--porcelain=v1", "-b"]);
	if (statusOut === undefined) return empty;

	const lines = statusOut.split("\n").filter((l) => l.length > 0);
	let branch = "";
	let ahead = 0;
	let behind = 0;
	const files: GitFileStatus[] = [];
	const byPath = new Map<string, GitFileStatus>();
	const dirtyDirs = new Set<string>();

	for (const line of lines) {
		if (line.startsWith("## ")) {
			const header = line.slice(3);
			const branchPart = header.split("...")[0] ?? "";
			branch = branchPart.replace(/^No commits yet on /, "").trim();
			const aheadMatch = /ahead (\d+)/.exec(header);
			const behindMatch = /behind (\d+)/.exec(header);
			if (aheadMatch) ahead = Number(aheadMatch[1]);
			if (behindMatch) behind = Number(behindMatch[1]);
			continue;
		}
		if (line.length < 4) continue;
		const x = line[0];
		const y = line[1];
		let filePath = line.slice(3).trim();
		if (filePath.includes(" -> ")) {
			filePath = filePath.split(" -> ").pop() ?? filePath;
		}
		filePath = filePath.replace(/^"|"$/g, "");
		const isUntrackedDir = filePath.endsWith("/");
		const cleanPath = isUntrackedDir ? filePath.slice(0, -1) : filePath;
		let code = "M";
		if (x === "?" && y === "?") code = "?";
		else if (x === "A" || y === "A") code = "A";
		else if (x === "D" || y === "D") code = "D";
		else if (x === "R" || y === "R") code = "R";

		const item: GitFileStatus = { path: cleanPath, code, added: 0, deleted: 0 };
		files.push(item);
		byPath.set(cleanPath, item);
		if (isUntrackedDir) dirtyDirs.add(cleanPath);

		const parts = cleanPath.split("/");
		for (let i = 1; i < parts.length; i++) {
			dirtyDirs.add(parts.slice(0, i).join("/"));
		}
	}

	const [unstaged, staged] = await Promise.all([
		runGit(cwd, ["diff", "--numstat"]),
		runGit(cwd, ["diff", "--cached", "--numstat"]),
	]);

	for (const output of [unstaged, staged]) {
		if (!output) continue;
		for (const row of output.split("\n")) {
			const parts = row.split("\t");
			if (parts.length < 3) continue;
			const add = Number(parts[0]);
			const del = Number(parts[1]);
			const p = parts[2];
			const target = byPath.get(p);
			if (target) {
				if (Number.isFinite(add)) target.added += add;
				if (Number.isFinite(del)) target.deleted += del;
			}
		}
	}

	return { isRepo: true, branch, ahead, behind, files, byPath, dirtyDirs };
}

function listDirFiltered(dirPath: string, showHidden: boolean): { dirs: string[]; files: string[] } {
	let dirents;
	try {
		dirents = readdirSync(dirPath, { withFileTypes: true });
	} catch {
		return { dirs: [], files: [] };
	}

	const dirs: string[] = [];
	const files: string[] = [];
	for (const d of dirents) {
		if (!showHidden && d.name.startsWith(".")) continue;
		if (d.isDirectory()) {
			if (IGNORED_DIRS.has(d.name)) continue;
			dirs.push(d.name);
		} else if (d.isFile() || d.isSymbolicLink()) {
			files.push(d.name);
		}
	}
	dirs.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)); // case_sensitive like nvim-tree
	files.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
	return { dirs, files };
}

/** Builds an nvim-tree style tree with indent markers and `group_empty = true`. */
function buildNvimTree(
	cwd: string,
	expandedDirs: ReadonlySet<string>,
	showHidden: boolean,
): TreeEntry[] {
	const result: TreeEntry[] = [];

	function walk(dirPath: string, depth: number, ancestorHasMore: boolean[]): void {
		if (depth > MAX_DIR_DEPTH || result.length >= MAX_TREE_ENTRIES) return;
		const { dirs, files } = listDirFiltered(dirPath, showHidden);
		const total = dirs.length + files.length;

		let idx = 0;
		for (const name of dirs) {
			if (result.length >= MAX_TREE_ENTRIES) return;
			const isLast = idx === total - 1;
			idx++;

			// nvim-tree `group_empty = true`: collapse single-child empty folder chains
			let full = join(dirPath, name);
			let label = name;
			let chainDepth = 0;
			while (chainDepth < 4) {
				const child = listDirFiltered(full, showHidden);
				if (child.dirs.length === 1 && child.files.length === 0) {
					const nextName = child.dirs[0];
					full = join(full, nextName);
					label = `${label}/${nextName}`;
					chainDepth++;
				} else {
					break;
				}
			}

			const rel = relative(cwd, full).split(sep).join("/");
			result.push({
				relPath: rel,
				displayName: label,
				isDir: true,
				depth,
				isLast,
				ancestorHasMore,
			});

			if (expandedDirs.has(rel)) {
				walk(full, depth + 1, [...ancestorHasMore, !isLast]);
			}
		}

		for (const name of files) {
			if (result.length >= MAX_TREE_ENTRIES) return;
			const isLast = idx === total - 1;
			idx++;
			const full = join(dirPath, name);
			const rel = relative(cwd, full).split(sep).join("/");
			result.push({
				relPath: rel,
				displayName: name,
				isDir: false,
				depth,
				isLast,
				ancestorHasMore,
			});
		}
	}

	walk(cwd, 0, []);
	return result;
}

async function fetchJsonWithTimeout(
	url: string,
	headers: Record<string, string>,
	redirect: RequestRedirect = "follow",
): Promise<unknown | undefined> {
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), 5000);
	try {
		const res = await fetch(url, { headers, redirect, signal: controller.signal });
		if (!res.ok) return undefined;
		return await res.json();
	} catch {
		return undefined;
	} finally {
		clearTimeout(timer);
	}
}

async function fetchDeepSeekSummary(apiKey: string): Promise<QuotaProviderSummary | undefined> {
	const raw = (await fetchJsonWithTimeout("https://api.deepseek.com/user/balance", {
		Authorization: `Bearer ${apiKey}`,
		Accept: "application/json",
	})) as { balance_infos?: Array<{ currency?: string; total_balance?: string }> } | undefined;
	const infos = raw?.balance_infos ?? [];
	const chosen = infos.find((x) => Number(x.total_balance) > 0) ?? infos[0];
	if (!chosen?.total_balance) return undefined;
	const sym = chosen.currency === "CNY" ? "¥" : "$";
	return {
		id: "deepseek",
		label: "DeepSeek",
		kind: "balance",
		balanceText: `${sym}${Number(chosen.total_balance).toFixed(2)}`,
	};
}

async function fetchOpenRouterSummary(apiKey: string): Promise<QuotaProviderSummary | undefined> {
	const raw = (await fetchJsonWithTimeout("https://openrouter.ai/api/v1/credits", {
		Authorization: `Bearer ${apiKey}`,
		Accept: "application/json",
	})) as { data?: { total_credits?: number; total_usage?: number } } | undefined;
	const d = raw?.data;
	if (!d || typeof d.total_credits !== "number" || typeof d.total_usage !== "number") return undefined;
	const left = Math.max(0, d.total_credits - d.total_usage);
	return {
		id: "openrouter",
		label: "OpenRouter",
		kind: "balance",
		balanceText: `$${left.toFixed(2)}`,
	};
}

async function fetchMoonshotSummary(apiKey: string): Promise<QuotaProviderSummary | undefined> {
	const raw = (await fetchJsonWithTimeout("https://api.moonshot.cn/v1/users/me/balance", {
		Authorization: `Bearer ${apiKey}`,
		Accept: "application/json",
	})) as { data?: { available_balance?: number } } | undefined;
	const bal = raw?.data?.available_balance;
	if (typeof bal !== "number") return undefined;
	return {
		id: "moonshot",
		label: "Moonshot",
		kind: "balance",
		balanceText: `¥${bal.toFixed(2)}`,
	};
}

function parseResetAtMs(value: unknown): number | undefined {
	if (typeof value === "string") {
		const ms = Date.parse(value);
		return Number.isNaN(ms) ? undefined : ms;
	}
	if (typeof value === "number" && Number.isFinite(value)) {
		return value > 1e12 ? value : value * 1000;
	}
	return undefined;
}

async function fetchOpenCodeGoDirect(apiKey: string): Promise<QuotaProviderSummary | undefined> {
	const raw = (await fetchJsonWithTimeout("https://opencode.ai/zen/go/v1/usage", {
		Authorization: `Bearer ${apiKey}`,
		Accept: "application/json",
	})) as Record<string, unknown> | undefined;
	if (!raw) return undefined;
	const usage =
		raw.usage && typeof raw.usage === "object" && !Array.isArray(raw.usage)
			? (raw.usage as Record<string, unknown>)
			: raw;

	const windows: UsageStatusWindow[] = [];
	const now = Date.now();
	const specs: Array<{ keys: string[]; label: string; kind: string }> = [
		{ keys: ["rolling", "fiveHour"], label: "5h", kind: "hourly" },
		{ keys: ["weekly"], label: "1w", kind: "weekly" },
		{ keys: ["monthly"], label: "1m", kind: "monthly" },
	];
	for (const s of specs) {
		const bucket = s.keys
			.map((key) => usage[key])
			.find((value): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value));
		if (!bucket) continue;
		if (typeof bucket.status === "string" && bucket.status !== "ok" && bucket.status !== "rate-limited") continue;
		const used =
			typeof bucket.percent === "number"
				? bucket.percent
				: typeof bucket.usedPercent === "number"
					? bucket.usedPercent
					: undefined;
		if (used === undefined || !Number.isFinite(used)) continue;
		const clampedUsed = clamp(used, 0, 100);
		const resetAt = parseResetAtMs(bucket.resetsAt);
		const resetSec = typeof bucket.resetInSec === "number" ? Math.max(0, bucket.resetInSec) : undefined;
		windows.push({
			kind: s.kind,
			label: s.label,
			usedPercent: clampedUsed,
			remainingPercent: 100 - clampedUsed,
			displayPercent: clampedUsed,
			resetAt,
			resetCountdown:
				resetAt !== undefined
					? formatCountdownMs(resetAt - now)
					: resetSec !== undefined
						? formatCountdownMs(resetSec * 1000)
						: undefined,
		});
	}
	if (windows.length === 0) return undefined;
	return {
		id: "opencode-go",
		label: "Go",
		kind: "subscription",
		windows,
	};
}

function loopbackMagpieQuotaUrl(baseUrl: unknown): string | undefined {
	if (typeof baseUrl !== "string" || !baseUrl.trim()) return undefined;
	const base = URL.parse(baseUrl);
	if (!base || !["http:", "https:"].includes(base.protocol) || base.username || base.password) return undefined;
	if (!["127.0.0.1", "localhost", "[::1]"].includes(base.hostname)) return undefined;
	return new URL("/v1/magpie/quotas", base).href;
}

function magpieCodexQuotaUrl(model: ExtensionContext["model"]): string | undefined {
	if (model?.provider !== "magpie" || !model.id.startsWith("codex/")) return undefined;
	return loopbackMagpieQuotaUrl(model.baseUrl);
}

function discoverMagpieQuotaUrl(model: ExtensionContext["model"]): {
	url?: string;
	readFailed: boolean;
} {
	const activeUrl = magpieCodexQuotaUrl(model);
	if (activeUrl) return { url: activeUrl, readFailed: false };
	try {
		const raw = JSON.parse(readFileSync(MODELS_PATH, "utf8")) as {
			providers?: Record<string, { baseUrl?: unknown }>;
		};
		return { url: loopbackMagpieQuotaUrl(raw?.providers?.magpie?.baseUrl), readFailed: false };
	} catch (error) {
		const code = (error as { code?: string } | undefined)?.code;
		return { readFailed: code !== "ENOENT" };
	}
}

function sanitizeQuotaText(value: string, maxLength = 32): string {
	return value.replace(/[\u0000-\u001f\u007f-\u009f]/g, "").trim().slice(0, maxLength);
}

function parseMagpieQuotaWindow(
	bucket: { name?: unknown; used?: unknown; remaining?: unknown; resetsAt?: unknown },
): UsageStatusWindow | undefined {
	const rawName = typeof bucket.name === "string" ? bucket.name : "";
	const usedRaw = typeof bucket.used === "number" && Number.isFinite(bucket.used) ? clamp(bucket.used, 0, 100) : undefined;
	const remainingRaw =
		typeof bucket.remaining === "number" && Number.isFinite(bucket.remaining)
			? clamp(bucket.remaining, 0, 100)
			: undefined;
	const used = usedRaw ?? (remainingRaw !== undefined ? 100 - remainingRaw : undefined);
	const remaining = remainingRaw ?? (usedRaw !== undefined ? 100 - usedRaw : undefined);
	if (used === undefined || remaining === undefined) return undefined;
	const lower = rawName.toLowerCase();
	let kind = "quota";
	let label = sanitizeQuotaText(rawName.slice(0, 3), 6) || "win";
	if (lower.includes("hour") || lower.includes("rolling")) {
		kind = "hourly";
		label = "5h";
	} else if (lower.includes("week") || lower.includes("7 day")) {
		kind = "weekly";
		label = "1w";
	} else if (lower.includes("month") || lower.includes("30 day")) {
		kind = "monthly";
		label = "1m";
	} else if (lower.includes("day") || lower.includes("24h")) {
		kind = "daily";
		label = "1d";
	}
	return {
		kind,
		label,
		usedPercent: used,
		remainingPercent: remaining,
		displayPercent: used,
		resetAt: parseResetAtMs(bucket.resetsAt),
	};
}

async function fetchMagpieQuotas(url: string): Promise<MagpieQuotaFetchResult | undefined> {
	const raw = (await fetchJsonWithTimeout(url, { Accept: "application/json" }, "error")) as {
		data?: Array<{
			provider?: string;
			kind?: string;
			name?: string;
			plan?: string;
			balance?: string;
			last?: boolean;
			readAt?: string;
			lastServedAt?: string;
			windows?: Array<{ name?: unknown; used?: unknown; remaining?: unknown; resetsAt?: unknown }>;
		}>;
	} | undefined;
	if (!raw || !Array.isArray(raw.data)) return undefined;
	const accounts = raw.data;
	const summaryMap = new Map<string, QuotaProviderSummary>();
	const addSummary = (summary: QuotaProviderSummary) => {
		if (!summaryMap.has(summary.id)) summaryMap.set(summary.id, summary);
	};
	const presentIds = new Set<string>();
	const latestServe = (timestamp?: string) => (typeof timestamp === "string" ? Date.parse(timestamp) || 0 : 0);
	const entryTimestamp = (entry: { readAt?: string; lastServedAt?: string; last?: boolean } | undefined) =>
		(entry?.last === true ? 1_000_000_000_000 : 0) +
		Math.max(latestServe(entry?.readAt), latestServe(entry?.lastServedAt));
	const codexAccount = accounts
		.filter((entry) => entry?.provider === "codex" && entry.kind === "subscription" && entry.plan === "plus")
		.sort((a, b) => latestServe(b.lastServedAt) - latestServe(a.lastServedAt))[0];
	if (codexAccount) {
		presentIds.add(MAGPIE_CODEX_QUOTA_ID);
		const windows: UsageStatusWindow[] = [];
		const buckets = Array.isArray(codexAccount.windows) ? codexAccount.windows : [];
		for (const [name, label, kind] of [["5 hours", "5h", "hourly"], ["7 days", "7d", "weekly"]]) {
			const bucket = buckets.find((window) => window?.name === name);
			if (typeof bucket?.remaining !== "number" || !Number.isFinite(bucket.remaining)) continue;
			const remaining = clamp(bucket.remaining, 0, 100);
			windows.push({
				kind,
				label,
				usedPercent: 100 - remaining,
				remainingPercent: remaining,
				displayPercent: 100 - remaining,
				resetAt: parseResetAtMs(bucket.resetsAt),
			});
		}
		addSummary({
			id: MAGPIE_CODEX_QUOTA_ID,
			label: "GPT Plus",
			kind: "subscription",
			windows,
			detailText: windows.length === 0 ? "No data" : undefined,
		});
	}

	const goEntries = accounts
		.filter((entry) => entry?.provider === "opencode-go")
		.sort((a, b) => entryTimestamp(b) - entryTimestamp(a));
	if (goEntries.length > 0) {
		presentIds.add("opencode-go");
		let windows: UsageStatusWindow[] = [];
		for (const entry of goEntries) {
			if (!Array.isArray(entry.windows)) continue;
			const parsed = entry.windows
				.map(parseMagpieQuotaWindow)
				.filter((window): window is UsageStatusWindow => window !== undefined);
			if (parsed.length > windows.length) windows = parsed;
		}
		if (windows.length > 0) {
			addSummary({
				id: "opencode-go",
				label: "Go",
				kind: "subscription",
				windows,
			});
		}
	}

	// Magpie balance accounts (DeepSeek, Rainyun, ...). Prefer the last/latest entry per provider.
	const balanceByProvider = new Map<string, { balanceText: string; label: string; score: number }>();
	for (const entry of accounts) {
		if (!entry || entry.kind !== "balance" || typeof entry.provider !== "string" || !entry.provider) continue;
		if (typeof entry.balance !== "string" || !sanitizeQuotaText(entry.balance)) continue;
		const shortLabel = providerShortLabel(entry.provider);
		const label =
			shortLabel !== entry.provider.slice(0, 10)
				? shortLabel
				: typeof entry.name === "string" && sanitizeQuotaText(entry.name)
					? sanitizeQuotaText(entry.name)
					: shortLabel;
		const score = entryTimestamp(entry);
		const previous = balanceByProvider.get(entry.provider);
		if (!previous || score >= previous.score) {
			balanceByProvider.set(entry.provider, {
				balanceText: sanitizeQuotaText(entry.balance, 24),
				label: sanitizeQuotaText(label, 24) || shortLabel,
				score,
			});
		}
	}
	for (const [id, info] of balanceByProvider) {
		presentIds.add(id);
		addSummary({ id, label: info.label, kind: "balance", balanceText: info.balanceText });
	}

	// Other Magpie subscription/plan entries (e.g. Grok).
	const otherWindows = new Map<string, { label: string; windows: UsageStatusWindow[]; score: number }>();
	for (const entry of accounts) {
		if (!entry || typeof entry.provider !== "string" || !entry.provider) continue;
		if (entry.provider === "codex" || entry.provider === "opencode-go") continue;
		if (entry.kind !== "subscription" && entry.kind !== "plan") continue;
		if (!Array.isArray(entry.windows)) continue;
		const parsed = entry.windows
			.map(parseMagpieQuotaWindow)
			.filter((window): window is UsageStatusWindow => window !== undefined);
		if (parsed.length === 0) continue;
		const rawLabel =
			typeof entry.name === "string" && sanitizeQuotaText(entry.name)
				? sanitizeQuotaText(entry.name)
				: providerShortLabel(entry.provider);
		const label = sanitizeQuotaText(rawLabel, 24) || providerShortLabel(entry.provider);
		const score = entryTimestamp(entry);
		const previous = otherWindows.get(entry.provider);
		if (!previous || score > previous.score || (score === previous.score && parsed.length > previous.windows.length)) {
			otherWindows.set(entry.provider, { label, windows: parsed, score });
		}
	}
	for (const [id, info] of otherWindows) {
		presentIds.add(id);
		addSummary({ id, label: info.label, kind: "subscription", windows: info.windows });
	}

	return { summaries: [...summaryMap.values()], presentIds: [...presentIds] };
}

function providerShortLabel(providerId: string | undefined): string {
	switch (providerId) {
		case "opencode-go":
			return "Go";
		case "openai-codex":
			return "Codex";
		case "openai":
			return "OpenAI";
		case "anthropic":
		case "claude-bridge":
			return "Claude";
		case "deepseek":
			return "DeepSeek";
		case "rainyun":
			return "Rainyun";
		case "kimi-coding":
			return "Kimi";
		case "xai":
		case "grok":
			return "Grok";
		case "google":
		case "google-gemini-cli":
			return "Gemini";
		case "openrouter":
			return "OpenRouter";
		default:
			return providerId ? providerId.slice(0, 10) : "Quota";
	}
}

function renderProgressBar(remainingPct: number, barWidth: number, theme: Theme): string {
	const clamped = clamp(remainingPct, 0, 100);
	const filled = Math.round((clamped / 100) * barWidth);
	const empty = Math.max(0, barWidth - filled);
	const used = 100 - clamped;
	const role = used >= 90 ? "error" : used >= 70 ? "warning" : "success";
	return theme.fg(role, "█".repeat(filled)) + theme.fg("border", "░".repeat(empty));
}

class SidebarScroll extends ScrollView {
	override scrollBy(lines: number): number {
		super.scrollBy(lines);
		return 0;
	}
}

class VerticalRule implements Component {
	private getTheme: () => Theme | undefined;
	private getRows: () => number;
	private isDragging: () => boolean;

	constructor(
		getTheme: () => Theme | undefined,
		getRows: () => number,
		isDragging: () => boolean,
	) {
		this.getTheme = getTheme;
		this.getRows = getRows;
		this.isDragging = isDragging;
	}

	render(_width: number): string[] {
		const theme = this.getTheme();
		const rows = Math.max(1, this.getRows());
		const dragging = this.isDragging();
		const role = dragging ? "accent" : "borderMuted";
		const bar = dragging ? "┃" : "│";
		const glyph = theme ? `${theme.fg(role, bar)} ` : `${bar} `;
		return Array.from({ length: rows }, () => glyph);
	}

	invalidate(): void {}
}

class InteractivePane implements Component {
	private build: (width: number) => Array<{ text: string; action?: RowAction }>;
	private onAction: (action: RowAction, event: TuiMouseEvent, width: number) => void;
	private actions: Array<RowAction | undefined> = [];
	private lastWidth = 30;

	constructor(
		build: (width: number) => Array<{ text: string; action?: RowAction }>,
		onAction: (action: RowAction, event: TuiMouseEvent, width: number) => void,
	) {
		this.build = build;
		this.onAction = onAction;
	}

	render(width: number): string[] {
		this.lastWidth = width;
		const rows = this.build(width);
		this.actions = rows.map((r) => r.action);
		return rows.map((r) => padLine(r.text, width));
	}

	handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
		if (event.button !== "left" || (event.type !== "press" && event.type !== "click")) {
			return undefined;
		}
		const action = this.actions[event.y];
		if (!action) return undefined;
		if (event.type === "press") return { handled: true, render: false };
		if ((event.clickCount ?? 1) === 1) this.onAction(action, event, this.lastWidth);
		return { handled: true, render: true };
	}

	invalidate(): void {}
}

function unwrapStale(root: Component): Component {
	let current = root;
	const seen = new Set<Component>();
	while (current && !seen.has(current)) {
		seen.add(current);
		const orig = (current as SidebarRoot)[ORIGINAL_SYM];
		if (!orig) break;
		current = orig;
	}
	return current;
}

export default function nvimSidebarExtension(pi: ExtensionAPI): void {
	const instanceId = `nvim-sidebar-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
	const saved = loadState();

	let enabled = true;
	let desiredWidth = clamp(
		typeof saved.width === "number" ? Math.round(saved.width) : DEFAULT_WIDTH,
		MIN_WIDTH,
		MAX_WIDTH,
	);
	let showHidden = typeof saved.showHidden === "boolean" ? saved.showHidden : false;
	let quotaCardCollapsed = saved.quotaCardCollapsed === true;
	const quotaProviderPrefs: Record<string, boolean> = {};
	if (
		saved.quotaProviders &&
		typeof saved.quotaProviders === "object" &&
		!Array.isArray(saved.quotaProviders)
	) {
		for (const [id, value] of Object.entries(saved.quotaProviders)) {
			if (id && typeof value === "boolean") quotaProviderPrefs[id] = value;
		}
	}
	let activeTab: SidebarTab = "files";
	const expandedDirs = new Set<string>();
	const quotaExpandedState = new Map<string, boolean>();
	let quotaMenuOpen = false;

	let activeCtx: ExtensionContext | undefined;
	let sessionEpoch = 0;
	let activeTui: ViewportLike | undefined;
	let activeTheme: Theme | undefined;
	let mountedWrapper: SidebarRoot | undefined;
	let syncScheduled = false;
	let unsubInput: (() => void) | undefined;
	let mouseResizeHandler: ((data: string) => { consume?: boolean; data?: string } | undefined) | undefined;

	// Mouse drag resize state
	let draggingDivider = false;
	let currentRenderedWidth = 0;

	let gitState: GitSnapshot = {
		isRepo: false,
		branch: "",
		ahead: 0,
		behind: 0,
		files: [],
		byPath: new Map(),
		dirtyDirs: new Set(),
	};
	let fileTree: TreeEntry[] = [];
	let sessions: SessionSummary[] = [];

	// Quota & Balance state
	let activeUsageEvent: UsageStatusEvent | undefined;
	let quotaCatalog = new Map<string, QuotaProviderSummary>();
	let quotaStale = new Set<string>();
	let quotaInitialized = false;
	let quotaRefreshId = 0;
	let lastMagpieQuotaUrl: string | undefined;
	let lastMagpieQuotaIds = new Set<string>();

	// Todo state (synced from rpiv-todo branch entries & tool results)
	let todoTasks: TodoTask[] = [];
	let todoCardCollapsed = false;
	let todoModalOpen = false;

	let gitTimer: ReturnType<typeof setInterval> | undefined;
	let quotaTimer: ReturnType<typeof setInterval> | undefined;
	let refreshDebounce: ReturnType<typeof setTimeout> | undefined;

	function persistPrefs(): void {
		const state: PersistedState = { width: desiredWidth, showHidden, quotaCardCollapsed };
		if (Object.keys(quotaProviderPrefs).length > 0) {
			state.quotaProviders = { ...quotaProviderPrefs };
		}
		saveState(state);
	}

	function magpieRouteQuotaId(model: ExtensionContext["model"]): string | undefined {
		if (model?.provider !== "magpie" || !model.id) return undefined;
		const [route] = model.id.split("/");
		switch (route) {
			case "codex":
				return magpieCodexQuotaUrl(model) ? MAGPIE_CODEX_QUOTA_ID : undefined;
			case "opencode-go":
				return "opencode-go";
			case "deepseek":
				return "deepseek";
			case "rainyun":
				return "rainyun";
			case "grok":
				return "grok";
			default:
				return undefined;
		}
	}

	function activeQuotaProviderId(model = activeCtx?.model): string | undefined {
		const routed = magpieRouteQuotaId(model);
		if (routed) return routed;
		const eventId = activeUsageEvent?.status === "ready" ? activeUsageEvent.providerId : undefined;
		if (eventId && eventId === model?.provider) return eventId;
		return model?.provider;
	}

	function isQuotaProviderEnabled(id: string): boolean {
		const pref = quotaProviderPrefs[id];
		return typeof pref === "boolean" ? pref : id === activeQuotaProviderId();
	}

	function isQuotaProviderExpanded(id: string): boolean {
		const override = quotaExpandedState.get(id);
		return override ?? id === activeQuotaProviderId();
	}

	function toggleQuotaProviderVisible(id: string): void {
		const enabled = !isQuotaProviderEnabled(id);
		// JSON preserves insertion order for provider names. Re-enabling moves the entry to the end.
		if (enabled) delete quotaProviderPrefs[id];
		quotaProviderPrefs[id] = enabled;
		persistPrefs();
		requestRender();
	}

	function requestRender(): void {
		try {
			activeTui?.requestRender();
		} catch {
			// ignore
		}
	}

	function rebuildTree(cwd?: string): void {
		const target = cwd ?? activeCtx?.cwd;
		if (!target) return;
		fileTree = buildNvimTree(target, expandedDirs, showHidden);
	}

	async function refreshGitAndTree(): Promise<void> {
		const ctx = activeCtx;
		if (!ctx || ctx.mode !== "tui") return;
		const epoch = sessionEpoch;
		const cwd = ctx.cwd;
		const sessionId = ctx.sessionManager.getSessionId();
		const nextGit = await fetchGitSnapshot(cwd);
		// Epoch changes on session start/switch/shutdown (including /reload).
		if (epoch !== sessionEpoch) return;
		gitState = nextGit;
		rebuildTree(cwd);
		sessions = loadProjectSessions(cwd, sessionId);
		requestRender();
	}

	function scheduleRefresh(delayMs = 250): void {
		if (refreshDebounce) clearTimeout(refreshDebounce);
		refreshDebounce = setTimeout(() => {
			refreshDebounce = undefined;
			void refreshGitAndTree();
		}, delayMs);
	}

	async function refreshAllQuotas(): Promise<void> {
		const epoch = sessionEpoch;
		const refreshId = ++quotaRefreshId;
		const model = activeCtx?.model;
		const isCurrentRefresh = () => epoch === sessionEpoch && refreshId === quotaRefreshId;
		const fetched = new Map<string, QuotaProviderSummary>();
		const fetchedPriority = new Map<string, number>();
		const attempted = new Set<string>();
		const tasks: Array<Promise<void>> = [];
		const merge = (summary: QuotaProviderSummary, priority = 1) => {
			if ((fetchedPriority.get(summary.id) ?? -1) > priority) return;
			fetched.set(summary.id, summary);
			fetchedPriority.set(summary.id, priority);
		};

		// Keep the active subscription provider's previous sample stale-capable when its live event is unavailable.
		const modelProvider = model?.provider;
		const previousActiveSub =
			modelProvider && quotaCatalog.get(modelProvider)?.kind === "subscription"
				? quotaCatalog.get(modelProvider)
				: undefined;
		if (previousActiveSub) attempted.add(previousActiveSub.id);

		// 1. Magpie quota endpoint (GPT Plus and OpenCode Go plan)
		const magpieDiscovery = discoverMagpieQuotaUrl(model);
		const magpieUrl = magpieDiscovery.url;
		let dropMagpieCache = false;
		let magpieResult: MagpieQuotaFetchResult | undefined;
		const previousMagpieQuotaIds = lastMagpieQuotaIds;
		let nextMagpieQuotaIds: Set<string> | undefined;
		if (magpieUrl) {
			if (lastMagpieQuotaUrl && lastMagpieQuotaUrl !== magpieUrl) dropMagpieCache = true;
			tasks.push(
				fetchMagpieQuotas(magpieUrl).then((result) => {
					if (!result) return;
					magpieResult = result;
					for (const summary of result.summaries) merge(summary);
				}),
			);
		} else if (magpieDiscovery.readFailed) {
			for (const id of lastMagpieQuotaIds) {
				if (quotaCatalog.has(id)) attempted.add(id);
			}
		}

		const authState = loadAuthState();
		const auth = authState.entries;
		if (authState.readFailed) {
			for (const id of ["deepseek", "openrouter", "moonshot", "opencode-go"]) {
				if (quotaCatalog.has(id)) attempted.add(id);
			}
		}

		// 3. Balance providers (only shown when the endpoint returns valid data)
		const dsKey = auth.deepseek?.key?.trim() || process.env.DEEPSEEK_API_KEY?.trim();
		if (dsKey) {
			attempted.add("deepseek");
			tasks.push(
				fetchDeepSeekSummary(dsKey).then((s) => {
					if (s) merge(s, 2);
				}),
			);
		}
		const orKey = auth.openrouter?.key?.trim() || process.env.OPENROUTER_API_KEY?.trim();
		if (orKey) {
			attempted.add("openrouter");
			tasks.push(
				fetchOpenRouterSummary(orKey).then((s) => {
					if (s) merge(s, 2);
				}),
			);
		}
		const msKey = auth.moonshot?.key?.trim() || process.env.MOONSHOT_API_KEY?.trim();
		if (msKey) {
			attempted.add("moonshot");
			tasks.push(
				fetchMoonshotSummary(msKey).then((s) => {
					if (s) merge(s, 2);
				}),
			);
		}

		// 4. OpenCode Go is always fetched directly when a key exists, even while active.
		const goKey = auth["opencode-go"]?.key?.trim() || process.env.OPENCODE_API_KEY?.trim();
		if (goKey) {
			attempted.add("opencode-go");
			tasks.push(
				fetchOpenCodeGoDirect(goKey).then((s) => {
					if (s) merge(s, 2);
				}),
			);
		}

		await Promise.allSettled(tasks);
		if (!isCurrentRefresh()) return;

		if (magpieUrl) {
			if (magpieResult) {
				nextMagpieQuotaIds = new Set(magpieResult.presentIds);
				for (const id of magpieResult.presentIds) attempted.add(id);
			} else {
				for (const id of previousMagpieQuotaIds) {
					if (quotaCatalog.has(id)) attempted.add(id);
				}
			}
		}

		const next = new Map<string, QuotaProviderSummary>();
		const stale = new Set<string>();
		for (const id of attempted) {
			const fresh = fetched.get(id);
			if (fresh) {
				next.set(id, fresh);
			} else {
				if (dropMagpieCache && previousMagpieQuotaIds.has(id) && !(id === "opencode-go" && goKey)) continue;
				const prev = quotaCatalog.get(id);
				if (prev) {
					next.set(id, prev);
					stale.add(id);
				}
			}
		}

		// Re-apply the latest subscription event at commit time so an event arriving
		// during the network refresh is not overwritten by an older snapshot.
		const latestModel = activeCtx?.model;
		const latestEvent = activeUsageEvent;
		if (
			latestEvent?.status === "ready" &&
			latestEvent.providerId &&
			latestEvent.windows?.length &&
			(!latestModel || latestEvent.providerId === latestModel.provider)
		) {
			next.set(latestEvent.providerId, {
				id: latestEvent.providerId,
				label: providerShortLabel(latestEvent.providerId),
				kind: "subscription",
				windows: latestEvent.windows,
			});
			stale.delete(latestEvent.providerId);
		} else if (latestModel?.provider) {
			const prevSub = quotaCatalog.get(latestModel.provider);
			if (prevSub?.kind === "subscription" && !next.has(prevSub.id)) {
				next.set(prevSub.id, prevSub);
				stale.add(prevSub.id);
			}
		}
		if (magpieUrl) lastMagpieQuotaUrl = magpieUrl;
		if (nextMagpieQuotaIds) lastMagpieQuotaIds = nextMagpieQuotaIds;
		quotaCatalog = next;
		quotaStale = stale;
		quotaInitialized = true;
		requestRender();
	}

	function handleRowAction(action: RowAction, event: TuiMouseEvent, width: number): void {
		if (
			quotaMenuOpen &&
			action.kind !== "quota-header" &&
			action.kind !== "open-quota-menu" &&
			action.kind !== "toggle-quota-visible" &&
			action.kind !== "quota-provider" &&
			action.kind !== "refresh-quota"
		) {
			quotaMenuOpen = false;
			requestRender();
		}
		if (action.kind === "header-click") {
			void refreshGitAndTree();
			void refreshAllQuotas();
			return;
		}
		if (action.kind === "tab-bar") {
			// Hit-test exact tab region: " Files  Git(N)  Sess      .* "
			if (event.x >= width - 4) {
				showHidden = !showHidden;
				persistPrefs();
				rebuildTree();
				requestRender();
				return;
			}
			if (event.x <= 6) {
				activeTab = "files";
			} else if (event.x <= 15) {
				activeTab = "git";
			} else {
				activeTab = "sessions";
				if (activeCtx) {
					sessions = loadProjectSessions(activeCtx.cwd, activeCtx.sessionManager.getSessionId());
				}
			}
			requestRender();
			return;
		}
		if (action.kind === "toggle-dir") {
			if (expandedDirs.has(action.relPath)) expandedDirs.delete(action.relPath);
			else expandedDirs.add(action.relPath);
			rebuildTree();
			requestRender();
			return;
		}
		if (action.kind === "pick-file") {
			if (!activeCtx) return;
			const current = activeCtx.ui.getEditorText();
			if (!current.trim()) {
				activeCtx.ui.setEditorText(`/view ${action.relPath}`);
				activeCtx.ui.notify(`Press Enter to view ${action.relPath}`, "info");
			} else {
				const sepSpace = current.endsWith(" ") ? "" : " ";
				activeCtx.ui.setEditorText(`${current}${sepSpace}@${action.relPath} `);
			}
			return;
		}
		if (action.kind === "open-sessions") {
			if (!activeCtx) return;
			activeCtx.ui.setEditorText("/sessions");
			activeCtx.ui.notify("Press Enter to switch project session", "info");
			return;
		}
		// The menu glyph is at width - 4, with ↻ two columns to its left.
		if (action.kind === "quota-header" && event.x >= width - 7 && event.x < width - 4) {
			action = { kind: "refresh-quota" };
		}
		if (action.kind === "quota-header") {
			if (quotaMenuOpen) {
				quotaMenuOpen = false;
				requestRender();
				return;
			}
			if (event.x >= width - 4) {
				quotaMenuOpen = true;
				requestRender();
				return;
			}
			quotaCardCollapsed = !quotaCardCollapsed;
			persistPrefs();
			requestRender();
			return;
		}
		if (action.kind === "open-quota-menu") {
			quotaMenuOpen = true;
			requestRender();
			return;
		}
		if (action.kind === "toggle-quota-visible") {
			toggleQuotaProviderVisible(action.providerId);
			return;
		}
		if (action.kind === "quota-provider") {
			if (event.x >= width - 4) {
				toggleQuotaProviderVisible(action.providerId);
				return;
			}
			if (action.primary === "expand-card") {
				quotaCardCollapsed = false;
				persistPrefs();
				requestRender();
				return;
			}
			if (action.primary === "expand") {
				quotaExpandedState.set(
					action.providerId,
					!isQuotaProviderExpanded(action.providerId),
				);
				requestRender();
				return;
			}
			void refreshAllQuotas();
			activeCtx?.ui.notify("Refreshing sidebar quotas…", "info");
			requestRender();
			return;
		}
		if (action.kind === "toggle-todos-card") {
			todoCardCollapsed = !todoCardCollapsed;
			requestRender();
			return;
		}
		if (action.kind === "open-todos-modal") {
			if (activeCtx) void openTodosModal(activeCtx);
			return;
		}
		if (action.kind === "refresh-quota") {
			void refreshAllQuotas();
			activeCtx?.ui.notify("Refreshing sidebar quotas…", "info");
		}
	}

	function parseTodoTasksSnapshot(raw: unknown): TodoTask[] | null {
		if (!raw || typeof raw !== "object") return null;
		const tasks = (raw as { tasks?: unknown }).tasks;
		if (!Array.isArray(tasks)) return null;
		const valid: TodoTask[] = [];
		for (const item of tasks) {
			if (!item || typeof item !== "object") continue;
			const t = item as Record<string, unknown>;
			if (
				typeof t.id !== "number" ||
				typeof t.subject !== "string" ||
				(t.status !== "pending" && t.status !== "in_progress" && t.status !== "completed" && t.status !== "deleted")
			) {
				continue;
			}
			valid.push({
				id: t.id,
				subject: t.subject,
				description: typeof t.description === "string" ? t.description : undefined,
				activeForm: typeof t.activeForm === "string" ? t.activeForm : undefined,
				status: t.status,
				blockedBy: Array.isArray(t.blockedBy)
					? t.blockedBy.filter((x): x is number => typeof x === "number")
					: undefined,
			});
		}
		return valid;
	}

	function readBranchTodos(ctx: ExtensionContext | undefined): TodoTask[] {
		if (!ctx) return [];
		try {
			const sm = ctx.sessionManager as { getBranch?: () => Iterable<unknown> };
			const branch = sm.getBranch?.();
			if (!branch) return [];
			let fromEntries: TodoTask[] | undefined;
			let fromToolResults: TodoTask[] | undefined;
			for (const entry of branch) {
				const e = entry as {
					type?: string;
					customType?: string;
					data?: unknown;
					message?: { role?: string; toolName?: string; details?: unknown };
				};
				if (e.type === "custom" && e.customType === "rpiv-todo-state") {
					const parsed = parseTodoTasksSnapshot(e.data);
					if (parsed) fromEntries = parsed;
					continue;
				}
				if (e.type === "message" && e.message?.role === "toolResult" && e.message.toolName === "todo") {
					const parsed = parseTodoTasksSnapshot(e.message.details);
					if (parsed) fromToolResults = parsed;
				}
			}
			const latest = fromEntries ?? fromToolResults ?? [];
			return latest.filter((t) => t.status !== "deleted");
		} catch {
			return [];
		}
	}

	function publishTodoFooterStatus(ctx: ExtensionContext | undefined): void {
		if (!ctx || ctx.mode !== "tui") return;
		if (todoTasks.length === 0) {
			ctx.ui.setStatus("todo-progress", undefined);
			return;
		}
		const total = todoTasks.length;
		const completed = todoTasks.filter((t) => t.status === "completed").length;
		const inProgress = todoTasks.filter((t) => t.status === "in_progress").length;
		const theme = ctx.ui.theme ?? activeTheme;
		let label: string;
		if (inProgress > 0) {
			label = theme ? theme.fg("accent", `◐ ${completed}/${total}`) : `◐ ${completed}/${total}`;
		} else if (completed === total) {
			label = theme ? theme.fg("success", `☑ ${completed}/${total}`) : `☑ ${completed}/${total}`;
		} else {
			label = theme ? theme.fg("muted", `○ ${completed}/${total}`) : `○ ${completed}/${total}`;
		}
		ctx.ui.setStatus("todo-progress", label);
	}

	function refreshTodos(ctx: ExtensionContext | undefined, overrideDetails?: unknown): void {
		if (!ctx || ctx.mode !== "tui") return;
		const fromOverride = overrideDetails !== undefined ? parseTodoTasksSnapshot(overrideDetails) : null;
		todoTasks = fromOverride
			? fromOverride.filter((t) => t.status !== "deleted")
			: readBranchTodos(ctx);
		publishTodoFooterStatus(ctx);
		requestRender();
	}

	async function openTodosModal(ctx: ExtensionContext): Promise<void> {
		if (ctx.mode !== "tui" || todoModalOpen) return;
		refreshTodos(ctx);
		todoModalOpen = true;
		try {
			await ctx.ui.custom<void>(
				(tui, theme, _kb, done) => {
					let scrollOffset = 0;

					const buildModalLines = (innerWidth: number): string[] => {
						const lines: string[] = [];
						if (todoTasks.length === 0) {
							lines.push(theme.fg("dim", " No todos on this session branch."));
							return lines;
						}
						const inProgress = todoTasks.filter((t) => t.status === "in_progress");
						const pending = todoTasks.filter((t) => t.status === "pending");
						const completed = todoTasks.filter((t) => t.status === "completed");

						const pushGroup = (title: string, items: TodoTask[], glyph: string, role: "accent" | "text" | "success") => {
							if (items.length === 0) return;
							if (lines.length > 0) lines.push("");
							lines.push(theme.fg("muted", ` ${title} (${items.length})`));
							for (const task of items) {
								const text = task.status === "in_progress" && task.activeForm ? task.activeForm : task.subject;
								const idTag = theme.fg("dim", `#${task.id}`);
								const badge = theme.fg(role, glyph);
								const label = task.status === "completed" ? theme.fg("dim", text) : theme.fg("text", text);
								lines.push(truncateToWidth(` ${badge} ${idTag} ${label}`, innerWidth, "…"));
								if (task.description && task.status !== "completed") {
									const desc = task.description.replace(/\s+/g, " ").trim();
									if (desc) {
										lines.push(truncateToWidth(`     ${theme.fg("dim", desc)}`, innerWidth, "…"));
									}
								}
							}
						};

						pushGroup("In Progress", inProgress, "◐", "accent");
						pushGroup("Pending", pending, "○", "text");
						pushGroup("Completed", completed, "✓", "success");
						return lines;
					};

					return {
						render(width: number): string[] {
							const boxW = Math.max(24, Math.min(width, 76));
							const innerW = Math.max(12, boxW - 2);
							const b = (s: string) => theme.fg("border", s);
							const completed = todoTasks.filter((t) => t.status === "completed").length;
							const title = ` Todos (${completed}/${todoTasks.length}) `;
							const topFill = Math.max(0, boxW - 3 - visibleWidth(title));

							const body = buildModalLines(innerW);
							const maxRows = Math.max(6, Math.min(18, (tui.terminal.rows || 24) - 8));
							const maxScroll = Math.max(0, body.length - maxRows);
							scrollOffset = clamp(scrollOffset, 0, maxScroll);
							const visible = body.slice(scrollOffset, scrollOffset + maxRows);

							const out: string[] = [];
							out.push(b("╭─") + theme.bold(theme.fg("accent", title)) + b("─".repeat(topFill) + "╮"));
							for (const line of visible) {
								out.push(b("│") + padLine(line, innerW) + b("│"));
							}
							const scrollHint = maxScroll > 0 ? ` ↑↓/jk scroll (${scrollOffset + 1}-${Math.min(body.length, scrollOffset + maxRows)}/${body.length}) ·` : "";
							const footer = theme.fg("dim", `${scrollHint} esc / q / ctrl+shift+t close`);
							out.push(b(`├${"─".repeat(innerW)}┤`));
							out.push(b("│") + padLine(footer, innerW) + b("│"));
							out.push(b(`╰${"─".repeat(innerW)}╯`));
							return out;
						},
						invalidate() {},
						handleInput(data: string) {
							if (
								matchesKey(data, "escape") ||
								matchesKey(data, "enter") ||
								matchesKey(data, "ctrl+shift+t") ||
								data === "q" ||
								data === "Q"
							) {
								done(undefined);
								return;
							}
							if (matchesKey(data, "down") || data === "j") {
								scrollOffset++;
								tui.requestRender();
								return;
							}
							if (matchesKey(data, "up") || data === "k") {
								scrollOffset = Math.max(0, scrollOffset - 1);
								tui.requestRender();
								return;
							}
						},
					};
				},
				{
					overlay: true,
					overlayOptions: () => ({
						verticalAlign: "center",
						horizontalAlign: "center",
					}),
				},
			);
		} finally {
			todoModalOpen = false;
		}
	}

	function buildTodoRows(width: number): Array<{ text: string; action?: RowAction }> {
		const theme = activeTheme;
		if (!theme || width < 14 || todoTasks.length === 0) return [];

		const out: Array<{ text: string; action?: RowAction }> = [];
		const b = (s: string) => theme.fg("border", s);
		const boxW = Math.max(10, width - 2);
		const innerW = Math.max(4, boxW - 4);
		const boxRow = (content: string, action?: RowAction) => ({
			text: " " + b("│ ") + padLine(content, innerW) + b(" │") + " ",
			action,
		});

		const total = todoTasks.length;
		const completedCount = todoTasks.filter((t) => t.status === "completed").length;
		const activeCount = todoTasks.filter((t) => t.status === "in_progress").length;

		const icon = activeCount > 0 ? "●" : completedCount === total ? "✓" : "○";
		const iconRole = activeCount > 0 ? "accent" : completedCount === total ? "success" : "muted";
		const chevron = todoCardCollapsed ? "▸" : "▾";
		const titlePlain = ` ${chevron} ${icon} Todos ${completedCount}/${total} `;
		const fillLen = Math.max(0, boxW - 3 - visibleWidth(titlePlain));
		const titleStyled = ` ${theme.fg("dim", chevron)} ${theme.fg(iconRole, icon)} ${theme.bold(theme.fg("muted", `Todos ${completedCount}/${total}`))} `;
		out.push({
			text: " " + b("╭─") + titleStyled + b("─".repeat(fillLen) + "╮") + " ",
			action: { kind: "toggle-todos-card" },
		});

		if (todoCardCollapsed) {
			out.push({ text: " " + b(`╰${"─".repeat(Math.max(0, boxW - 2))}╯`) + " " });
			return out;
		}

		// Order: in_progress -> pending -> completed (most recent)
		const ordered = [
			...todoTasks.filter((t) => t.status === "in_progress"),
			...todoTasks.filter((t) => t.status === "pending"),
			...todoTasks.filter((t) => t.status === "completed"),
		];
		const maxVisible = 6;
		const shown = ordered.slice(0, maxVisible);
		const hiddenCount = ordered.length - shown.length;

		for (const task of shown) {
			const glyph =
				task.status === "in_progress"
					? theme.fg("accent", "◐")
					: task.status === "completed"
						? theme.fg("success", "✓")
						: theme.fg("muted", "○");
			const labelText = task.status === "in_progress" && task.activeForm ? task.activeForm : task.subject;
			const maxLabelW = Math.max(4, innerW - 2);
			const truncated = truncateToWidth(labelText.replace(/\s+/g, " ").trim(), maxLabelW, "…");
			const styledLabel =
				task.status === "completed"
					? theme.fg("dim", truncated)
					: task.status === "in_progress"
						? theme.fg("text", truncated)
						: theme.fg("muted", truncated);
			out.push(boxRow(`${glyph} ${styledLabel}`, { kind: "open-todos-modal" }));
		}

		if (hiddenCount > 0) {
			out.push(
				boxRow(theme.fg("dim", `+${hiddenCount} more (Ctrl+Shift+T)`), {
					kind: "open-todos-modal",
				}),
			);
		}

		out.push({ text: " " + b(`╰${"─".repeat(Math.max(0, boxW - 2))}╯`) + " " });
		return out;
	}

	let contextLabel = "";
	pi.events.on("mycfg:context", (label: unknown) => {
		contextLabel = typeof label === "string" ? label : "";
		requestRender();
	});

	function buildHeaderRows(width: number): Array<{ text: string; action?: RowAction }> {
		const theme = activeTheme;
		if (!theme || width < 10) return [];

		let branchStr = "";
		if (gitState.isRepo && gitState.branch) {
			const arrows =
				(gitState.ahead > 0 ? `↑${gitState.ahead}` : "") +
				(gitState.behind > 0 ? `↓${gitState.behind}` : "");
			branchStr = theme.fg("success", ` ${gitState.branch}${arrows ? ` ${arrows}` : ""}`);
		}

		const row1 = leftRight(
			" " + theme.bold(theme.fg("accent", "󰙅 Explorer")),
			branchStr ? `${branchStr} ` : "",
			width,
		);

		const filesTab =
			activeTab === "files"
				? theme.bold(theme.fg("accent", "Files"))
				: theme.fg("dim", "Files");
		const gitCount = gitState.files.length;
		const gitText = gitCount > 0 ? `Git(${gitCount})` : "Git";
		const gitTab =
			activeTab === "git"
				? theme.bold(theme.fg("warning", gitText))
				: gitCount > 0
					? theme.fg("muted", gitText)
					: theme.fg("dim", gitText);
		const sessTab =
			activeTab === "sessions"
				? theme.bold(theme.fg("accent", "Sess"))
				: theme.fg("dim", "Sess");
		const hiddenBadge = showHidden ? theme.fg("accent", ".* ") : theme.fg("dim", ".* ");

		const row2 = leftRight(` ${filesTab}  ${gitTab}  ${sessTab}`, hiddenBadge, width);
		const rule = theme.fg("borderMuted", "─".repeat(width));

		return [
			{ text: row1, action: { kind: "header-click" } },
			{ text: row2, action: { kind: "tab-bar" } },
			...(contextLabel ? [{ text: theme.fg("muted", truncateToWidth(` ${contextLabel}`, width)) }] : []),
			{ text: rule },
		];
	}

	function statusColorRole(code: string): "warning" | "success" | "error" | "accent" {
		if (code === "A" || code === "?") return "success";
		if (code === "D") return "error";
		if (code === "R") return "accent";
		return "warning";
	}

	function buildBodyRows(width: number): Array<{ text: string; action?: RowAction }> {
		const theme = activeTheme;
		if (!theme || width < 10) return [];
		const out: Array<{ text: string; action?: RowAction }> = [];

		// Sessions tab
		if (activeTab === "sessions") {
			if (sessions.length === 0) {
				out.push({ text: " " + theme.fg("dim", "No saved sessions yet") });
			} else {
				for (const s of sessions) {
					const dot = s.isCurrent ? theme.fg("success", "●") : theme.fg("dim", "○");
					const age = theme.fg("dim", formatAge(s.mtimeMs));
					const label = s.isCurrent
						? theme.bold(theme.fg("text", s.title))
						: theme.fg("text", s.title);
					out.push({
						text: leftRight(` ${dot} ${label}`, `${age} `, width),
						action: { kind: "open-sessions" },
					});
				}
			}
			out.push({ text: "" });
			out.push({
				text: " " + theme.fg("dim", "Run /sessions to switch"),
				action: { kind: "open-sessions" },
			});
			return out;
		}

		// Git changes-only tab
		if (activeTab === "git") {
			if (!gitState.isRepo) {
				out.push({ text: " " + theme.fg("dim", "Not a git repository") });
				return out;
			}
			if (gitState.files.length === 0) {
				out.push({ text: " " + theme.fg("success", "✓ Working tree clean") });
				return out;
			}
			for (const f of gitState.files.slice(0, 80)) {
				const role = statusColorRole(f.code);
				const badge = theme.fg(role, f.code);
				const base = basename(f.path);
				const parent = dirname(f.path);
				const parentHint = parent && parent !== "." ? theme.fg("dim", ` ${parent}`) : "";
				const statParts: string[] = [];
				if (f.added > 0) statParts.push(theme.fg("success", `+${f.added}`));
				if (f.deleted > 0) statParts.push(theme.fg("error", `-${f.deleted}`));
				const rightStat = statParts.length > 0 ? `${statParts.join(" ")} ` : " ";
				out.push({
					text: leftRight(` ${badge} ${theme.fg(role, base)}${parentHint}`, rightStat, width),
					action: { kind: "pick-file", relPath: f.path },
				});
			}
			return out;
		}

		// Default `Files` tab: pure nvim-tree style Explorer rooted at current folder name
		const cwd = activeCtx?.cwd ?? "";
		const rootFolder = basename(cwd) || cwd;
		out.push({
			text: leftRight(
				` ${theme.fg("dim", "")} ${theme.fg("accent", "󰝰")} ${theme.bold(theme.fg("accent", `${rootFolder}/`))}`,
				" ",
				width,
			),
			action: { kind: "header-click" },
		});

		if (fileTree.length === 0) {
			out.push({ text: "   " + theme.fg("dim", "(empty directory)") });
			return out;
		}

		for (const entry of fileTree) {
			// Indent markers rooted under current folder (`│ `, `└ `, `  `)
			let guide = "  ";
			for (let d = 0; d < entry.ancestorHasMore.length; d++) {
				guide += entry.ancestorHasMore[d] ? theme.fg("borderMuted", "│ ") : "  ";
			}
			guide += theme.fg("borderMuted", entry.isLast ? "└ " : "│ ");

			if (entry.isDir) {
				const open = expandedDirs.has(entry.relPath);
				const arrow = theme.fg("dim", open ? "" : "");
				const folderGlyph = open ? "󰝰" : "󰉋";
				const dirty = gitState.dirtyDirs.has(entry.relPath);
				const dirRole = dirty ? "warning" : "accent";
				const dirIcon = theme.fg(dirRole, folderGlyph);
				const dirName = theme.fg(dirty ? "warning" : "text", entry.displayName);
				const rightMark = dirty ? theme.fg("warning", "● ") : " ";
				out.push({
					text: leftRight(`${guide}${arrow} ${dirIcon} ${dirName}`, rightMark, width),
					action: { kind: "toggle-dir", relPath: entry.relPath },
				});
			} else {
				const st = gitState.byPath.get(entry.relPath);
				const fi = fileIcon(entry.displayName);
				const iconStyled = theme.fg(st ? statusColorRole(st.code) : fi.role, fi.icon);
				const nameStyled = st
					? theme.fg(statusColorRole(st.code), entry.displayName)
					: theme.fg("text", entry.displayName);
				const rightMark = st ? theme.fg(statusColorRole(st.code), `${st.code} `) : " ";
				out.push({
					text: leftRight(`${guide}${iconStyled} ${nameStyled}`, rightMark, width),
					action: { kind: "pick-file", relPath: entry.relPath },
				});
			}
		}

		return out;
	}

	function buildQuotaRows(width: number): Array<{ text: string; action?: RowAction }> {
		const theme = activeTheme;
		if (!theme || width < 14) return [];
		const out: Array<{ text: string; action?: RowAction }> = [];
		const b = (s: string) => theme.fg("border", s);
		const boxW = Math.max(10, width - 2); // 1-col left & right breathing margin
		const innerW = Math.max(4, boxW - 4); // "│ " + content + " │"
		const boxRow = (content: string, action?: RowAction) => ({
			text: " " + b("│ ") + padLine(content, innerW) + b(" │") + " ",
			action,
		});
		const activeId = activeQuotaProviderId();
		const order = { subscription: 0, balance: 1 };
		const providers = [...quotaCatalog.values()].sort((a, c) => {
			const aActive = a.id === activeId ? 0 : 1;
			const cActive = c.id === activeId ? 0 : 1;
			return aActive - cActive || order[a.kind] - order[c.kind] || a.label.localeCompare(c.label);
		});
		const displayPct = (w: UsageStatusWindow) => Math.round(w.remainingPercent);
		const pctRole = (usedPct: number) => (usedPct >= 90 ? "error" : usedPct >= 70 ? "warning" : "muted");
		const windowUnitRank = (w: UsageStatusWindow): number => {
			const kind = w.kind.toLowerCase();
			const label = w.label.toLowerCase().replace(/\s+/g, "");
			if (kind.includes("month") || label.includes("1m") || label.includes("30d")) return 4;
			if (kind.includes("week") || label.includes("1w") || label.includes("7d")) return 3;
			if (kind.includes("day") || label.includes("1d") || label.includes("24h")) return 2;
			if (kind.includes("hour") || kind.includes("rolling") || label.includes("5h") || label.includes("1h")) return 1;
			return 0;
		};
		const summaryStyled = (prov: QuotaProviderSummary): string => {
			if (prov.kind === "subscription" && prov.windows && prov.windows.length > 0) {
				const w = [...prov.windows].sort((a, b) => windowUnitRank(b) - windowUnitRank(a))[0];
				const used = Math.round(w.usedPercent);
				return `${theme.fg("dim", w.label)} ${theme.fg(pctRole(used), `${displayPct(w)}%`)}`;
			}
			if (prov.kind === "balance" && prov.balanceText) return theme.fg("success", prov.balanceText);
			if (prov.detailText) return theme.fg("dim", prov.detailText);
			return "";
		};
		const withStale = (id: string, summary: string) =>
			quotaStale.has(id) ? `${theme.fg("warning", "~")}${summary}` : summary;
		const summaryForRow = (prov: QuotaProviderSummary, leftPlain: string, reserveRight: number): string => {
			const maxRight = innerW - visibleWidth(leftPlain) - 1 - reserveRight;
			const summary = withStale(prov.id, summaryStyled(prov));
			if (visibleWidth(summary) <= maxRight) return summary;
			return truncateToWidth(summary, Math.max(1, maxRight), "…");
		};

		const narrowTitle = innerW < 18;
		const arrow = quotaCardCollapsed ? "▸" : "▾";
		const titlePlain = quotaMenuOpen
			? narrowTitle
				? " Menu "
				: " Providers "
			: narrowTitle
				? " Quota "
				: ` ${arrow} Quota `;
		const titleStyled =
			quotaMenuOpen || narrowTitle
				? theme.bold(theme.fg("muted", titlePlain))
				: ` ${theme.fg("dim", arrow)} ${theme.bold(theme.fg("muted", "Quota"))} `;
		const rightGlyph = quotaMenuOpen ? "✕" : "≡";
		const rightGlyphStyled = theme.fg(quotaMenuOpen ? "muted" : "accent", rightGlyph);
		const controls = theme.fg("accent", "↻") + " " + rightGlyphStyled;
		const fillLen = Math.max(0, boxW - 4 - visibleWidth(titlePlain) - visibleWidth(controls));
		out.push({
			text: " " + b("╭─") + titleStyled + b("─".repeat(fillLen)) + controls + b("─╮") + " ",
			action: { kind: "quota-header" },
		});

		if (quotaMenuOpen) {
			if (providers.length === 0) {
				out.push(boxRow(theme.fg("dim", quotaInitialized ? "No quota providers" : "Loading quota…")));
			}
			for (const prov of providers) {
				const enabled = isQuotaProviderEnabled(prov.id);
				const markPlain = enabled ? "◉" : "○";
				const mark = enabled ? theme.fg("success", markPlain) : theme.fg("dim", markPlain);
				const label = enabled
					? prov.id === activeId
						? theme.bold(theme.fg("accent", prov.label))
						: theme.fg("text", prov.label)
					: theme.fg("dim", prov.label);
				out.push(
					boxRow(
						leftRight(
							`${mark} ${label}`,
							summaryForRow(prov, `${markPlain} ${prov.label}`, 0),
							innerW,
						),
						{
							kind: "toggle-quota-visible",
							providerId: prov.id,
						},
					),
				);
			}
			out.push(boxRow(theme.fg("muted", " ↻ Refresh"), { kind: "refresh-quota" }));
			out.push({ text: " " + b(`╰${"─".repeat(Math.max(0, boxW - 2))}╯`) + " " });
			return out;
		}

		const bottom = { text: " " + b(`╰${"─".repeat(Math.max(0, boxW - 2))}╯`) + " " };
		const emptyRows = () => {
			out.push(boxRow(theme.fg("dim", quotaInitialized ? "No active quota" : "Loading quota…")));
			out.push(
				boxRow(leftRight(theme.fg("muted", "Open provider menu"), theme.fg("muted", "≡"), innerW), {
					kind: "open-quota-menu",
				}),
			);
			out.push(bottom);
			return out;
		};

		// Keep menu rows stationary while toggling. An implicit current provider follows explicit picks.
		const rank = new Map(Object.keys(quotaProviderPrefs).map((id, i) => [id, i] as const));
		const visible = providers.filter((p) => isQuotaProviderEnabled(p.id))
			.sort((a, b) => (rank.get(a.id) ?? rank.size) - (rank.get(b.id) ?? rank.size));
		if (visible.length === 0) return emptyRows();
		if (quotaCardCollapsed) {
			const primary = visible[0];
			const extra = visible.length - 1;
			const markerPlain = primary.id === activeId ? "● " : "";
			const marker = primary.id === activeId ? theme.fg("accent", markerPlain) : "";
			const name =
				primary.id === activeId
					? theme.bold(theme.fg("accent", primary.label))
					: theme.fg("text", primary.label);
			const extraText = extra > 0 ? theme.fg("dim", ` +${extra}`) : "";
			const summary = summaryForRow(
				primary,
				`${markerPlain}${primary.label}`,
				2 + visibleWidth(extraText),
			);
			const right = `${summary}${extraText} ${theme.fg("success", "◉")}`;
			out.push(
				boxRow(leftRight(`${marker}${name}`, right, innerW), {
					kind: "quota-provider",
					providerId: primary.id,
					primary: "expand-card",
				}),
			);
			out.push(bottom);
			return out;
		}

		const visGlyph = theme.fg("success", "◉");

		for (const prov of visible) {
			const isActive = prov.id === activeId;
			const hasWindows = prov.kind === "subscription" && !!prov.windows && prov.windows.length > 0;
			const expanded = hasWindows && isQuotaProviderExpanded(prov.id);
			const marker = isActive ? theme.fg("accent", "● ") : "";
			const name = isActive ? theme.bold(theme.fg("accent", prov.label)) : theme.fg("text", prov.label);
			const staleMark = quotaStale.has(prov.id) ? theme.fg("warning", "~") : "";

			if (hasWindows) {
				const foldGlyph = expanded ? "▾" : "▸";
				const fold = theme.fg("dim", foldGlyph);
				const leftPlain = `${foldGlyph} ${isActive ? "● " : ""}${prov.label}`;
				const right = expanded
					? `${staleMark}${visGlyph}`
					: `${summaryForRow(prov, leftPlain, 2)} ${visGlyph}`;
				out.push(
					boxRow(leftRight(`${fold} ${marker}${name}`, right, innerW), {
						kind: "quota-provider",
						providerId: prov.id,
						primary: "expand",
					}),
				);
				if (!expanded) continue;
				const now = Date.now();
				for (const w of prov.windows!.slice(0, 3)) {
					const usedPct = Math.round(w.usedPercent);
					const remainingPct = Math.round(w.remainingPercent);
					const percentText = `${remainingPct}%`;
					const countdown = w.resetAt === undefined ? w.resetCountdown : formatCountdownMs(w.resetAt - now);
					const layoutFor = (cd: string | undefined) => {
						const rightPlain = `${percentText}${cd ? ` ${cd}` : ""}`;
						const fixedWidth = 2 + visibleWidth(w.label) + 2 + visibleWidth(rightPlain);
						return { countdown: cd, barW: Math.min(10, Math.max(0, innerW - fixedWidth)) };
					};
					let layout = layoutFor(countdown);
					if (layout.barW < 6 && countdown) {
						const compacted = countdown.match(/^<?\d+[dhm]/)?.[0];
						if (compacted && compacted !== countdown) layout = layoutFor(compacted);
					}
					const { barW } = layout;
					const pctStyled = theme.fg(pctRole(usedPct), percentText);
					const resetStyled = layout.countdown ? theme.fg("dim", ` ${layout.countdown}`) : "";
					if (barW >= 4) {
						const bar = renderProgressBar(remainingPct, barW, theme);
						out.push(boxRow(`  ${theme.fg("dim", w.label)} ${bar} ${pctStyled}${resetStyled}`));
					} else {
						out.push(boxRow(leftRight(`  ${theme.fg("dim", w.label)}`, `${pctStyled}${resetStyled}`, innerW)));
					}
				}
				continue;
			}

			out.push(
				boxRow(leftRight(`${marker}${name}`, `${withStale(prov.id, summaryStyled(prov))} ${visGlyph}`, innerW), {
					kind: "quota-provider",
					providerId: prov.id,
					primary: "refresh",
				}),
			);
		}

		out.push(bottom);
		return out;
	}

	function createSidebarColumn(): VStack {
		const header = new SidebarScroll(
			new InteractivePane(buildHeaderRows, handleRowAction),
			{ follow: "none", primary: false, scrollbar: "hidden" },
		);
		const body = new SidebarScroll(
			new InteractivePane(buildBodyRows, handleRowAction),
			{ follow: "none", primary: false, scrollbar: "auto" },
		);
		const todos = new SidebarScroll(
			new InteractivePane(buildTodoRows, handleRowAction),
			{ follow: "none", primary: false, scrollbar: "hidden" },
		);
		const quota = new SidebarScroll(
			new InteractivePane(buildQuotaRows, handleRowAction),
			{ follow: "none", primary: false, scrollbar: "hidden" },
		);
		return new VStack([
			{ component: header, basis: "auto", grow: 0, shrink: 0 },
			{ component: body, basis: 0, grow: 1, shrink: 1 },
			{ component: todos, basis: "auto", grow: 0, shrink: 0 },
			{ component: quota, basis: "auto", grow: 0, shrink: 0 },
		]);
	}

	function installSelectionAdapter(tui: ViewportLike): void {
		const host = tui as SelectionAdapterHost & Record<symbol, unknown>;
		if (host[SELECTION_ADAPTER_SYM]) return;
		const getMethod = findPropertyOwner(tui, "getSelectionColumns");
		const applyMethod = findPropertyOwner(tui, "applySelection");
		if (!getMethod || !applyMethod) return;
		if (typeof getMethod.descriptor.value !== "function" || typeof applyMethod.descriptor.value !== "function") return;
		const originalGet = getMethod.descriptor.value as GetSelectionColumnsFn;
		const originalApply = applyMethod.descriptor.value as ApplySelectionFn;

		const wrappedGet: GetSelectionColumnsFn = function (
			this: SelectionAdapterHost,
			line,
			row,
			selection,
			minColumn,
			maxColumn,
		): SelectionColumnsResult {
			const columns = originalGet.call(this, line, row, selection, minColumn, maxColumn);
			if (selection?.start?.scrollView || this.hasOverlay?.()) return columns;
			const leftOffset = currentRenderedWidth > 0 ? currentRenderedWidth + 2 : 0;
			if (leftOffset <= 0) return columns;
			if (selection?.start?.column !== undefined && selection.start.column < leftOffset) return columns;
			return {
				start: Math.max(columns.start, leftOffset),
				end: Math.max(columns.end, leftOffset),
			};
		};

		const wrappedApply: ApplySelectionFn = function (
			this: SelectionAdapterHost,
			screen: string[],
			layout: unknown,
		): string[] {
			const selected = originalApply.call(this, screen, layout);
			const leftOffset = currentRenderedWidth > 0 ? currentRenderedWidth + 2 : 0;
			if (leftOffset <= 0 || this.hasOverlay?.()) return selected;
			for (let row = 0; row < selected.length; row++) {
				const screenLine = screen[row];
				const selectedLine = selected[row];
				if (screenLine === undefined || selectedLine === undefined || selectedLine === screenLine) continue;
				selected[row] = compositeTuiLine(
					selectedLine,
					sliceByColumn(screenLine, 0, leftOffset, true),
					0,
					leftOffset,
					this.terminal.columns,
				);
			}
			return selected;
		};

		const copyMethod = findPropertyOwner(tui, "copyActiveSelectionToClipboard");
		const originalCopy =
			copyMethod && typeof copyMethod.descriptor.value === "function"
				? (copyMethod.descriptor.value as () => Promise<boolean>)
				: undefined;

		const record: SelectionAdapterRecord = {
			ownGetDescriptor: Object.getOwnPropertyDescriptor(tui, "getSelectionColumns"),
			ownApplyDescriptor: Object.getOwnPropertyDescriptor(tui, "applySelection"),
			ownCopyDescriptor: Object.getOwnPropertyDescriptor(tui, "copyActiveSelectionToClipboard"),
		};
		host[SELECTION_ADAPTER_SYM] = record;
		host.getSelectionColumns = wrappedGet;
		host.applySelection = wrappedApply;
		if (originalCopy) {
			host.copyActiveSelectionToClipboard = async function (this: SelectionAdapterHost): Promise<boolean> {
				const ok = await originalCopy.call(this);
				if (ok) {
					this.resetTextSelection?.();
					this.requestRender();
				}
				return ok;
			};
		}
	}

	function restoreSelectionAdapter(tui: ViewportLike): void {
		const host = tui as SelectionAdapterHost & Record<symbol, unknown>;
		const record = host[SELECTION_ADAPTER_SYM] as SelectionAdapterRecord | undefined;
		if (!record) return;
		if (record.ownGetDescriptor) {
			Object.defineProperty(tui, "getSelectionColumns", record.ownGetDescriptor);
		} else {
			delete host.getSelectionColumns;
		}
		if (record.ownApplyDescriptor) {
			Object.defineProperty(tui, "applySelection", record.ownApplyDescriptor);
		} else {
			delete host.applySelection;
		}
		if (record.ownCopyDescriptor) {
			Object.defineProperty(tui, "copyActiveSelectionToClipboard", record.ownCopyDescriptor);
		} else {
			delete host.copyActiveSelectionToClipboard;
		}
		delete host[SELECTION_ADAPTER_SYM];
	}

	function restoreLayout(): void {
		const tui = activeTui;
		const wrapper = mountedWrapper;
		mountedWrapper = undefined;
		currentRenderedWidth = 0;
		if (tui) restoreSelectionAdapter(tui);
		if (!tui || !wrapper) return;
		const orig = wrapper[ORIGINAL_SYM];
		try {
			if (isViewportTUI(tui) && tui.layoutRoot === wrapper && orig) {
				tui.setLayoutRoot(orig);
			}
		} catch {
			// ignore
		}
	}

	function syncLayout(): void {
		syncScheduled = false;
		const tui = activeTui;
		if (!tui || !isViewportTUI(tui)) return;

		if (!enabled) {
			restoreLayout();
			return;
		}

		const root = tui.layoutRoot;
		if (!root) return;
		if (!(root instanceof VStack || root instanceof HStack)) return;
		if (mountedWrapper && root === mountedWrapper) return;

		const base = unwrapStale(root);
		const normalCol = createSidebarColumn();
		const compactCol = createSidebarColumn();
		const divider = new VerticalRule(
			() => activeTheme,
			() => activeTui?.terminal.rows ?? 24,
			() => draggingDivider,
		);

		const showNormal = ({ width }: { width: number }) => {
			const ok = enabled && width >= desiredWidth + 2 + MIN_MAIN_WIDTH;
			if (ok) currentRenderedWidth = desiredWidth;
			return ok;
		};
		const showCompact = ({ width }: { width: number }) => {
			const ok =
				enabled &&
				width >= COMPACT_WIDTH + 2 + MIN_MAIN_WIDTH &&
				width < desiredWidth + 2 + MIN_MAIN_WIDTH;
			if (ok) currentRenderedWidth = COMPACT_WIDTH;
			return ok;
		};
		const showDivider = ({ width }: { width: number }) => {
			const ok = showNormal({ width }) || showCompact({ width });
			if (!ok) currentRenderedWidth = 0;
			return ok;
		};

		const wrapper: SidebarRoot = new HStack([
			{ component: normalCol, basis: desiredWidth, grow: 0, shrink: 0, visible: showNormal },
			{ component: compactCol, basis: COMPACT_WIDTH, grow: 0, shrink: 0, visible: showCompact },
			{ component: divider, basis: 2, grow: 0, shrink: 0, visible: showDivider },
			{ component: base, basis: 0, grow: 1, shrink: 1 },
		]);
		wrapper[OWNER_SYM] = instanceId;
		wrapper[ORIGINAL_SYM] = base;

		mountedWrapper = wrapper;
		tui.setLayoutRoot(wrapper);
		installSelectionAdapter(tui);
	}

	function scheduleSync(): void {
		if (syncScheduled) return;
		syncScheduled = true;
		queueMicrotask(() => syncLayout());
	}

	function remountLayout(): void {
		restoreLayout();
		scheduleSync();
	}

	function setWidthAndRemount(nextWidth: number, persist = true): void {
		const termCols = activeTui?.terminal.columns ?? 140;
		const maxFit = Math.max(MIN_WIDTH, Math.min(MAX_WIDTH, termCols - MIN_MAIN_WIDTH - 2));
		const clamped = clamp(Math.round(nextWidth), MIN_WIDTH, maxFit);
		if (clamped === desiredWidth) return;
		desiredWidth = clamped;
		if (persist) persistPrefs();
		enabled = true;
		remountLayout();
		currentRenderedWidth = clamped;
		requestRender();
	}

	function attachMouseResize(ctx: ExtensionContext): void {
		unsubInput?.();
		unsubInput = undefined;
		mouseResizeHandler = undefined;
		if (ctx.mode !== "tui") return;
		const handler = (data: string): { consume?: boolean; data?: string } | undefined => {
			// Auto-clear active fullscreen selection after paste (Ctrl+Shift+V / Ctrl+V / bracketed paste)
			const host = activeTui as SelectionAdapterHost | undefined;
			if (
				host?.hasActiveSelection?.() &&
				(data.includes("\x1b[200~") || matchesKey(data, "ctrl+shift+v") || matchesKey(data, "ctrl+v"))
			) {
				setTimeout(() => {
					host.resetTextSelection?.();
					host.requestRender();
				}, 0);
			}

			if (!enabled || (!draggingDivider && currentRenderedWidth <= 0)) return undefined;
			const m = SGR_MOUSE_RE.exec(data);
			if (!m) return undefined;
			const btn = Number(m[1]);
			const x = Number(m[2]);
			const release = m[4] === "m";
			const motion = (btn & 32) !== 0;
			const wheel = (btn & 64) !== 0;
			const baseBtn = btn & 3;
			if (wheel) return undefined;

			// Press on divider column (width+1 or width+2)
			if (!draggingDivider && !release && !motion && baseBtn === 0) {
				if (x === currentRenderedWidth + 1 || x === currentRenderedWidth + 2) {
					draggingDivider = true;
					requestRender();
					return { consume: true };
				}
				return undefined;
			}

			if (draggingDivider) {
				if (release) {
					draggingDivider = false;
					persistPrefs();
					requestRender();
					return { consume: true };
				}
				if (motion) {
					setWidthAndRemount(x - 1, false);
					return { consume: true };
				}
				return undefined;
			}
			return undefined;
		};
		const listeners = (activeTui as unknown as { inputListeners?: Set<unknown> })?.inputListeners;
		const before = listeners instanceof Set ? new Set(listeners) : undefined;
		unsubInput = ctx.ui.onTerminalInput(handler);
		let registered: unknown = handler;
		if (listeners instanceof Set && before) {
			for (const entry of listeners) {
				if (!before.has(entry)) {
					registered = entry;
					break;
				}
			}
		}
		mouseResizeHandler = registered as (data: string) => { consume: boolean } | undefined;
		prioritizeInputHandler(activeTui, registered);
	}

	function attachProbe(ctx: ExtensionContext): void {
		activeCtx = ctx;
		if (ctx.mode !== "tui") return;
		ctx.ui.setWidget("nvim-sidebar-probe", (tui, theme) => {
			activeTui = tui as ViewportLike;
			activeTheme = theme;
			attachMouseResize(ctx);
			scheduleSync();
			return {
				render(): string[] {
					if (
						enabled &&
						activeTui &&
						isViewportTUI(activeTui) &&
						activeTui.layoutRoot !== mountedWrapper
					) {
						scheduleSync();
					}
					return [];
				},
				invalidate() {},
				dispose() {
					restoreLayout();
				},
			};
		});
	}

	function startTimers(): void {
		stopTimers();
		gitTimer = setInterval(() => {
			if (enabled && activeCtx?.mode === "tui") {
				void refreshGitAndTree();
			}
		}, GIT_POLL_MS);
		gitTimer.unref?.();

		quotaTimer = setInterval(() => {
			if (activeCtx?.mode === "tui") {
				void refreshAllQuotas();
			}
		}, QUOTA_POLL_MS);
		quotaTimer.unref?.();
	}

	function stopTimers(): void {
		if (gitTimer) clearInterval(gitTimer);
		if (quotaTimer) clearInterval(quotaTimer);
		if (refreshDebounce) clearTimeout(refreshDebounce);
		gitTimer = undefined;
		quotaTimer = undefined;
		refreshDebounce = undefined;
	}

	// Subscribe to @specode/pi-subscription-usage live events
	pi.events.on(USAGE_STATUS_EVENT, (payload: unknown) => {
		if (!payload || typeof payload !== "object") return;
		const evt = payload as UsageStatusEvent;
		if (evt.v !== 1) return;
		const currentModelProvider = activeCtx?.model?.provider;
		const eventProviderId = (evt as { providerId?: unknown }).providerId;
		if (
			typeof eventProviderId === "string" &&
			eventProviderId &&
			currentModelProvider &&
			eventProviderId !== currentModelProvider
		) {
			return;
		}
		activeUsageEvent = evt;
		quotaInitialized = true;
		if (!activeCtx) {
			requestRender();
			return;
		}
		if (evt.status === "ready" && evt.providerId && evt.windows?.length) {
			const next = new Map(quotaCatalog);
			next.set(evt.providerId, {
				id: evt.providerId,
				label: providerShortLabel(evt.providerId),
				kind: "subscription",
				windows: evt.windows,
			});
			quotaCatalog = next;
			if (quotaStale.has(evt.providerId)) {
				const nextStale = new Set(quotaStale);
				nextStale.delete(evt.providerId);
				quotaStale = nextStale;
			}
			requestRender();
			return;
		}
		void refreshAllQuotas();
		requestRender();
	});

	pi.on("session_start", async (_event, ctx) => {
		sessionEpoch += 1;
		attachProbe(ctx);
		if (ctx.mode !== "tui") return;
		startTimers();
		refreshTodos(ctx);
		void refreshGitAndTree();
		void refreshAllQuotas();
	});

	pi.on("session_switch", async (_event, ctx) => {
		sessionEpoch += 1;
		activeCtx = ctx;
		expandedDirs.clear();
		const keepEventProvider = activeUsageEvent?.status === "ready" ? activeUsageEvent.providerId : undefined;
		if (!keepEventProvider || !ctx.model || keepEventProvider !== ctx.model.provider) {
			activeUsageEvent = undefined;
		}
		quotaCatalog = new Map();
		quotaStale = new Set();
		quotaInitialized = false;
		lastMagpieQuotaUrl = undefined;
		lastMagpieQuotaIds = new Set();
		quotaExpandedState.clear();
		quotaMenuOpen = false;
		attachProbe(ctx);
		if (ctx.mode !== "tui") return;
		refreshTodos(ctx);
		void refreshGitAndTree();
		void refreshAllQuotas();
	});

	pi.on("session_tree", async (_event, ctx) => {
		activeCtx = ctx;
		if (ctx.mode !== "tui") return;
		refreshTodos(ctx);
	});

	pi.on("session_compact", async (_event, ctx) => {
		activeCtx = ctx;
		if (ctx.mode !== "tui") return;
		refreshTodos(ctx);
	});

	pi.on("model_select", async (_event, ctx) => {
		activeCtx = ctx;
		if (ctx.mode !== "tui") return;
		quotaMenuOpen = false;
		void refreshAllQuotas();
	});

	pi.on("tool_execution_end", async (event, ctx) => {
		if (ctx.mode !== "tui") return;
		if (event.toolName === "todo" && !event.isError) {
			const details = (event.result as { details?: unknown } | undefined)?.details;
			refreshTodos(ctx, details);
		}
	});

	pi.on("tool_result", async (event, ctx) => {
		if (ctx.mode !== "tui") return;
		const name = event.toolName;
		if (name === "todo") {
			refreshTodos(ctx, (event as { details?: unknown }).details);
		}
		if (name === "write" || name === "edit" || name === "bash" || name === "codemode") {
			scheduleRefresh(300);
		}
	});

	pi.on("agent_end", async (_event, ctx) => {
		if (ctx.mode !== "tui") return;
		refreshTodos(ctx);
		scheduleRefresh(200);
	});

	pi.on("session_shutdown", async () => {
		sessionEpoch += 1;
		stopTimers();
		unsubInput?.();
		unsubInput = undefined;
		mouseResizeHandler = undefined;
		draggingDivider = false;
		todoTasks = [];
		todoModalOpen = false;
		activeUsageEvent = undefined;
		quotaCatalog = new Map();
		quotaStale = new Set();
		quotaInitialized = false;
		lastMagpieQuotaUrl = undefined;
		lastMagpieQuotaIds = new Set();
		quotaExpandedState.clear();
		quotaMenuOpen = false;
		restoreLayout();
		activeTui = undefined;
		activeCtx = undefined;
	});

	// Open centered Todos modal (Ctrl+Shift+T)
	pi.registerShortcut("ctrl+shift+t", {
		description: "Open Todos overlay popup",
		handler: async (ctx) => {
			if (ctx.mode !== "tui") return;
			await openTodosModal(ctx);
		},
	});

	// Toggle sidebar (Alt+E)
	pi.registerShortcut("alt+e", {
		description: "Toggle left Neovim-style file & quota sidebar",
		handler: async (ctx) => {
			if (ctx.mode !== "tui") return;
			enabled = !enabled;
			quotaMenuOpen = false;
			scheduleSync();
			requestRender();
		},
	});

	// Resize sidebar like Neovim vertical resize ±2 (Ctrl+Alt+Left / Ctrl+Alt+Right)
	pi.registerShortcut("ctrl+alt+left", {
		description: "Shrink left sidebar width (-2 cols)",
		handler: async (ctx) => {
			if (ctx.mode !== "tui" || !enabled) return;
			setWidthAndRemount(desiredWidth - 2, true);
		},
	});

	pi.registerShortcut("ctrl+alt+right", {
		description: "Widen left sidebar width (+2 cols)",
		handler: async (ctx) => {
			if (ctx.mode !== "tui" || !enabled) return;
			setWidthAndRemount(desiredWidth + 2, true);
		},
	});

	pi.registerCommand("sidebar", {
		description: "Control left sidebar: on|off|toggle|files|git|sessions|hidden|width <22-56>|refresh",
		handler: async (args, ctx) => {
			if (ctx.mode !== "tui") return;
			const parts = (args ?? "").trim().split(/\s+/).filter(Boolean);
			const sub = (parts[0] ?? "toggle").toLowerCase();

			if (sub === "on") {
				enabled = true;
				scheduleSync();
			} else if (sub === "off") {
				enabled = false;
				scheduleSync();
			} else if (sub === "toggle") {
				enabled = !enabled;
				scheduleSync();
			} else if (sub === "files") {
				activeTab = "files";
				enabled = true;
				scheduleSync();
			} else if (sub === "git") {
				activeTab = "git";
				enabled = true;
				scheduleSync();
			} else if (sub === "sessions") {
				activeTab = "sessions";
				enabled = true;
				sessions = loadProjectSessions(ctx.cwd, ctx.sessionManager.getSessionId());
				scheduleSync();
			} else if (sub === "hidden") {
				showHidden = !showHidden;
				persistPrefs();
				rebuildTree();
				ctx.ui.notify(`Sidebar hidden files: ${showHidden ? "shown" : "hidden"}`, "info");
			} else if (sub === "width" && parts[1]) {
				const n = Number(parts[1]);
				if (!Number.isFinite(n) || n < MIN_WIDTH || n > MAX_WIDTH) {
					ctx.ui.notify(`Sidebar width must be between ${MIN_WIDTH} and ${MAX_WIDTH}`, "warning");
					return;
				}
				setWidthAndRemount(n, true);
			} else if (sub === "refresh") {
				await Promise.all([refreshGitAndTree(), refreshAllQuotas()]);
				try {
					ctx.ui.notify("Sidebar refreshed", "info");
				} catch {
					// ctx may become stale if a reload/session switch raced this command.
				}
			} else {
				ctx.ui.notify(
					"Usage: /sidebar [on|off|toggle|files|git|sessions|hidden|width <22-56>|refresh]",
					"info",
				);
				return;
			}
			requestRender();
		},
	});

	pi.registerCommand("sessions", {
		description: "Switch between saved Pi sessions for the current project",
		handler: async (_args, ctx) => {
			if (ctx.mode !== "tui") return;
			const list = loadProjectSessions(ctx.cwd, ctx.sessionManager.getSessionId());
			sessions = list;
			if (list.length === 0) {
				ctx.ui.notify("No saved sessions in this project", "info");
				return;
			}
			const labels = list.map((s) => {
				const mark = s.isCurrent ? "● " : "  ";
				const title = truncateToWidth(s.title, 48, "…");
				return `${mark}${title}  (${formatAge(s.mtimeMs)})`;
			});
			const picked = await ctx.ui.select("Project Sessions", labels);
			if (!picked) return;
			const idx = labels.indexOf(picked);
			const chosen = list[idx];
			if (!chosen || chosen.isCurrent) return;
			await ctx.switchSession(chosen.filePath, {
				withSession: async (newCtx) => {
					if (newCtx.mode === "tui" && newCtx.hasUI) {
						newCtx.ui.notify(`Switched session: ${chosen.title}`, "info");
					}
				},
			});
		},
	});
}

import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { resolveAgentDir } from "./config.ts";
import { validateMemoryContent } from "./sanitizer.ts";
import type { BackupEntry, MemoryFileStatus, MemoryScope } from "./types.ts";

export const GLOBAL_TEMPLATE = `# Pi 全局记忆

> 跨项目的稳定偏好、环境工具链与高频避坑；保持精炼，严禁写入凭据或密钥。

## 用户偏好与协作约定

## 环境与工具链

## 跨项目避坑
`;

export const PROJECT_TEMPLATE = `# Pi 项目记忆

> 当前项目的架构约定、关键命令与避坑经验；保持精炼，严禁写入凭据或密钥。

## 架构与关键路径

## 命令与验证

## 约定与避坑
`;

const LOCK_STALE_MS = 30_000;
const LOCK_WAIT_MS = 1500;
const LOCK_SLEEP_STEP_MS = 20;

export function getGlobalMemoryPath(agentDir = resolveAgentDir()): string {
	return path.join(agentDir, "memory", "MEMORY.md");
}

export function resolveProjectRoot(cwd: string): string {
	try {
		const root = execFileSync("git", ["-C", cwd, "rev-parse", "--show-toplevel"], {
			encoding: "utf8",
			timeout: 1500,
			stdio: ["ignore", "pipe", "ignore"],
		}).trim();
		if (root) return root;
	} catch {
		// 非 git 目录时退回 cwd
	}
	return path.resolve(cwd);
}

export function getProjectScopeSlug(cwd: string): string {
	const root = resolveProjectRoot(cwd);
	const base =
		path
			.basename(root)
			.replace(/[^a-zA-Z0-9._-]+/g, "-")
			.slice(0, 40) || "project";
	const hash = crypto.createHash("sha256").update(root).digest("hex").slice(0, 10);
	return `${base}-${hash}`;
}

export function getProjectMemoryPath(cwd: string, agentDir = resolveAgentDir()): string {
	return path.join(agentDir, "memory", "projects", getProjectScopeSlug(cwd), "MEMORY.md");
}

export function getMemoryPathForScope(
	scope: MemoryScope,
	cwd: string,
	agentDir = resolveAgentDir(),
): string {
	return scope === "global" ? getGlobalMemoryPath(agentDir) : getProjectMemoryPath(cwd, agentDir);
}

export function getScopeKey(scope: MemoryScope, cwd: string): string {
	return scope === "global" ? "global" : `project-${getProjectScopeSlug(cwd)}`;
}

export function getBackupsDir(scopeKey: string, agentDir = resolveAgentDir()): string {
	return path.join(agentDir, "memory", ".backups", scopeKey);
}

export function getAuditLogPath(agentDir = resolveAgentDir()): string {
	return path.join(agentDir, "logs", "dual-memory.jsonl");
}

export function readMemoryFile(filePath: string): string {
	try {
		return fs.readFileSync(filePath, "utf8");
	} catch {
		return "";
	}
}

export function computeSha256(content: string): string {
	return crypto.createHash("sha256").update(content, "utf8").digest("hex");
}

export function normalizeMemoryText(content: string): string {
	const unix = content.replace(/\r\n?/g, "\n");
	if (unix.length === 0) return "";
	return unix.endsWith("\n") ? unix : `${unix}\n`;
}

export function inspectMemoryFile(
	scope: MemoryScope,
	filePath: string,
	maxChars: number,
	softCompactRatio = 0.8,
): MemoryFileStatus {
	let exists = false;
	let content = "";
	let mtimeMs = 0;
	try {
		const st = fs.statSync(filePath);
		exists = st.isFile();
		mtimeMs = st.mtimeMs;
		if (exists) {
			content = fs.readFileSync(filePath, "utf8");
		}
	} catch {
		exists = false;
	}
	const chars = content.length;
	const lines = chars === 0 ? 0 : content.split(/\r?\n/).length;
	const ratio = maxChars > 0 ? chars / maxChars : 0;
	return {
		scope,
		path: filePath,
		exists,
		chars,
		lines,
		maxChars,
		ratio,
		overLimit: chars > maxChars,
		needsSoftCompact: ratio >= softCompactRatio,
		hash: computeSha256(content),
		mtimeMs,
	};
}

function sleepSync(ms: number): void {
	const arr = new Int32Array(new SharedArrayBuffer(4));
	Atomics.wait(arr, 0, 0, ms);
}

export function withFileLock<T>(filePath: string, fn: () => T): T {
	const parent = path.dirname(filePath);
	fs.mkdirSync(parent, { recursive: true, mode: 0o700 });
	const lockDir = `${filePath}.lock`;
	const deadline = Date.now() + LOCK_WAIT_MS;
	let acquired = false;

	while (!acquired) {
		try {
			fs.mkdirSync(lockDir, { mode: 0o700 });
			acquired = true;
		} catch (err) {
			const code = (err as NodeJS.ErrnoException)?.code;
			if (code !== "EEXIST") throw err;
			try {
				const st = fs.statSync(lockDir);
				if (Date.now() - st.mtimeMs > LOCK_STALE_MS) {
					fs.rmSync(lockDir, { recursive: true, force: true });
					continue;
				}
			} catch {
				continue;
			}
			if (Date.now() >= deadline) {
				throw new Error(`记忆文件锁争用超时：${filePath}`);
			}
			sleepSync(LOCK_SLEEP_STEP_MS);
		}
	}

	try {
		return fn();
	} finally {
		try {
			fs.rmSync(lockDir, { recursive: true, force: true });
		} catch {
			// ignore unlock error
		}
	}
}

export function atomicWriteFile(filePath: string, content: string): void {
	const parent = path.dirname(filePath);
	fs.mkdirSync(parent, { recursive: true, mode: 0o700 });
	const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2, 8)}`;
	const fd = fs.openSync(tmpPath, "w", 0o600);
	try {
		fs.writeSync(fd, content, 0, "utf8");
		fs.fsyncSync(fd);
	} finally {
		fs.closeSync(fd);
	}
	fs.renameSync(tmpPath, filePath);
	try {
		fs.chmodSync(filePath, 0o600);
	} catch {
		// ignore chmod errors
	}
}

function formatBackupStamp(date = new Date()): string {
	return date.toISOString().replace(/[-:]/g, "").replace(/\./g, "");
}

function parseBackupMeta(fileName: string): { timestamp: string; reason: string } {
	const match = /^(\d{8}T\d{6}\d{3}Z)-([a-z0-9_-]+)\.md$/i.exec(fileName);
	if (!match) {
		return { timestamp: fileName.replace(/\.md$/, ""), reason: "backup" };
	}
	const raw = match[1];
	const iso = `${raw.slice(0, 4)}-${raw.slice(4, 6)}-${raw.slice(6, 8)} ${raw.slice(9, 11)}:${raw.slice(11, 13)}:${raw.slice(13, 15)}`;
	return { timestamp: iso, reason: match[2] };
}

export function createBackup(
	filePath: string,
	scopeKey: string,
	reason: string,
	agentDir = resolveAgentDir(),
	maxBackups = 5,
): string | undefined {
	if (!fs.existsSync(filePath)) return undefined;
	const existing = readMemoryFile(filePath);
	if (existing.length === 0) return undefined;

	const dir = getBackupsDir(scopeKey, agentDir);
	fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
	const safeReason = reason.replace(/[^a-z0-9_-]+/gi, "-").slice(0, 24) || "update";
	const fileName = `${formatBackupStamp()}-${safeReason}.md`;
	const backupPath = path.join(dir, fileName);
	atomicWriteFile(backupPath, existing);

	// Prune older backups beyond maxBackups
	try {
		const files = fs
			.readdirSync(dir)
			.filter((f) => f.endsWith(".md"))
			.sort()
			.reverse();
		for (const stale of files.slice(Math.max(1, maxBackups))) {
			try {
				fs.unlinkSync(path.join(dir, stale));
			} catch {
				// ignore prune error
			}
		}
	} catch {
		// ignore readdir error
	}
	return backupPath;
}

export function listBackups(
	scope: MemoryScope,
	cwd: string,
	agentDir = resolveAgentDir(),
): BackupEntry[] {
	const scopeKey = getScopeKey(scope, cwd);
	const dir = getBackupsDir(scopeKey, agentDir);
	if (!fs.existsSync(dir)) return [];

	const entries: BackupEntry[] = [];
	try {
		for (const fileName of fs.readdirSync(dir)) {
			if (!fileName.endsWith(".md")) continue;
			const fullPath = path.join(dir, fileName);
			try {
				const st = fs.statSync(fullPath);
				if (!st.isFile()) continue;
				const content = fs.readFileSync(fullPath, "utf8");
				const meta = parseBackupMeta(fileName);
				entries.push({
					fileName,
					path: fullPath,
					scope,
					scopeKey,
					timestamp: meta.timestamp,
					reason: meta.reason,
					chars: content.length,
					mtimeMs: st.mtimeMs,
				});
			} catch {
				// skip unreadable backup
			}
		}
	} catch {
		return [];
	}

	entries.sort((a, b) => b.fileName.localeCompare(a.fileName));
	return entries;
}

export type SaveMemoryResult =
	| {
			ok: true;
			path: string;
			chars: number;
			maxChars: number;
			ratio: number;
			needsSoftCompact: boolean;
			hash: string;
			backupPath?: string;
	  }
	| {
			ok: false;
			code: "validation" | "limit_exceeded" | "conflict";
			message: string;
			currentChars?: number;
			projectedChars?: number;
			maxChars?: number;
			overBy?: number;
	  };

export function saveMemoryWithLimit(options: {
	scope: MemoryScope;
	cwd: string;
	content: string;
	mode: "append" | "replace";
	maxChars: number;
	softCompactRatio: number;
	maxBackups: number;
	backupReason?: string;
	expectedHash?: string;
	agentDir?: string;
}): SaveMemoryResult {
	const agentDir = options.agentDir ?? resolveAgentDir();
	const filePath = getMemoryPathForScope(options.scope, options.cwd, agentDir);
	const scopeKey = getScopeKey(options.scope, options.cwd);

	const check = validateMemoryContent(options.content);
	if (!check.ok) {
		return { ok: false, code: "validation", message: check.reason };
	}

	return withFileLock(filePath, () => {
		const existing = readMemoryFile(filePath);
		const currentHash = computeSha256(existing);

		if (options.expectedHash !== undefined && options.expectedHash !== currentHash) {
			return {
				ok: false,
				code: "conflict",
				message: "记忆文件在整理期间被其他会话修改，已跳过本次覆盖以避免丢失数据。",
			};
		}

		let nextContent: string;
		if (options.mode === "replace") {
			nextContent = normalizeMemoryText(options.content);
		} else {
			const incoming = normalizeMemoryText(options.content);
			if (!incoming) {
				nextContent = existing;
			} else if (!existing) {
				nextContent = incoming;
			} else {
				const sep = existing.endsWith("\n") ? "" : "\n";
				nextContent = `${existing}${sep}${incoming}`;
			}
		}

		if (nextContent.length > options.maxChars) {
			const overBy = nextContent.length - options.maxChars;
			return {
				ok: false,
				code: "limit_exceeded",
				currentChars: existing.length,
				projectedChars: nextContent.length,
				maxChars: options.maxChars,
				overBy,
				message:
					`写入被硬上限拒绝：${options.scope} 记忆当前 ${existing.length}/${options.maxChars} 字符，` +
					`本次${options.mode === "replace" ? "替换" : "追加"}后将达到 ${nextContent.length} 字符（超出 ${overBy} 字符）。` +
					`请先用 memory_read 查看全文并调用 memory_save(mode="replace") 合并精简旧条目，或运行 /memory consolidate 腾出空间。`,
			};
		}

		let backupPath: string | undefined;
		if (options.mode === "replace" && existing.length > 0 && existing !== nextContent) {
			backupPath = createBackup(
				filePath,
				scopeKey,
				options.backupReason ?? "replace",
				agentDir,
				options.maxBackups,
			);
		}

		atomicWriteFile(filePath, nextContent);
		const chars = nextContent.length;
		const ratio = options.maxChars > 0 ? chars / options.maxChars : 0;

		return {
			ok: true,
			path: filePath,
			chars,
			maxChars: options.maxChars,
			ratio,
			needsSoftCompact: ratio >= options.softCompactRatio,
			hash: computeSha256(nextContent),
			backupPath,
		};
	});
}

export function rollbackMemory(options: {
	scope: MemoryScope;
	cwd: string;
	backupPath?: string;
	maxBackups?: number;
	agentDir?: string;
}): { ok: true; restoredFrom: string; chars: number; preRollbackBackup?: string } | { ok: false; message: string } {
	const agentDir = options.agentDir ?? resolveAgentDir();
	const filePath = getMemoryPathForScope(options.scope, options.cwd, agentDir);
	const scopeKey = getScopeKey(options.scope, options.cwd);

	return withFileLock(filePath, () => {
		const backups = listBackups(options.scope, options.cwd, agentDir);
		if (backups.length === 0) {
			return { ok: false, message: `${options.scope} 记忆暂无可用备份。` };
		}

		const target = options.backupPath
			? backups.find((b) => b.path === options.backupPath || b.fileName === options.backupPath)
			: backups[0];
		if (!target) {
			return { ok: false, message: `未找到指定备份：${options.backupPath}` };
		}

		let restoredContent: string;
		try {
			restoredContent = fs.readFileSync(target.path, "utf8");
		} catch {
			return { ok: false, message: "备份不可读，已取消回滚。" };
		}
		const check = validateMemoryContent(restoredContent);
		if (!check.ok) {
			return { ok: false, message: `备份校验失败：${check.reason}` };
		}

		const preRollbackBackup = createBackup(
			filePath,
			scopeKey,
			"pre-rollback",
			agentDir,
			options.maxBackups ?? 5,
		);
		atomicWriteFile(filePath, restoredContent);
		return {
			ok: true,
			restoredFrom: target.fileName,
			chars: restoredContent.length,
			preRollbackBackup,
		};
	});
}

export function truncateForInjection(
	content: string,
	maxChars: number,
): { text: string; truncated: boolean } {
	if (content.length <= maxChars) {
		return { text: content, truncated: false };
	}
	return {
		text:
			`${content.slice(0, maxChars).replace(/[\uD800-\uDBFF]$/, "")}\n\n` +
			`[警告：该记忆文件共 ${content.length} 字符，已超出硬上限 ${maxChars} 字符，仅注入前 ${maxChars} 字符；请用 memory_read 审阅并精简，或运行 /memory consolidate]`,
		truncated: true,
	};
}

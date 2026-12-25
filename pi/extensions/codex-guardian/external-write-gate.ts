import { lstatSync, readlinkSync, realpathSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { loadSensitivePaths, safeRealpath } from "../shared/bwrap.ts";

export interface ExternalWriteAssessment {
	/** Whether this write/edit crosses the workspace-write boundary and must be reviewed. */
	needsReview: boolean;
	/** Hard-denied sensitive/self-protection path (never allowed, skips LLM). */
	hardDenied: boolean;
	hardDenyReason?: string;
	/** Lexical path after Pi-compatible normalization (~, @, file://) and cwd resolution. */
	lexicalPath: string;
	/** Symlink-resolved canonical path (following both existing and dangling symlinks). */
	canonicalPath: string;
	/** Short human-readable boundary classification for Guardian context. */
	boundaryReason?: string;
}

const FILE_WRITE_TOOLS = new Set(["write", "edit"]);
const UNICODE_SPACES_RE = /[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g;
const MAX_SYMLINK_HOPS = 40;

export function isFileWriteTool(toolName: string): boolean {
	return FILE_WRITE_TOOLS.has(toolName);
}

/**
 * Mirror Pi's `resolveToCwd` / `normalizePath` semantics (`stripAtPrefix: true`,
 * `normalizeUnicodeSpaces: true`, `~` expansion, `file://` URL decoding) so an
 * attacker cannot bypass the gate using `@/etc/hosts`, `@~/.zshrc`, or `file:///etc/hosts`.
 */
export function normalizePiTargetPath(rawPath: string, homeDir = homedir()): string {
	let normalized = rawPath.replace(UNICODE_SPACES_RE, " ");
	if (normalized.startsWith("@")) {
		normalized = normalized.slice(1);
	}
	if (normalized === "~") {
		return homeDir;
	}
	if (normalized.startsWith("~/")) {
		return join(homeDir, normalized.slice(2));
	}
	if (/^file:\/\//i.test(normalized)) {
		return fileURLToPath(normalized);
	}
	return normalized;
}

export function expandUserPath(rawPath: string, homeDir = homedir()): string {
	const trimmed = rawPath.trim();
	if (trimmed === "~") return homeDir;
	if (trimmed.startsWith("~/")) return join(homeDir, trimmed.slice(2));
	return trimmed;
}

/**
 * Resolve symlinks — including **dangling symlinks** (`<cwd>/link -> /outside/nonexistent`)
 * and intermediate symlink directories — by walking up with `lstatSync` (which sees
 * symlinks even when their target does not exist) and following `readlinkSync` up to
 * `MAX_SYMLINK_HOPS`. Throws if a symlink loop exceeds `MAX_SYMLINK_HOPS` so callers
 * can fail closed.
 */
export function resolveCanonicalPath(targetPath: string, hops = 0): string {
	if (hops > MAX_SYMLINK_HOPS) {
		throw new Error(`Too many symlink hops while resolving ${targetPath}`);
	}

	const abs = resolve(targetPath);
	const tailSegments: string[] = [];
	let current = abs;

	while (true) {
		let st;
		try {
			st = lstatSync(current);
		} catch (err) {
			const code = (err as NodeJS.ErrnoException | undefined)?.code;
			if (code === "ENOENT" || code === "ENOTDIR") {
				const parent = dirname(current);
				if (parent === current) return abs;
				tailSegments.push(basename(current));
				current = parent;
				continue;
			}
			throw err;
		}

		if (st.isSymbolicLink()) {
			// Resolve symlink target (works for both live and dangling symlinks).
			const linkTarget = readlinkSync(current);
			// Resolve parent directory of the symlink first so relative link targets are anchored cleanly.
			const currentDir = resolveCanonicalPath(dirname(current), hops + 1);
			const resolvedLink = isAbsolute(linkTarget)
				? linkTarget
				: resolve(currentDir, linkTarget);
			const combined =
				tailSegments.length > 0
					? join(resolvedLink, ...tailSegments.reverse())
					: resolvedLink;
			return resolveCanonicalPath(combined, hops + 1);
		}

		// Regular file / directory exists at `current`; canonicalize it and re-attach non-existent tail.
		const realBase = realpathSync(current);
		return tailSegments.length > 0 ? join(realBase, ...tailSegments.reverse()) : realBase;
	}
}

export function isPathInside(candidate: string, root: string): boolean {
	if (candidate === root) return true;
	const rel = relative(root, candidate);
	return rel !== "" && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

function isProtectedEnvFilename(filePath: string): boolean {
	const name = basename(filePath);
	if (name === ".env") return true;
	if (!name.startsWith(".env.")) return false;
	return !/^\.env\.(?:example|sample|template)$/i.test(name);
}

function matchesProtectedGlobOrPath(canonicalPath: string, pattern: string, realHome: string): boolean {
	const expanded = expandUserPath(pattern, realHome);
	if (expanded.endsWith("/*")) {
		const dir = resolveCanonicalPath(expanded.slice(0, -2));
		return isPathInside(canonicalPath, dir);
	}
	const resolved = resolveCanonicalPath(expanded);
	return canonicalPath === resolved;
}

function checkHardProtectedPath(canonicalPath: string, realHome: string): string | undefined {
	if (isProtectedEnvFilename(canonicalPath)) {
		return `敏感凭据文件 (${basename(canonicalPath)}) 禁止写入。`;
	}

	const sensitive = loadSensitivePaths();
	for (const rel of sensitive.secretDirs) {
		const dir = resolveCanonicalPath(join(realHome, rel));
		if (isPathInside(canonicalPath, dir)) {
			return `敏感凭据目录 (~/${rel}) 禁止写入。`;
		}
	}
	for (const rel of sensitive.secretFiles) {
		const file = resolveCanonicalPath(join(realHome, rel));
		if (canonicalPath === file) {
			return `受保护敏感配置 (~/${rel}) 禁止写入。`;
		}
	}
	for (const pattern of sensitive.writeProtectedPaths) {
		if (matchesProtectedGlobOrPath(canonicalPath, pattern, realHome)) {
			return `受保护代理配置路径 (${pattern}) 禁止写入。`;
		}
	}
	return undefined;
}

function isWorkspaceCarveOut(canonicalPath: string, realCwd: string): string | undefined {
	const dotGit = resolveCanonicalPath(join(realCwd, ".git"));
	if (canonicalPath === dotGit) {
		return "workspace .git";
	}
	const carveOuts: ReadonlyArray<{ path: string; label: string }> = [
		{ path: resolveCanonicalPath(join(realCwd, ".pi")), label: "workspace .pi/" },
		{ path: resolveCanonicalPath(join(realCwd, ".git", "hooks")), label: "workspace .git/hooks/" },
		{ path: resolveCanonicalPath(join(realCwd, ".git", "config")), label: "workspace .git/config" },
	];
	for (const carveOut of carveOuts) {
		if (isPathInside(canonicalPath, carveOut.path)) {
			return carveOut.label;
		}
	}
	return undefined;
}

/**
 * Classify a `write` / `edit` target path against the Codex-style workspace-write
 * boundary (same semantics as `codex-sandbox` bwrap):
 * - Malformed paths / symlink loops -> fail-closed needsReview
 * - Sensitive & agent-self-protection paths -> hardDenied
 * - Inside workspace (excluding .pi/, .git/hooks/, .git/config) when cwd is neither `/` nor `$HOME` -> allowed
 * - Inside `/tmp` (or OS tmpdir) -> allowed
 * - Anything else (external paths, live/dangling symlink escapes, workspace carve-outs, or cwd == `/` / `$HOME`) -> needsReview
 */
export function assessExternalWriteTarget(
	rawPath: string,
	cwd: string,
	options: { homeDir?: string; tmpRoots?: readonly string[] } = {},
): ExternalWriteAssessment {
	const realHome = safeRealpath(options.homeDir ?? homedir());
	const realCwd = safeRealpath(cwd);

	let expanded: string;
	try {
		expanded = normalizePiTargetPath(rawPath, realHome);
	} catch (err) {
		const msg = err instanceof Error ? err.message : String(err);
		return {
			needsReview: true,
			hardDenied: false,
			lexicalPath: rawPath,
			canonicalPath: rawPath,
			boundaryReason: `Unable to normalize target path safely (${msg})`,
		};
	}

	const lexicalPath = isAbsolute(expanded) ? resolve(expanded) : resolve(cwd, expanded);

	let canonicalPath: string;
	try {
		canonicalPath = resolveCanonicalPath(lexicalPath);
	} catch (err) {
		const msg = err instanceof Error ? err.message : String(err);
		return {
			needsReview: true,
			hardDenied: false,
			lexicalPath,
			canonicalPath: lexicalPath,
			boundaryReason: `Unable to canonicalize target path (${msg})`,
		};
	}

	const hardDenyReason = checkHardProtectedPath(canonicalPath, realHome);
	if (hardDenyReason) {
		return {
			needsReview: false,
			hardDenied: true,
			hardDenyReason,
			lexicalPath,
			canonicalPath,
		};
	}

	const tmpRoots = options.tmpRoots ?? [safeRealpath("/tmp"), safeRealpath(tmpdir())];
	for (const root of tmpRoots) {
		if (root && root !== sep && isPathInside(canonicalPath, safeRealpath(root))) {
			return {
				needsReview: false,
				hardDenied: false,
				lexicalPath,
				canonicalPath,
			};
		}
	}

	if (realCwd !== sep && realCwd !== realHome && isPathInside(canonicalPath, realCwd)) {
		const carveOut = isWorkspaceCarveOut(canonicalPath, realCwd);
		if (carveOut) {
			return {
				needsReview: true,
				hardDenied: false,
				lexicalPath,
				canonicalPath,
				boundaryReason: `Protected carve-out (${carveOut})`,
			};
		}
		return {
			needsReview: false,
			hardDenied: false,
			lexicalPath,
			canonicalPath,
		};
	}

	const boundaryReason =
		realCwd === sep || realCwd === realHome
			? `Workspace cwd is broad (${realCwd}); explicit approval required`
			: "Target path is outside the workspace and /tmp";

	return {
		needsReview: true,
		hardDenied: false,
		lexicalPath,
		canonicalPath,
		boundaryReason,
	};
}

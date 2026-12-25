import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseShellCommand } from "../codex-guardian/execpolicy.ts";

export interface SensitivePathsConfig {
	secretDirs: string[];
	secretFiles: string[];
	permissionPathDeny: string[];
	permissionPathAllowExceptions: string[];
	writeProtectedPaths: string[];
}

const FALLBACK_SENSITIVE_PATHS: SensitivePathsConfig = {
	secretDirs: [
		".ssh",
		".gnupg",
		".pam-gnupg",
		".password-store",
		".config/gh",
		".aws",
		".kube",
		".thunderbird",
		".config/thunderbird",
		".mozilla",
		".config/google-chrome",
		".config/chromium",
		".config/BraveSoftware",
		".omp/agent",
		".hermes",
		".pi/telegram",
		".pi/agent/sessions",
		".pi/agent/memory",
		".pi/agent/logs",
		".pi/agent/state",
		".local/share/keyrings",
	],
	secretFiles: [
		".config/environment.d/99-agent-secrets.conf",
		".pi/agent/auth.json",
		".pi/agent/telegram.json",
		".pi/agent/web-search.json",
		".pi/agent/settings.json",
		".pi/agent/codex-guardian.json",
		".pi/agent/codex-guardian.policy.json",
		".pi/agent/extensions/pi-permission-system/config.json",
		".pi/telegram/auth.json",
		".pi/telegram/telegram.json",
		".pi/telegram/settings.json",
		".pi/telegram/codex-guardian.json",
		".pi/telegram/codex-guardian.policy.json",
		".pi/telegram/extensions/pi-permission-system/config.json",
		".netrc",
		".git-credentials",
	],
	permissionPathDeny: [],
	permissionPathAllowExceptions: [],
	writeProtectedPaths: [],
};

const SAFE_ENV_TEMPLATE_RE = /^\.env\.(?:example|sample|template)$/i;
const SENSITIVE_ENV_KEY_RE =
	/(?:_API_KEY$|_APIKEY$|_TOKEN$|_SECRET$|_PASSWORD$|_PASSWD$|_PRIVATE_KEY$|_PAT$|_CREDENTIALS$|^OPENAI_|^ANTHROPIC_|^GEMINI_|^GOOGLE_API|^DEEPSEEK_|^GH_TOKEN$|^GITHUB_TOKEN$|^AWS_ACCESS|^AWS_SECRET|^TYPESAFE_)/i;
const IPC_AND_HOST_ENV_KEYS = new Set([
	"TMUX",
	"TMUX_PANE",
	"DBUS_SESSION_BUS_ADDRESS",
	"HYPRLAND_INSTANCE_SIGNATURE",
	"HYPRLAND_CMD",
	"WAYLAND_DISPLAY",
	"DISPLAY",
	"XAUTHORITY",
	"KITTY_LISTEN_ON",
	"KITTY_WINDOW_ID",
	"KITTY_PID",
	"KITTY_PUBLIC_KEY",
	"ALACRITTY_SOCKET",
	"ALACRITTY_WINDOW_ID",
	"SSH_AUTH_SOCK",
	"SSH_AGENT_PID",
	"GPG_AGENT_INFO",
	"NOTIFY_SOCKET",
	"XDG_RUNTIME_DIR",
]);
const PROXY_ENV_KEYS = new Set([
	"http_proxy",
	"https_proxy",
	"all_proxy",
	"HTTP_PROXY",
	"HTTPS_PROXY",
	"ALL_PROXY",
]);

const ENV_SCAN_SKIP_DIRS = new Set([
	".git",
	"node_modules",
	"target",
	".venv",
	"venv",
	"__pycache__",
	".next",
	"dist",
	"build",
	".cache",
]);
const MAX_ENV_SCAN_DEPTH = 6;
const MAX_ENV_SCAN_ENTRIES = 20_000;
const MAX_ENV_FILES = 128;

// Standalone offline ctfrun/ctfdbg invocation (single simple command, no newlines,
// no shell chaining/redirection/substitution/unsafe env/variable expansion, and no -n/--net flag).
export function isStandaloneOfflineCtfrunCommand(command: string): boolean {
	if (!command || /[\r\n]/.test(command)) return false;
	// Reject host-side input redirection (`<`), output redirection (`>`), and `$` expansion
	// outside single quotes (allowing single-quoted GDB expressions like `-ex 'x/10gx $rsp'`).
	let quote: "'" | '"' | null = null;
	for (let i = 0; i < command.length; i += 1) {
		const ch = command[i];
		if (quote === "'") {
			if (ch === "'") quote = null;
			continue;
		}
		if (quote === '"') {
			if (ch === "\\" && i + 1 < command.length) {
				i += 1;
				continue;
			}
			if (ch === "$" || ch === "`") return false;
			if (ch === '"') quote = null;
			continue;
		}
		if (ch === "\\" && i + 1 < command.length) {
			i += 1;
			continue;
		}
		if (ch === "'" || ch === '"') {
			quote = ch;
			continue;
		}
		if (ch === "<" || ch === ">" || ch === "$" || ch === "`") return false;
	}
	if (quote !== null) return false;
	const parsed = parseShellCommand(command);
	if (parsed.hasOpaqueConstruct || parsed.hasRedirection || parsed.hasUnsafeEnv) return false;
	if (parsed.units.length !== 1) return false;
	const unit = parsed.units[0];
	if (unit.envAssignments.length > 0 || unit.tokens.length === 0) return false;
	const bin = unit.tokens[0];
	if (bin !== "ctfrun" && bin !== "ctfdbg") return false;
	// Match ctfrun_parse_opts: reject any leading network flag (including quoted/escaped forms
	// already unquoted by parseShellCommand) before the wrapped target command starts.
	for (let i = 1; i < unit.tokens.length; i += 1) {
		const tok = unit.tokens[i];
		if (tok === "-n" || tok === "--net" || tok.startsWith("--net=")) return false;
		if (tok === "--no-net" || tok === "-h" || tok === "--help") continue;
		break;
	}
	return true;
}

let cachedSensitivePaths: SensitivePathsConfig | undefined;
let cachedBwrapPath: string | null | undefined;

export function loadSensitivePaths(): SensitivePathsConfig {
	if (cachedSensitivePaths) return cachedSensitivePaths;
	try {
		const here = dirname(fileURLToPath(import.meta.url));
		const raw = JSON.parse(readFileSync(join(here, "sensitive-paths.json"), "utf8")) as Partial<SensitivePathsConfig>;
		cachedSensitivePaths = {
			secretDirs: Array.isArray(raw.secretDirs) ? raw.secretDirs : FALLBACK_SENSITIVE_PATHS.secretDirs,
			secretFiles: Array.isArray(raw.secretFiles) ? raw.secretFiles : FALLBACK_SENSITIVE_PATHS.secretFiles,
			permissionPathDeny: Array.isArray(raw.permissionPathDeny) ? raw.permissionPathDeny : [],
			permissionPathAllowExceptions: Array.isArray(raw.permissionPathAllowExceptions)
				? raw.permissionPathAllowExceptions
				: [],
			writeProtectedPaths: Array.isArray(raw.writeProtectedPaths) ? raw.writeProtectedPaths : [],
		};
	} catch {
		cachedSensitivePaths = FALLBACK_SENSITIVE_PATHS;
	}
	return cachedSensitivePaths;
}

export function detectBwrapPath(): string | null {
	if (cachedBwrapPath !== undefined) return cachedBwrapPath;
	if (process.platform !== "linux") {
		cachedBwrapPath = null;
		return null;
	}
	const candidates = ["/usr/bin/bwrap", "/bin/bwrap"];
	for (const p of candidates) {
		if (existsSync(p)) {
			cachedBwrapPath = p;
			return p;
		}
	}
	const probe = spawnSync("which", ["bwrap"], { encoding: "utf8", timeout: 1000 });
	const found = probe.status === 0 ? probe.stdout.trim() : "";
	cachedBwrapPath = found && existsSync(found) ? found : null;
	return cachedBwrapPath;
}

export function safeRealpath(p: string): string {
	try {
		return realpathSync(p);
	} catch {
		return resolve(p);
	}
}

/**
 * If cwd is a git worktree whose `.git` file points outside cwd (e.g., to parent repo's
 * `.git/worktrees/<name>`), return the parent `.git` root so git commands can lock/update refs.
 */
function resolveExternalGitDir(cwd: string): string | undefined {
	const dotGit = join(cwd, ".git");
	try {
		const st = statSync(dotGit);
		if (!st.isFile()) return undefined;
		const content = readFileSync(dotGit, "utf8");
		const match = /^gitdir:\s*(.+)\s*$/m.exec(content);
		if (!match?.[1]) return undefined;
		const rawTarget = match[1].trim();
		const target = isAbsolute(rawTarget) ? rawTarget : resolve(cwd, rawTarget);
		const realTarget = safeRealpath(target);
		const worktreesMarker = `${join("", ".git", "worktrees")}/`;
		const idx = realTarget.indexOf(worktreesMarker);
		const root = idx !== -1 ? realTarget.slice(0, idx + 4) : realTarget;
		return existsSync(root) ? root : undefined;
	} catch {
		return undefined;
	}
}

/**
 * Recursively find workspace `.env` / `.env.*` secret files (excluding safe templates)
 * with bounded depth and entry count so large repos stay fast.
 */
export function collectWorkspaceEnvFiles(cwd: string): string[] {
	const results: string[] = [];
	const queue: Array<{ dir: string; depth: number }> = [{ dir: cwd, depth: 0 }];
	let visited = 0;

	while (queue.length > 0 && visited < MAX_ENV_SCAN_ENTRIES && results.length < MAX_ENV_FILES) {
		const current = queue.shift()!;
		let entries;
		try {
			entries = readdirSync(current.dir, { withFileTypes: true });
		} catch {
			continue;
		}
		for (const entry of entries) {
			visited += 1;
			if (visited > MAX_ENV_SCAN_ENTRIES || results.length >= MAX_ENV_FILES) break;

			const name = entry.name;
			const full = join(current.dir, name);
			if (entry.isDirectory()) {
				if (current.depth < MAX_ENV_SCAN_DEPTH && !ENV_SCAN_SKIP_DIRS.has(name)) {
					queue.push({ dir: full, depth: current.depth + 1 });
				}
				continue;
			}
			if (name !== ".env" && !name.startsWith(".env.")) continue;
			if (SAFE_ENV_TEMPLATE_RE.test(name)) continue;
			if (entry.isFile()) {
				results.push(full);
			} else if (entry.isSymbolicLink()) {
				try {
					if (statSync(full).isFile()) results.push(full);
				} catch {
					// ignore broken symlink
				}
			}
		}
	}
	return results;
}

export function buildSanitizedEnv(
	baseEnv: NodeJS.ProcessEnv | undefined,
	allowNetwork: boolean,
): NodeJS.ProcessEnv {
	const out: NodeJS.ProcessEnv = {};
	const source = baseEnv ?? process.env;
	for (const [key, val] of Object.entries(source)) {
		if (val === undefined) continue;
		if (SENSITIVE_ENV_KEY_RE.test(key)) continue;
		if (IPC_AND_HOST_ENV_KEYS.has(key)) continue;
		if (!allowNetwork && PROXY_ENV_KEYS.has(key)) continue;
		out[key] = val;
	}
	out.TMPDIR = "/tmp";
	out.PI_SANDBOX = allowNetwork ? "workspace-write-net" : "workspace-write";
	return out;
}

function appendProtectedWorkspacePaths(
	args: string[],
	gitRoot: string | undefined,
	realCwd: string,
	home: string,
	sensitive: SensitivePathsConfig,
): void {
	const protectedPaths: string[] = [join(realCwd, ".pi")];
	const directGitDir = join(realCwd, ".git");
	if (existsSync(directGitDir)) {
		try {
			const st = statSync(directGitDir);
			if (st.isDirectory()) {
				protectedPaths.push(join(directGitDir, "hooks"), join(directGitDir, "config"));
			} else if (st.isFile()) {
				// Git worktree `.git` pointer file must stay read-only so sandboxed commands
				// cannot redirect `gitdir:` to an attacker-controlled config/hooks directory.
				protectedPaths.push(directGitDir);
			}
		} catch {
			// ignore
		}
	}
	if (gitRoot) {
		protectedPaths.push(join(gitRoot, "hooks"), join(gitRoot, "config"));
	}
	for (const pattern of sensitive.writeProtectedPaths) {
		const trimmed = pattern.trim();
		const isDirGlob = trimmed.endsWith("/*");
		const rawPath = isDirGlob ? trimmed.slice(0, -2) : trimmed;
		const expanded = rawPath === "~" ? home : rawPath.startsWith("~/") ? join(home, rawPath.slice(2)) : rawPath;
		if (!existsSync(expanded)) continue;
		const resolvedTarget = safeRealpath(expanded);
		// Only add extra --ro-bind carve-outs when the target overlaps the writable cwd/gitRoot
		// (outside cwd, `/` is already mounted read-only via `--ro-bind / /`).
		const overlaps = (base: string | undefined): boolean =>
			Boolean(base && (resolvedTarget === base || resolvedTarget.startsWith(`${base}/`)));
		if (overlaps(realCwd) || overlaps(gitRoot)) {
			protectedPaths.push(resolvedTarget);
		}
	}
	const seen = new Set<string>();
	for (const target of protectedPaths) {
		if (seen.has(target) || !existsSync(target)) continue;
		seen.add(target);
		args.push("--ro-bind", target, target);
	}
}

export interface BuildBwrapOptions {
	/**
	 * When provided, clears inherited env (`--clearenv`) and explicitly binds each
	 * key/value via `--setenv`. Useful when launching inside tmux whose server
	 * carries unsanitized host environment variables.
	 */
	env?: NodeJS.ProcessEnv;
	/**
	 * Isolate terminal session with `--new-session` (default: true).
	 * Set false ONLY inside a dedicated private tmux PTY so interactive signals
	 * (Ctrl-C / job control) still reach the foreground process group.
	 */
	newSession?: boolean;
}

export function buildBwrapArgs(
	cwd: string,
	allowNetwork: boolean,
	options: BuildBwrapOptions = {},
): string[] {
	const home = safeRealpath(homedir());
	const realCwd = safeRealpath(cwd);
	const sensitive = loadSensitivePaths();
	const args: string[] = [
		"--ro-bind",
		"/",
		"/",
		"--dev",
		"/dev",
		"--proc",
		"/proc",
		// Private tmpfs for /tmp and /run: blocks access to host tmux/X11/Wayland/Hyprland/D-Bus/agent sockets.
		"--tmpfs",
		"/tmp",
		"--tmpfs",
		"/run",
	];

	// Preserve DNS config if /etc/resolv.conf symlinks into /run (e.g., systemd-resolved / NetworkManager).
	try {
		const realResolv = realpathSync("/etc/resolv.conf");
		if (realResolv.startsWith("/run/") && existsSync(realResolv) && statSync(realResolv).isFile()) {
			args.push("--ro-bind", realResolv, realResolv);
		}
	} catch {
		// ignore if absent
	}

	// Only mount cwd writable when it is NOT `/` or `$HOME` itself.
	let extGitDir: string | undefined;
	if (realCwd !== "/" && realCwd !== home && existsSync(realCwd)) {
		args.push("--bind", realCwd, realCwd);
		extGitDir = resolveExternalGitDir(realCwd);
		if (extGitDir && extGitDir !== "/" && extGitDir !== home && !extGitDir.startsWith(`${realCwd}/`)) {
			args.push("--bind", extGitDir, extGitDir);
		}
		// Codex-style carve-outs: keep .git/hooks, .git/config, worktree .git pointer,
		// .pi, and write-protected agent paths read-only inside writable workspace.
		appendProtectedWorkspacePaths(args, extGitDir, realCwd, home, sensitive);
	}

	// Mask sensitive host directories & files LAST so they stay hidden even inside/under home.
	const maskedDirPrefixes: string[] = [];
	for (const rel of sensitive.secretDirs) {
		const full = join(home, rel);
		try {
			if (existsSync(full) && statSync(full).isDirectory()) {
				args.push("--tmpfs", full);
				maskedDirPrefixes.push(`${rel.replace(/\/+$/, "")}/`);
			}
		} catch {
			// skip inaccessible paths
		}
	}
	for (const rel of sensitive.secretFiles) {
		if (maskedDirPrefixes.some((prefix) => rel.startsWith(prefix))) continue;
		const full = join(home, rel);
		try {
			if (existsSync(full) && statSync(full).isFile()) {
				args.push("--ro-bind", "/dev/null", full);
			}
		} catch {
			// skip inaccessible paths
		}
	}
	for (const envFile of collectWorkspaceEnvFiles(realCwd)) {
		args.push("--ro-bind", "/dev/null", envFile);
	}

	if (options.env) {
		args.push("--clearenv");
		for (const [key, val] of Object.entries(options.env)) {
			if (val !== undefined) {
				args.push("--setenv", key, val);
			}
		}
	}

	args.push("--unshare-pid", "--unshare-ipc");
	if (!allowNetwork) {
		args.push("--unshare-net");
	}
	if (options.newSession !== false) {
		args.push("--new-session");
	}
	args.push("--die-with-parent", "--chdir", realCwd, "--");
	return args;
}

export function buildInteractiveStartArgv(
	cmd: string,
	cwd: string,
	sandbox: "workspace-write" | "workspace-write-net" | "host",
	bwrapPath: string | null = detectBwrapPath(),
	baseEnv: NodeJS.ProcessEnv = process.env,
): { argv: string[]; effectiveSandbox: "workspace-write" | "workspace-write-net" | "host" } {
	if (sandbox === "host" || !bwrapPath) {
		return { argv: ["/bin/bash", "-c", cmd], effectiveSandbox: "host" };
	}
	const allowNetwork = sandbox === "workspace-write-net";
	const sanitizedEnv = buildSanitizedEnv(baseEnv, allowNetwork);
	const bwrapArgs = buildBwrapArgs(cwd, allowNetwork, { env: sanitizedEnv, newSession: false });
	return {
		argv: [bwrapPath, ...bwrapArgs, "/bin/bash", "-c", cmd],
		effectiveSandbox: sandbox,
	};
}

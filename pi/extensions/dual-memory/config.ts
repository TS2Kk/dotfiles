import {
	chmodSync,
	closeSync,
	existsSync,
	fsyncSync,
	mkdirSync,
	openSync,
	readFileSync,
	renameSync,
	writeSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import {
	ALL_THINKING_LEVELS,
	isValidThinkingLevel,
} from "../shared/bottom-panel.ts";
import type { DualMemoryConfig, MemoryThinkingLevel } from "./types.ts";

export const CONFIG_FILENAME = "dual-memory.json";
export const GLOBAL_MAX_PRESETS = [2000, 3000, 4000, 5000, 6000] as const;
export const PROJECT_MAX_PRESETS = [4000, 6000, 8000, 10000] as const;
export const MIN_TURNS_PRESETS = [2, 3, 5, 8] as const;

export function resolveAgentDir(): string {
	const envDir = process.env.PI_CODING_AGENT_DIR?.trim();
	if (envDir) return envDir;
	return join(homedir(), ".pi", "agent");
}

export function getGlobalMemoryConfigPath(agentDir = resolveAgentDir()): string {
	return join(agentDir, CONFIG_FILENAME);
}

export function getDefaultMemoryConfig(): DualMemoryConfig {
	return {
		titleThinking: "off",
	autoTitle: true,
		autoExtract: true,
		autoCompact: true,
		provider: "magpie",
		model: "rainyun/deepseek-v4.1-flash-1214",
		thinkingLevel: "low",
		globalMaxChars: 4000,
		projectMaxChars: 6000,
		softCompactRatio: 0.8,
		compactTargetRatio: 0.75,
		minNewUserTurns: 3,
		cooldownMs: 300_000,
		timeoutMs: 25_000,
		maxBackups: 5,
	};
}

function parseRawObject(filePath: string): Record<string, unknown> | null {
	if (!existsSync(filePath)) return null;
	try {
		const parsed: unknown = JSON.parse(readFileSync(filePath, "utf8"));
		if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
			return parsed as Record<string, unknown>;
		}
		return null;
	} catch {
		return null;
	}
}

function clampInt(raw: unknown, min: number, max: number, fallback: number): number {
	if (typeof raw !== "number" || !Number.isFinite(raw)) return fallback;
	const rounded = Math.floor(raw);
	if (rounded < min || rounded > max) return fallback;
	return rounded;
}

function clampFloat(raw: unknown, min: number, max: number, fallback: number): number {
	if (typeof raw !== "number" || !Number.isFinite(raw)) return fallback;
	if (raw < min || raw > max) return fallback;
	return raw;
}

export function normalizeMemoryConfig(raw: Record<string, unknown> | null): DualMemoryConfig {
	const defaults = getDefaultMemoryConfig();
	if (!raw) return defaults;

	const autoExtract = typeof raw.autoExtract === "boolean" ? raw.autoExtract : defaults.autoExtract;
	const autoCompact = typeof raw.autoCompact === "boolean" ? raw.autoCompact : defaults.autoCompact;

	const provider =
		typeof raw.provider === "string" && raw.provider.trim()
			? raw.provider.trim()
			: raw.provider === null
				? undefined
				: defaults.provider;

	const model =
		typeof raw.model === "string" && raw.model.trim()
			? raw.model.trim()
			: raw.model === null
				? undefined
				: defaults.model;

	const thinkingLevel: MemoryThinkingLevel =
		typeof raw.thinkingLevel === "string" && isValidThinkingLevel(raw.thinkingLevel)
			? raw.thinkingLevel
			: defaults.thinkingLevel;

	const globalMaxChars = clampInt(raw.globalMaxChars, 500, 20_000, defaults.globalMaxChars);
	const projectMaxChars = clampInt(raw.projectMaxChars, 500, 20_000, defaults.projectMaxChars);
	const softCompactRatio = clampFloat(raw.softCompactRatio, 0.5, 0.95, defaults.softCompactRatio);
	const compactTargetRatio = Math.min(
		softCompactRatio,
		clampFloat(raw.compactTargetRatio, 0.4, 0.9, defaults.compactTargetRatio),
	);
	const minNewUserTurns = clampInt(raw.minNewUserTurns, 1, 50, defaults.minNewUserTurns);
	const cooldownMs = clampInt(raw.cooldownMs, 10_000, 3_600_000, defaults.cooldownMs);
	const timeoutMs = clampInt(raw.timeoutMs, 3_000, 120_000, defaults.timeoutMs);
	const maxBackups = clampInt(raw.maxBackups, 1, 30, defaults.maxBackups);

	return {
		titleThinking: typeof raw.titleThinking === "string" && isValidThinkingLevel(raw.titleThinking) ? raw.titleThinking : "off",
		titleModel: typeof raw.titleModel === "string" && raw.titleModel.includes("/") ? raw.titleModel.trim() : undefined,
		autoTitle: typeof raw.autoTitle === "boolean" ? raw.autoTitle : defaults.autoTitle,
		autoExtract,
		autoCompact,
		provider,
		model,
		thinkingLevel,
		globalMaxChars,
		projectMaxChars,
		softCompactRatio,
		compactTargetRatio,
		minNewUserTurns,
		cooldownMs,
		timeoutMs,
		maxBackups,
	};
}

export function loadMemoryConfig(agentDir = resolveAgentDir()): DualMemoryConfig {
	const raw = parseRawObject(getGlobalMemoryConfigPath(agentDir));
	return normalizeMemoryConfig(raw);
}

export function saveGlobalMemoryPatch(
	patch: Partial<DualMemoryConfig>,
	agentDir = resolveAgentDir(),
): string {
	const targetPath = getGlobalMemoryConfigPath(agentDir);
	const existing = parseRawObject(targetPath) ?? {};
	const next: Record<string, unknown> = { ...existing };

	for (const [key, value] of Object.entries(patch)) {
		if (value === undefined) {
			next[key] = null;
		} else {
			next[key] = value;
		}
	}

	mkdirSync(dirname(targetPath), { recursive: true, mode: 0o700 });
	const tmpPath = `${targetPath}.tmp.${process.pid}.${Date.now()}`;
	const content = `${JSON.stringify(next, null, 2)}\n`;
	const fd = openSync(tmpPath, "w", 0o600);
	try {
		writeSync(fd, content, 0, "utf8");
		fsyncSync(fd);
	} finally {
		closeSync(fd);
	}
	renameSync(tmpPath, targetPath);
	try {
		chmodSync(targetPath, 0o600);
	} catch {
		// ignore permission tightening errors
	}
	return targetPath;
}

export { ALL_THINKING_LEVELS, isValidThinkingLevel };

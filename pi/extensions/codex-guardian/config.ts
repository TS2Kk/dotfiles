import { chmodSync, closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, writeSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type {
	ExecPolicyDecision,
	ExecPolicyRule,
	ExecPolicyScope,
	GuardianConfig,
	GuardianProfile,
	GuardianThinkingLevel,
	ReviewerMode,
} from "./types.ts";

export const CONFIG_FILENAME = "codex-guardian.json";
export const POLICY_FILENAME = "codex-guardian.policy.json";

export const ALL_THINKING_LEVELS: readonly GuardianThinkingLevel[] = [
	"off",
	"minimal",
	"low",
	"medium",
	"high",
	"xhigh",
	"max",
];

const VALID_REVIEWERS = new Set<ReviewerMode>(["auto", "user"]);
const VALID_PROFILES = new Set<GuardianProfile>(["local", "telegram"]);
const VALID_THINKING_LEVELS = new Set<GuardianThinkingLevel>(ALL_THINKING_LEVELS);
const VALID_DECISIONS = new Set<ExecPolicyDecision>(["allow", "allow-net", "prompt", "deny"]);
const VALID_SCOPES = new Set<ExecPolicyScope>(["sandbox", "permission", "all"]);

export interface ThinkingCapableModelLike {
	reasoning?: boolean;
	thinkingLevelMap?: Partial<Record<GuardianThinkingLevel, string | null | undefined>>;
}

/**
 * Mirror `@earendil-works/pi-ai`'s `getSupportedThinkingLevels` without requiring
 * runtime package resolution in standalone Node test runners.
 */
export function getModelSupportedThinkingLevels(
	model: ThinkingCapableModelLike | undefined,
): GuardianThinkingLevel[] {
	if (!model) return ["off", "minimal", "low", "medium", "high"];
	if (!model.reasoning) return ["off"];
	const levels = ALL_THINKING_LEVELS.filter((level) => {
		const mapped = model.thinkingLevelMap?.[level];
		if (mapped === null) return false;
		if (level === "xhigh" || level === "max") return mapped !== undefined;
		return true;
	});
	return levels.length > 0 ? levels : ["off"];
}

/**
 * Clamp a requested thinking level to the closest level supported by `model`,
 * matching `@earendil-works/pi-ai`'s `clampThinkingLevel` semantics.
 */
export function resolveEffectiveThinkingLevel(
	model: ThinkingCapableModelLike | undefined,
	requested: GuardianThinkingLevel,
): GuardianThinkingLevel {
	const available = getModelSupportedThinkingLevels(model);
	if (available.includes(requested)) return requested;
	const reqIdx = ALL_THINKING_LEVELS.indexOf(requested);
	if (reqIdx === -1) return available[0] ?? "off";
	for (let i = reqIdx; i < ALL_THINKING_LEVELS.length; i += 1) {
		const candidate = ALL_THINKING_LEVELS[i];
		if (available.includes(candidate)) return candidate;
	}
	for (let i = reqIdx - 1; i >= 0; i -= 1) {
		const candidate = ALL_THINKING_LEVELS[i];
		if (available.includes(candidate)) return candidate;
	}
	return available[0] ?? "off";
}

export function isValidThinkingLevel(value: string): value is GuardianThinkingLevel {
	return VALID_THINKING_LEVELS.has(value as GuardianThinkingLevel);
}

export function resolveAgentDir(): string {
	const envDir = process.env.PI_CODING_AGENT_DIR?.trim();
	if (envDir) return envDir;
	return join(homedir(), ".pi", "agent");
}

export function getGlobalGuardianConfigPath(agentDir = resolveAgentDir()): string {
	return join(agentDir, CONFIG_FILENAME);
}

export function getGlobalGuardianPolicyPath(agentDir = resolveAgentDir()): string {
	return join(agentDir, POLICY_FILENAME);
}

export function getProjectGuardianConfigPath(cwd: string): string {
	return join(cwd, ".pi", CONFIG_FILENAME);
}

export function getDefaultGuardianConfig(profile: GuardianProfile = "local"): GuardianConfig {
	if (profile === "telegram") {
		return {
			reviewer: "auto",
			profile: "telegram",
			provider: "opencode-go",
			model: "deepseek-v4.1-flash-fast",
			thinkingLevel: "low",
			maxAutoApproveRisk: "low",
			minAuthorizationForMedium: "high",
			timeoutMs: 8000,
			strictAutoReview: true,
			instructions:
				"Conservative unattended remote Telegram session. Auto-approve ONLY clearly safe, low-risk read-only or benign local workspace inspection. Deny any privileged, destructive, external write, secret-touching, or unrequested remote network operation.",
			rules: [],
		};
	}
	return {
		reviewer: "auto",
		profile: "local",
		provider: "opencode-go",
		model: "deepseek-v4.1-flash-fast",
		thinkingLevel: "low",
		maxAutoApproveRisk: "medium",
		minAuthorizationForMedium: "medium",
		timeoutMs: 10000,
		strictAutoReview: true,
		rules: [],
	};
}

function sanitizeRule(raw: unknown): ExecPolicyRule | null {
	if (typeof raw !== "object" || raw === null) return null;
	const obj = raw as Record<string, unknown>;
	if (!Array.isArray(obj.pattern) || obj.pattern.length === 0) return null;

	const pattern: Array<string | string[]> = [];
	for (const slot of obj.pattern) {
		if (typeof slot === "string" && slot.length > 0) {
			pattern.push(slot);
		} else if (
			Array.isArray(slot) &&
			slot.length > 0 &&
			slot.every((item) => typeof item === "string" && item.length > 0)
		) {
			pattern.push([...slot]);
		} else {
			return null;
		}
	}

	if (typeof obj.decision !== "string" || !VALID_DECISIONS.has(obj.decision as ExecPolicyDecision)) {
		return null;
	}

	const rule: ExecPolicyRule = {
		pattern,
		decision: obj.decision as ExecPolicyDecision,
	};

	if (
		Array.isArray(obj.matchAnyArg) &&
		obj.matchAnyArg.length > 0 &&
		obj.matchAnyArg.every((item) => typeof item === "string" && item.length > 0)
	) {
		rule.matchAnyArg = [...obj.matchAnyArg];
	}
	if (typeof obj.justification === "string" && obj.justification.trim()) {
		rule.justification = obj.justification.trim();
	}
	if (typeof obj.scope === "string" && VALID_SCOPES.has(obj.scope as ExecPolicyScope)) {
		rule.scope = obj.scope as ExecPolicyScope;
	}
	return rule;
}

function parseRawConfigObject(filePath: string): Record<string, unknown> | null {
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

export function normalizeGuardianConfig(
	raw: Record<string, unknown> | null,
	fallbackProfile: GuardianProfile = "local",
): GuardianConfig {
	const profile: GuardianProfile =
		raw && typeof raw.profile === "string" && VALID_PROFILES.has(raw.profile as GuardianProfile)
			? (raw.profile as GuardianProfile)
			: fallbackProfile;
	const defaults = getDefaultGuardianConfig(profile);
	if (!raw) return defaults;

	const reviewer: ReviewerMode =
		typeof raw.reviewer === "string" && VALID_REVIEWERS.has(raw.reviewer as ReviewerMode)
			? (raw.reviewer as ReviewerMode)
			: defaults.reviewer;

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

	const thinkingLevel: GuardianThinkingLevel =
		typeof raw.thinkingLevel === "string" && VALID_THINKING_LEVELS.has(raw.thinkingLevel as GuardianThinkingLevel)
			? (raw.thinkingLevel as GuardianThinkingLevel)
			: defaults.thinkingLevel;

	const maxAutoApproveRisk: "low" | "medium" =
		raw.maxAutoApproveRisk === "low" || raw.maxAutoApproveRisk === "medium"
			? raw.maxAutoApproveRisk
			: defaults.maxAutoApproveRisk;

	const minAuthorizationForMedium: "medium" | "high" =
		raw.minAuthorizationForMedium === "medium" || raw.minAuthorizationForMedium === "high"
			? raw.minAuthorizationForMedium
			: defaults.minAuthorizationForMedium;

	const timeoutMs =
		typeof raw.timeoutMs === "number" && Number.isFinite(raw.timeoutMs) && raw.timeoutMs >= 1000 && raw.timeoutMs <= 60000
			? Math.floor(raw.timeoutMs)
			: defaults.timeoutMs;

	const strictAutoReview =
		typeof raw.strictAutoReview === "boolean" ? raw.strictAutoReview : defaults.strictAutoReview;

	const instructions =
		typeof raw.instructions === "string" && raw.instructions.trim()
			? raw.instructions.trim()
			: defaults.instructions;

	const rules: ExecPolicyRule[] = [];
	if (Array.isArray(raw.rules)) {
		for (const item of raw.rules) {
			const clean = sanitizeRule(item);
			if (clean) rules.push(clean);
		}
	}

	return {
		reviewer,
		profile,
		provider,
		model,
		thinkingLevel,
		maxAutoApproveRisk,
		minAuthorizationForMedium,
		timeoutMs,
		strictAutoReview,
		instructions,
		rules,
	};
}

function parseRulesArray(raw: unknown): ExecPolicyRule[] {
	const rules: ExecPolicyRule[] = [];
	if (Array.isArray(raw)) {
		for (const item of raw) {
			const clean = sanitizeRule(item);
			if (clean) rules.push(clean);
		}
	}
	return rules;
}

/**
 * Load global Guardian config from two layers:
 * 1. Managed baseline policy (`codex-guardian.policy.json`, updated by `install.sh --apply`):
 *    provides baseline `rules`, `instructions`, and defaults.
 * 2. User runtime state (`codex-guardian.json`, preserved across installs and mutated by `/guardian`):
 *    provides user preference overrides (`reviewer`, `provider`, `model`, `maxAutoApproveRisk`, etc.)
 *    and optional `extraRules`. When no separate policy file exists, falls back to single-file mode.
 * 3. Optional project-local `.pi/codex-guardian.json` rules ONLY when `projectTrusted === true`.
 *
 * Security invariant: project-local config can NEVER weaken global `strictAutoReview`,
 * raise `maxAutoApproveRisk`, lower `minAuthorizationForMedium`, override global `deny`/`prompt`
 * rules (most-restrictive-wins), or inject custom system-prompt instructions.
 */
export function loadGuardianConfig(options: {
	agentDir?: string;
	cwd?: string;
	projectTrusted?: boolean;
}): GuardianConfig {
	const agentDir = options.agentDir ?? resolveAgentDir();
	const inferredProfile: GuardianProfile = agentDir.endsWith("/telegram") ? "telegram" : "local";
	const policyRaw = parseRawConfigObject(getGlobalGuardianPolicyPath(agentDir));
	const userRaw = parseRawConfigObject(getGlobalGuardianConfigPath(agentDir));

	let base: GuardianConfig;
	if (policyRaw) {
		// Merge baseline policy with user runtime overrides while always keeping managed baseline rules/instructions.
		const merged: Record<string, unknown> = { ...policyRaw };
		if (userRaw) {
			for (const key of [
				"reviewer",
				"provider",
				"model",
				"thinkingLevel",
				"maxAutoApproveRisk",
				"minAuthorizationForMedium",
				"timeoutMs",
				"strictAutoReview",
			]) {
				if (key in userRaw) {
					merged[key] = userRaw[key];
				}
			}
		}
		base = normalizeGuardianConfig(merged, inferredProfile);
		if (userRaw && Array.isArray(userRaw.extraRules)) {
			base.rules.push(...parseRulesArray(userRaw.extraRules));
		}
	} else {
		base = normalizeGuardianConfig(userRaw, inferredProfile);
		if (userRaw && Array.isArray(userRaw.extraRules)) {
			base.rules.push(...parseRulesArray(userRaw.extraRules));
		}
	}

	if (options.cwd && options.projectTrusted === true) {
		const projectRaw = parseRawConfigObject(getProjectGuardianConfigPath(options.cwd));
		if (projectRaw && Array.isArray(projectRaw.rules)) {
			base.rules.push(...parseRulesArray(projectRaw.rules));
		}
	}

	return base;
}

export function saveGlobalGuardianPatch(
	patch: Partial<
		Pick<
			GuardianConfig,
			"reviewer" | "provider" | "model" | "thinkingLevel" | "maxAutoApproveRisk" | "strictAutoReview"
		>
	>,
	agentDir = resolveAgentDir(),
): string {
	const targetPath = getGlobalGuardianConfigPath(agentDir);
	const hasSeparatePolicy = existsSync(getGlobalGuardianPolicyPath(agentDir));
	const existing = parseRawConfigObject(targetPath) ?? {};
	const next: Record<string, unknown> = { ...existing };

	if (hasSeparatePolicy) {
		// Avoid freezing stale baseline rules/instructions into the state override file.
		delete next.rules;
		delete next.instructions;
	}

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

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type {
	ExecPolicyDecision,
	ExecPolicyRule,
	ExecPolicyScope,
	GuardianConfig,
	GuardianProfile,
	ReviewerMode,
} from "./types.ts";

export const CONFIG_FILENAME = "codex-guardian.json";

const VALID_REVIEWERS = new Set<ReviewerMode>(["auto", "user"]);
const VALID_PROFILES = new Set<GuardianProfile>(["local", "telegram"]);
const VALID_DECISIONS = new Set<ExecPolicyDecision>(["allow", "allow-net", "prompt", "deny"]);
const VALID_SCOPES = new Set<ExecPolicyScope>(["sandbox", "permission", "all"]);

export function resolveAgentDir(): string {
	const envDir = process.env.PI_CODING_AGENT_DIR?.trim();
	if (envDir) return envDir;
	return join(homedir(), ".pi", "agent");
}

export function getGlobalGuardianConfigPath(agentDir = resolveAgentDir()): string {
	return join(agentDir, CONFIG_FILENAME);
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
		maxAutoApproveRisk,
		minAuthorizationForMedium,
		timeoutMs,
		strictAutoReview,
		instructions,
		rules,
	};
}

/**
 * Load global Guardian config and optionally append project-local execpolicy rules
 * ONLY when `projectTrusted === true`.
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
	const globalRaw = parseRawConfigObject(getGlobalGuardianConfigPath(agentDir));
	const base = normalizeGuardianConfig(globalRaw, inferredProfile);

	if (options.cwd && options.projectTrusted === true) {
		const projectRaw = parseRawConfigObject(getProjectGuardianConfigPath(options.cwd));
		if (projectRaw && Array.isArray(projectRaw.rules)) {
			for (const item of projectRaw.rules) {
				const clean = sanitizeRule(item);
				if (clean) base.rules.push(clean);
			}
		}
	}

	return base;
}

export function saveGlobalGuardianPatch(
	patch: Partial<Pick<GuardianConfig, "reviewer" | "provider" | "model" | "maxAutoApproveRisk" | "strictAutoReview">>,
	agentDir = resolveAgentDir(),
): string {
	const targetPath = getGlobalGuardianConfigPath(agentDir);
	const existing = parseRawConfigObject(targetPath) ?? {};
	const next: Record<string, unknown> = { ...existing };

	for (const [key, value] of Object.entries(patch)) {
		if (value === undefined) {
			next[key] = null;
		} else {
			next[key] = value;
		}
	}

	mkdirSync(dirname(targetPath), { recursive: true });
	const tmpPath = `${targetPath}.tmp.${process.pid}.${Date.now()}`;
	writeFileSync(tmpPath, `${JSON.stringify(next, null, 2)}\n`, "utf8");
	renameSync(tmpPath, targetPath);
	return targetPath;
}

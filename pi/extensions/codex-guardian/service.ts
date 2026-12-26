import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type {
	GuardianConfig,
	GuardianDecision,
	GuardianRequest,
	GuardianSessionGrantOutcome,
	GuardianStats,
	ReviewerMode,
} from "./types.ts";

/** Shared prompt labels for session-scoped "always allow" confirmations. */
export const SESSION_ALLOW_FILE_LABEL = "Always allow writes to this file in this conversation";
export const SESSION_ALLOW_CWD_LABEL = "Always allow this directory in this conversation";
export const SESSION_ALLOW_COMMAND_NETWORK_LABEL =
	"Always allow this command (network only) in this conversation";
export const SESSION_ALLOW_COMMAND_UNSANDBOXED_LABEL =
	"Always allow this command (unsandboxed) in this conversation";

/**
 * Process-global symbol slots so sibling extensions (`codex-sandbox.ts`) and
 * `@gotgenes/pi-permission-system` interoperate reliably across jiti's
 * per-extension module isolation (`moduleCache: false`).
 */
const GUARDIAN_SERVICES_KEY = Symbol.for("pi:codex-guardian:session-services");
const PERMISSION_SYSTEM_SERVICES_KEY = Symbol.for(
	"@gotgenes/pi-permission-system:session-services",
);

export interface GuardianService {
	review(
		request: GuardianRequest,
		ctx: Pick<ExtensionContext, "model" | "modelRegistry" | "sessionManager" | "hasUI" | "mode" | "ui">,
		signal?: AbortSignal,
	): Promise<GuardianDecision>;
	getMode(): ReviewerMode;
	setMode(mode: ReviewerMode, persist?: boolean): void;
	getConfig(): GuardianConfig;
	getStats(): GuardianStats;
	recordPrompt?(): void;
	recordSessionCommandGrant?(command: string, cwd: string, outcome: GuardianSessionGrantOutcome): void;
	recordSessionPathGrant?(path: string, recursive?: boolean): void;
}

/** Whether a confirmation prompt became stale due to policy reload or session switch. */
export function guardianPromptStateChanged(
	guardian: GuardianService | undefined,
	configBefore: GuardianConfig | undefined,
	sessionBefore: string | undefined,
	sessionNow: string | undefined,
): boolean {
	if (!guardian) return false;
	const configNow = guardian.getConfig();
	return configNow !== configBefore || configNow.policy?.kind === "fault" ||
		(sessionNow ?? undefined) !== (sessionBefore ?? undefined);
}

export interface PermissionSystemAuthorizerVerdict {
	kind: "allow" | "deny" | "defer";
	reason?: string;
}

export interface PermissionSystemAuthorizerLog {
	review(event: string, details?: Record<string, unknown>): void;
	debug(event: string, details?: Record<string, unknown>): void;
}

export interface PermissionSystemPromptDetails {
	requestId: string;
	source: string;
	agentName: string | null;
	payload?: {
		kind?: string;
		request?: {
			surface?: string;
			toolName?: string | null;
			invokedToolName?: string | null;
			value?: string;
			matchedPattern?: string | null;
			executedUnit?: string | null;
			requester?: {
				agentName?: string | null;
				forwarded?: boolean;
			};
		};
		evidence?: ReadonlyArray<{
			label: string;
			text: string;
			detail?: string | null;
		}>;
	};
	toolName?: string;
	path?: string;
	command?: string;
	ruleFloor?: unknown;
	target?: string;
	surface?: string | null;
	value?: string | null;
	forwarding?: {
		requesterAgentName?: string | null;
		requesterSessionId?: string | null;
	};
	accessIntent?: {
		surface?: string;
		matchValues?: string[];
		boundaryValue?: string | null;
		delegationLicense?: string | null;
	};
}

export interface PermissionSystemServiceLike {
	registerAuthorizer(
		name: string,
		authorize: (
			details: PermissionSystemPromptDetails,
			query: unknown,
			log: PermissionSystemAuthorizerLog,
		) => Promise<PermissionSystemAuthorizerVerdict>,
	): () => void;
}

function getGuardianMap(): Map<string, GuardianService> {
	const store = globalThis as Record<symbol, unknown>;
	let map = store[GUARDIAN_SERVICES_KEY] as Map<string, GuardianService> | undefined;
	if (!map) {
		map = new Map<string, GuardianService>();
		store[GUARDIAN_SERVICES_KEY] = map;
	}
	return map;
}

export function publishGuardianService(
	sessionId: string | undefined,
	service: GuardianService,
): void {
	if (sessionId) {
		getGuardianMap().set(sessionId, service);
	}
}

export function unpublishGuardianService(
	sessionId: string | undefined,
	service: GuardianService,
): void {
	if (sessionId) {
		const map = getGuardianMap();
		if (map.get(sessionId) === service) {
			map.delete(sessionId);
		}
	}
}

export function getGuardianService(sessionId?: string): GuardianService | undefined {
	if (!sessionId) return undefined;
	return getGuardianMap().get(sessionId);
}

export function getPermissionsServiceFromGlobal(
	sessionId: string,
): PermissionSystemServiceLike | undefined {
	const store = globalThis as Record<symbol, unknown>;
	const map = store[PERMISSION_SYSTEM_SERVICES_KEY] as
		| Map<string, PermissionSystemServiceLike>
		| undefined;
	return map?.get(sessionId);
}

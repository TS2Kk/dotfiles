import { evaluateExecPolicy } from "../codex-guardian/execpolicy.ts";
import type { GuardianConfig } from "../codex-guardian/types.ts";

/**
 * Kernel/network failure patterns used as a fallback when a sandboxed command
 * did not match a static execpolicy rule upfront. Keep this list conservative:
 * the primary path is `shouldPreflightAllowNet` (deterministic policy lookup).
 */
export const NETWORK_DENIAL_RE =
	/(?:Network is unreachable|Temporary failure in name resolution|Could not resolve host|Name or service not known|No route to host|getaddrinfo EAI_AGAIN|ENOTFOUND|ENETUNREACH|EAI_NONAME|dial tcp: lookup|Could not resolve proxy|Failed to connect to [^\n]* over proxy|over proxy [^\n]*: Could not connect to server|Failed to connect to [^\n]* after \d+ ms: Could not connect to server|Proxy CONNECT aborted|CONNECT tunnel failed)/i;

export const FS_OR_PRIV_DENIAL_RE =
	/(?:Read-only file system|EROFS|Operation not permitted|newuidmap|firejail.*(?:setuid|SUID|capabilities)|effective uid is not 0|sudo:.*(?:no new privileges|effective uid))/i;

export function classifySandboxFailure(text: string): "network" | "fs" | null {
	if (NETWORK_DENIAL_RE.test(text)) return "network";
	if (FS_OR_PRIV_DENIAL_RE.test(text)) return "fs";
	return null;
}

/**
 * Deterministic preflight: a command that matches a sandbox-scope static
 * `allow-net` rule should start directly in the network-enabled bwrap sandbox
 * (filesystem isolation and secret masking stay active), instead of running
 * offline first and relying on error-string classification to retry.
 */
export function shouldPreflightAllowNet(
	command: string,
	config: Pick<GuardianConfig, "rules"> | undefined,
): boolean {
	if (!config || !command.trim()) return false;
	const hit = evaluateExecPolicy(command, config.rules, "sandbox");
	return hit?.decision === "allow-net";
}

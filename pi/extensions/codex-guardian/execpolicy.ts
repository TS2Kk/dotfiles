import type { ExecPolicyDecision, ExecPolicyRule, ExecPolicyScope } from "./types.ts";

export interface ParsedCommandUnit {
	raw: string;
	tokens: string[];
	envAssignments: string[];
}

export interface ParsedShellCommand {
	units: ParsedCommandUnit[];
	hasOpaqueConstruct: boolean;
	opaqueReasons: string[];
	hasRedirection: boolean;
	hasUnsafeEnv: boolean;
}

export interface ExecPolicyEvaluation {
	decision: ExecPolicyDecision;
	rule: ExecPolicyRule;
	matchedUnit: string;
	reason: string;
}

const DECISION_SEVERITY: Record<ExecPolicyDecision, number> = {
	allow: 0,
	"allow-net": 1,
	prompt: 2,
	deny: 3,
};

const OPAQUE_EXECUTORS = new Set([
	"eval",
	"exec",
	"xargs",
	"source",
	".",
]);

const SHELL_BINARIES = new Set(["sh", "bash", "zsh", "dash", "ksh", "fish"]);

const UNSAFE_ENV_RE =
	/^(?:LD_PRELOAD|LD_LIBRARY_PATH|LD_AUDIT|PATH|PYTHONPATH|PYTHONSTARTUP|NODE_OPTIONS|RUBYOPT|PERL5OPT|GIT_SSH_COMMAND|GIT_EXEC_PATH|GIT_EXTERNAL_DIFF|BASH_ENV|ENV|IFS|SHELLOPTS|BASHOPTS|http_proxy|https_proxy|all_proxy|HTTP_PROXY|HTTPS_PROXY|ALL_PROXY)=/;

const ENV_ASSIGNMENT_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;

/**
 * Convert a simple glob pattern (`*` and `?`) into an anchored RegExp.
 */
function globToRegExp(pattern: string): RegExp {
	let out = "^";
	for (let i = 0; i < pattern.length; i += 1) {
		const ch = pattern[i];
		if (ch === "*") out += ".*";
		else if (ch === "?") out += ".";
		else out += ch.replace(/[\\^$.|+()[\]{}]/g, "\\$&");
	}
	out += "$";
	return new RegExp(out);
}

export function matchToken(token: string, matcher: string | ReadonlyArray<string>): boolean {
	if (Array.isArray(matcher)) {
		return matcher.some((alt) => matchToken(token, alt));
	}
	if (matcher === "*") return true;
	if (!matcher.includes("*") && !matcher.includes("?")) {
		return token === matcher;
	}
	return globToRegExp(matcher).test(token);
}

/**
 * Normalize a command binary name (e.g. `/usr/bin/git` -> `git`) for rule matching.
 */
function normalizeBinary(token: string): string {
	if (!token.includes("/")) return token;
	const idx = token.lastIndexOf("/");
	return idx >= 0 ? token.slice(idx + 1) : token;
}

/**
 * Conservative shell splitter and tokenizer for static execpolicy evaluation.
 * Detects dynamic/opaque constructs (`$(...)`, backticks, `<(...)`, unclosed quotes,
 * redirections, `eval`, `sh -c`, unsafe env overrides) so static allow rules NEVER
 * blindly bypass them, while deny rules still inspect visible command units.
 */
export function parseShellCommand(command: string): ParsedShellCommand {
	const units: ParsedCommandUnit[] = [];
	const opaqueReasons: string[] = [];
	let hasOpaqueConstruct = false;
	let hasRedirection = false;
	let hasUnsafeEnv = false;

	let curTokens: string[] = [];
	let curToken = "";
	let tokenStarted = false;
	let unitRawStart = 0;
	let quote: "'" | '"' | null = null;

	const pushToken = () => {
		if (tokenStarted) {
			curTokens.push(curToken);
			curToken = "";
			tokenStarted = false;
		}
	};

	const finishUnit = (endIdx: number) => {
		pushToken();
		if (curTokens.length === 0) {
			unitRawStart = endIdx;
			return;
		}
		const envAssignments: string[] = [];
		let idx = 0;
		while (idx < curTokens.length && ENV_ASSIGNMENT_RE.test(curTokens[idx])) {
			const assign = curTokens[idx];
			envAssignments.push(assign);
			if (UNSAFE_ENV_RE.test(assign)) {
				hasUnsafeEnv = true;
			}
			idx += 1;
		}
		const tokens = curTokens.slice(idx);
		const raw = command.slice(unitRawStart, endIdx).trim();
		if (tokens.length > 0) {
			const bin = normalizeBinary(tokens[0]);
			if (OPAQUE_EXECUTORS.has(bin)) {
				hasOpaqueConstruct = true;
				opaqueReasons.push(`opaque executor: ${bin}`);
			}
			if (SHELL_BINARIES.has(bin) && tokens.some((t) => t === "-c" || t === "-lc" || t === "-ic")) {
				hasOpaqueConstruct = true;
				opaqueReasons.push(`nested shell command: ${bin} -c`);
			}
			if (bin === "env" && tokens.length > 1) {
				hasOpaqueConstruct = true;
				opaqueReasons.push("indirection via env");
			}
			units.push({ raw, tokens, envAssignments });
		}
		curTokens = [];
		unitRawStart = endIdx;
	};

	for (let i = 0; i < command.length; i += 1) {
		const ch = command[i];
		const next = command[i + 1] ?? "";

		if (quote === "'") {
			if (ch === "'") {
				quote = null;
			} else {
				curToken += ch;
			}
			tokenStarted = true;
			continue;
		}

		if (quote === '"') {
			if (ch === "\\" && (next === '"' || next === "\\" || next === "$" || next === "`")) {
				curToken += next;
				i += 1;
				tokenStarted = true;
				continue;
			}
			if (ch === "$" && next === "(") {
				hasOpaqueConstruct = true;
				opaqueReasons.push("command substitution $(...)");
			} else if (ch === "`") {
				hasOpaqueConstruct = true;
				opaqueReasons.push("backtick command substitution");
			}
			if (ch === '"') {
				quote = null;
			} else {
				curToken += ch;
			}
			tokenStarted = true;
			continue;
		}

		// Unquoted state
		if (ch === "\\") {
			if (i + 1 < command.length) {
				curToken += next;
				i += 1;
				tokenStarted = true;
			}
			continue;
		}
		if (ch === "'" || ch === '"') {
			quote = ch;
			tokenStarted = true;
			continue;
		}
		if (ch === "#" && !tokenStarted) {
			// Comment until end of line
			while (i < command.length && command[i] !== "\n") i += 1;
			finishUnit(i);
			continue;
		}
		if (ch === "$" && next === "(") {
			hasOpaqueConstruct = true;
			opaqueReasons.push("command substitution $(...)");
			curToken += ch;
			tokenStarted = true;
			continue;
		}
		if (ch === "`") {
			hasOpaqueConstruct = true;
			opaqueReasons.push("backtick command substitution");
			curToken += ch;
			tokenStarted = true;
			continue;
		}
		if ((ch === "<" || ch === ">") && next === "(") {
			hasOpaqueConstruct = true;
			opaqueReasons.push("process substitution");
			curToken += ch;
			tokenStarted = true;
			continue;
		}
		if (ch === ">" || (ch === "&" && next === ">")) {
			hasRedirection = true;
			pushToken();
			if (next === ">" || ch === "&") i += 1;
			continue;
		}
		if (ch === "<") {
			pushToken();
			if (next === "<") i += 1;
			continue;
		}
		if (ch === ";" || ch === "\n") {
			finishUnit(i);
			unitRawStart = i + 1;
			continue;
		}
		if ((ch === "&" && next === "&") || (ch === "|" && next === "|")) {
			finishUnit(i);
			i += 1;
			unitRawStart = i + 1;
			continue;
		}
		if (ch === "|") {
			finishUnit(i);
			unitRawStart = i + 1;
			continue;
		}
		if (ch === "&") {
			// Background operator
			hasOpaqueConstruct = true;
			opaqueReasons.push("background execution (&)");
			finishUnit(i);
			unitRawStart = i + 1;
			continue;
		}
		if (ch === "(" || ch === ")") {
			hasOpaqueConstruct = true;
			opaqueReasons.push("subshell grouping");
			pushToken();
			continue;
		}
		if (/\s/.test(ch)) {
			pushToken();
			continue;
		}
		curToken += ch;
		tokenStarted = true;
	}

	if (quote !== null) {
		hasOpaqueConstruct = true;
		opaqueReasons.push("unclosed quote");
	}
	finishUnit(command.length);

	return {
		units,
		hasOpaqueConstruct,
		opaqueReasons,
		hasRedirection,
		hasUnsafeEnv,
	};
}

/**
 * Expand combined short flags on `rm` (e.g., `-fr`, `-rfv`) so deny rules for `-rf`
 * catch equivalent permutations such as `rm -fr /` or `rm -r -f /`.
 */
function matchesRmRecursiveForce(tokens: readonly string[], pattern: ReadonlyArray<string | ReadonlyArray<string>>): boolean {
	if (pattern.length < 3) return false;
	if (pattern[0] !== "rm" || pattern[1] !== "-rf") return false;
	if (normalizeBinary(tokens[0] ?? "") !== "rm") return false;
	let hasR = false;
	let hasF = false;
	const operands: string[] = [];
	let endOfFlags = false;
	for (let i = 1; i < tokens.length; i += 1) {
		const t = tokens[i];
		if (!endOfFlags && t === "--") {
			endOfFlags = true;
			continue;
		}
		if (!endOfFlags && t.startsWith("--")) {
			if (t === "--recursive") hasR = true;
			if (t === "--force") hasF = true;
			continue;
		}
		if (!endOfFlags && t.startsWith("-") && t.length > 1) {
			if (t.includes("r") || t.includes("R")) hasR = true;
			if (t.includes("f")) hasF = true;
			continue;
		}
		operands.push(t);
	}
	if (!hasR || !hasF) return false;
	const targetMatcher = pattern[2];
	return operands.some((op) => matchToken(op, targetMatcher));
}

export function ruleMatchesUnit(unit: ParsedCommandUnit, rule: ExecPolicyRule): boolean {
	if (rule.pattern.length === 0 || unit.tokens.length === 0) return false;

	if (matchesRmRecursiveForce(unit.tokens, rule.pattern)) {
		return true;
	}

	if (unit.tokens.length < rule.pattern.length) return false;

	for (let i = 0; i < rule.pattern.length; i += 1) {
		const token = i === 0 ? normalizeBinary(unit.tokens[0]) : unit.tokens[i];
		if (!matchToken(token, rule.pattern[i])) {
			return false;
		}
	}

	if (rule.matchAnyArg && rule.matchAnyArg.length > 0) {
		const rest = unit.tokens.slice(rule.pattern.length);
		const hit = rest.some((arg) => rule.matchAnyArg!.some((m) => matchToken(arg, m)));
		if (!hit) return false;
	}

	return true;
}

function ruleAppliesToScope(rule: ExecPolicyRule, scope: ExecPolicyScope): boolean {
	const ruleScope = rule.scope ?? "all";
	if (ruleScope === "all" || scope === "all") return true;
	return ruleScope === scope;
}

/**
 * Evaluate a command string against Codex-style `execpolicy` prefix rules.
 *
 * Semantics (most restrictive wins):
 * 1. If ANY unit matches a `deny` rule -> immediate `deny`.
 * 2. If ANY unit matches a `prompt` rule -> `prompt` (blocks static allow; requires Guardian LLM or user).
 * 3. If the command contains opaque constructs, redirections, or unsafe env vars -> `null` (defer to Guardian LLM).
 * 4. If EVERY unit matches an `allow` or `allow-net` rule -> returns the most restrictive of those (`allow-net` over `allow`).
 * 5. Otherwise -> `null` (no static decision; proceed to Guardian LLM review).
 */
export function evaluateExecPolicy(
	command: string,
	rules: ReadonlyArray<ExecPolicyRule>,
	scope: ExecPolicyScope = "all",
): ExecPolicyEvaluation | null {
	const trimmed = command.trim();
	if (!trimmed || rules.length === 0) return null;

	const parsed = parseShellCommand(trimmed);
	if (parsed.units.length === 0) return null;

	const scopedRules = rules.filter((r) => ruleAppliesToScope(r, scope));
	if (scopedRules.length === 0) return null;

	let mostRestrictiveAllow: ExecPolicyEvaluation | null = null;
	let promptMatch: ExecPolicyEvaluation | null = null;
	let allUnitsCoveredByAllow = true;

	for (const unit of parsed.units) {
		let unitBest: { rule: ExecPolicyRule; severity: number } | null = null;

		for (const rule of scopedRules) {
			if (!ruleMatchesUnit(unit, rule)) continue;
			const severity = DECISION_SEVERITY[rule.decision];
			if (!unitBest || severity > unitBest.severity) {
				unitBest = { rule, severity };
			}
		}

		if (!unitBest) {
			allUnitsCoveredByAllow = false;
			continue;
		}

		const { rule } = unitBest;
		const evaluation: ExecPolicyEvaluation = {
			decision: rule.decision,
			rule,
			matchedUnit: unit.raw,
			reason:
				rule.justification?.trim() ||
				`Matched execpolicy ${rule.decision} rule: ${formatPattern(rule.pattern)}`,
		};

		if (rule.decision === "deny") {
			return evaluation;
		}
		if (rule.decision === "prompt") {
			promptMatch ??= evaluation;
			allUnitsCoveredByAllow = false;
			continue;
		}

		// allow or allow-net
		if (
			!mostRestrictiveAllow ||
			DECISION_SEVERITY[rule.decision] > DECISION_SEVERITY[mostRestrictiveAllow.decision]
		) {
			mostRestrictiveAllow = evaluation;
		}
	}

	if (promptMatch) {
		return promptMatch;
	}

	if (parsed.hasOpaqueConstruct || parsed.hasRedirection || parsed.hasUnsafeEnv) {
		return null;
	}

	if (allUnitsCoveredByAllow && mostRestrictiveAllow) {
		return mostRestrictiveAllow;
	}

	return null;
}

export function formatPattern(pattern: ReadonlyArray<string | ReadonlyArray<string>>): string {
	return pattern.map((slot) => (Array.isArray(slot) ? `(${slot.join("|")})` : slot)).join(" ");
}

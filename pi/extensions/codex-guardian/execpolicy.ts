import { posix as posixPath } from "node:path";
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
		if (ch === "*") out += "[\\s\\S]*";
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
			if (ch === "\\" && next === "\n") {
				i += 1;
				continue;
			}
			if (ch === "\\" && next === "\r" && command[i + 2] === "\n") {
				i += 2;
				continue;
			}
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
			if (next === "\n") {
				// POSIX shell line continuation: remove backslash + newline.
				i += 1;
				continue;
			}
			if (next === "\r" && command[i + 2] === "\n") {
				i += 2;
				continue;
			}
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

const CRITICAL_SYSTEM_ROOTS = new Set([
	"/",
	"/etc",
	"/usr",
	"/bin",
	"/sbin",
	"/lib",
	"/lib64",
	"/boot",
	"/var",
	"/opt",
	"/root",
	"/home",
	"/dev",
	"/proc",
	"/sys",
]);

const SUDO_ARG_FLAGS = new Set([
	"-u",
	"-g",
	"-C",
	"-h",
	"-p",
	"-r",
	"-t",
	"-U",
	"-T",
	"-R",
	"--user",
	"--group",
	"--close-from",
	"--host",
	"--prompt",
	"--role",
	"--type",
	"--other-user",
	"--command-timeout",
	"--chroot",
]);
const GIT_SAFE_VALUE_FLAGS = new Set(["-C"]);
const GIT_UNSAFE_VALUE_FLAGS = new Set(["-c", "--git-dir", "--work-tree", "--namespace", "--exec-path", "--config-env"]);
const GIT_SAFE_BOOL_FLAGS = new Set(["-P", "--no-pager", "--paginate", "--bare", "--no-replace-objects", "--literal-pathspecs"]);

function isDangerousRootTarget(operand: string): boolean {
	const trimmed = operand.trim();
	if (!trimmed) return false;
	if (trimmed === "/" || trimmed === "/*" || /^\/+$/.test(trimmed)) return true;
	const withoutWildcard = trimmed.endsWith("/*") ? trimmed.slice(0, -2) || "/" : trimmed;
	if (!withoutWildcard.startsWith("/")) return false;
	const normalized = posixPath.normalize(withoutWildcard).replace(/\/+$/, "") || "/";
	return CRITICAL_SYSTEM_ROOTS.has(normalized);
}

function isDangerousHomeTarget(operand: string): boolean {
	const trimmed = operand.trim();
	if (!trimmed) return false;
	if (/^(?:~|\$HOME|\$\{HOME\})(?:\/\*|\/+|\/\.|\/\.\.)?$/.test(trimmed)) {
		return true;
	}
	const homeMatch = /^(~|\$HOME|\$\{HOME\})(\/.*)$/.exec(trimmed);
	if (homeMatch) {
		const rest = homeMatch[2].endsWith("/*") ? homeMatch[2].slice(0, -2) || "/" : homeMatch[2];
		const norm = posixPath.normalize(rest);
		if (norm === "/" || norm === "." || norm === ".." || norm.startsWith("../")) {
			return true;
		}
	}
	return false;
}

function matchesRmTarget(operand: string, targetMatcher: string | ReadonlyArray<string>): boolean {
	if (Array.isArray(targetMatcher)) {
		return targetMatcher.some((alt) => matchesRmTarget(operand, alt));
	}
	if (targetMatcher === "*") return true;
	if (targetMatcher === "/" || targetMatcher === "/*" || targetMatcher === "@root") {
		return isDangerousRootTarget(operand);
	}
	if (
		targetMatcher === "~" ||
		targetMatcher === "~*" ||
		targetMatcher === "~/*" ||
		targetMatcher === "$HOME" ||
		targetMatcher === "$HOME*" ||
		targetMatcher === "$HOME/*" ||
		targetMatcher === "@home"
	) {
		return isDangerousHomeTarget(operand);
	}
	return matchToken(operand, targetMatcher);
}

/**
 * Expand combined short flags on `rm` (e.g., `-fr`, `-rfv`) so deny rules for `-rf`
 * catch equivalent permutations such as `rm -fr /`, `rm -r -f /tmp/..`, or `rm -rf ~/*`,
 * without false-positiving on safe paths like `rm -rf /tmp/foo` or `rm -rf ~/proj/dist`.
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
	return operands.some((op) => matchesRmTarget(op, targetMatcher));
}

interface NormalizedUnitVariants {
	/** Token variants checked against ALL rules (including allow/allow-net). */
	primary: string[][];
	/** Unwrapped inner commands checked against deny/prompt rules only. */
	restrictiveOnly: string[][];
	/** True when wrapper/global options (e.g., `git -c`, `timeout`, `nohup`) should block static allow. */
	blockStaticAllow: boolean;
}

function stripTransparentWrappers(tokens: string[]): { inner: string[]; unwrapped: boolean } {
	let cur = tokens;
	let unwrapped = false;
	for (let depth = 0; depth < 4 && cur.length > 0; depth += 1) {
		const bin = normalizeBinary(cur[0]);
		if (bin === "command" || bin === "builtin") {
			let i = 1;
			while (i < cur.length && cur[i].startsWith("-")) {
				const flag = cur[i];
				i += 1;
				if (flag === "--") break;
			}
			if (i < cur.length) {
				cur = cur.slice(i);
				unwrapped = true;
				continue;
			}
		} else if (bin === "nohup") {
			if (cur.length > 1) {
				cur = cur.slice(1);
				unwrapped = true;
				continue;
			}
		} else if (bin === "nice") {
			let i = 1;
			while (i < cur.length && cur[i].startsWith("-")) {
				const flag = cur[i];
				i += 1;
				if (flag === "--") break;
				if (flag === "-n" && i < cur.length) i += 1;
			}
			if (i < cur.length) {
				cur = cur.slice(i);
				unwrapped = true;
				continue;
			}
		} else if (bin === "timeout") {
			let i = 1;
			while (i < cur.length && cur[i].startsWith("-")) {
				const flag = cur[i];
				i += 1;
				if (flag === "--") break;
				if ((flag === "-k" || flag === "-s" || flag === "--kill-after" || flag === "--signal") && i < cur.length) {
					i += 1;
				}
			}
			// Skip duration argument
			if (i < cur.length) i += 1;
			if (i < cur.length) {
				cur = cur.slice(i);
				unwrapped = true;
				continue;
			}
		} else if (bin === "stdbuf" || bin === "ionice") {
			let i = 1;
			while (i < cur.length && cur[i].startsWith("-")) {
				const flag = cur[i];
				i += 1;
				if (flag === "--") break;
				if (
					(flag === "-i" || flag === "-o" || flag === "-e" || flag === "-c" || flag === "-n") &&
					i < cur.length
				) {
					i += 1;
				}
			}
			if (i < cur.length) {
				cur = cur.slice(i);
				unwrapped = true;
				continue;
			}
		}
		break;
	}
	return { inner: cur, unwrapped };
}

function normalizeSudoTokens(tokens: string[]): { normalizedSudo?: string[]; inner?: string[] } {
	if (normalizeBinary(tokens[0] ?? "") !== "sudo") return {};
	let i = 1;
	while (i < tokens.length) {
		const t = tokens[i];
		if (t === "--") {
			i += 1;
			break;
		}
		if (!t.startsWith("-") || t === "-") break;
		if (
			SUDO_ARG_FLAGS.has(t) ||
			(!t.startsWith("--") && t.length > 2 && SUDO_ARG_FLAGS.has(`-${t[t.length - 1]}`))
		) {
			i += 2;
			continue;
		}
		i += 1;
	}
	const inner = tokens.slice(i);
	if (inner.length === 0) return {};
	return {
		normalizedSudo: ["sudo", ...inner],
		inner,
	};
}

function normalizeGitTokens(tokens: string[]): { normalized?: string[]; unsafeOption: boolean } {
	if (normalizeBinary(tokens[0] ?? "") !== "git") return { unsafeOption: false };
	let i = 1;
	let unsafeOption = false;
	while (i < tokens.length) {
		const t = tokens[i];
		if (!t.startsWith("-")) break;
		if (GIT_SAFE_VALUE_FLAGS.has(t)) {
			i += 2;
			continue;
		}
		if (GIT_UNSAFE_VALUE_FLAGS.has(t)) {
			unsafeOption = true;
			i += 2;
			continue;
		}
		if (
			t.startsWith("--git-dir=") ||
			t.startsWith("--work-tree=") ||
			t.startsWith("--namespace=") ||
			t.startsWith("--exec-path=") ||
			t.startsWith("--config-env=")
		) {
			unsafeOption = true;
			i += 1;
			continue;
		}
		if (GIT_SAFE_BOOL_FLAGS.has(t)) {
			i += 1;
			continue;
		}
		// Unknown global git flag before subcommand
		unsafeOption = true;
		i += 1;
	}
	if (i === 1 || i >= tokens.length) return { unsafeOption };
	return {
		normalized: ["git", ...tokens.slice(i)],
		unsafeOption,
	};
}

function expandUnitVariants(unit: ParsedCommandUnit): NormalizedUnitVariants {
	const primary: string[][] = [unit.tokens];
	const restrictiveOnly: string[][] = [];
	let blockStaticAllow = false;

	const wrapped = stripTransparentWrappers(unit.tokens);
	const effective = wrapped.inner;
	if (wrapped.unwrapped) {
		blockStaticAllow = true;
		restrictiveOnly.push(effective);
	}

	const sudoInfo = normalizeSudoTokens(effective);
	if (sudoInfo.normalizedSudo) {
		restrictiveOnly.push(sudoInfo.normalizedSudo);
	}
	if (sudoInfo.inner) {
		restrictiveOnly.push(sudoInfo.inner);
		const innerGit = normalizeGitTokens(sudoInfo.inner);
		if (innerGit.normalized) {
			restrictiveOnly.push(innerGit.normalized);
		}
	}

	const gitInfo = normalizeGitTokens(effective);
	if (gitInfo.unsafeOption) {
		blockStaticAllow = true;
	}
	if (gitInfo.normalized) {
		if (gitInfo.unsafeOption || wrapped.unwrapped) {
			restrictiveOnly.push(gitInfo.normalized);
		} else {
			primary.push(gitInfo.normalized);
		}
	}

	return { primary, restrictiveOnly, blockStaticAllow };
}

function tokensMatchRule(tokens: readonly string[], rule: ExecPolicyRule): boolean {
	if (rule.pattern.length === 0 || tokens.length === 0) return false;

	if (matchesRmRecursiveForce(tokens, rule.pattern)) {
		return true;
	}

	if (tokens.length < rule.pattern.length) return false;

	for (let i = 0; i < rule.pattern.length; i += 1) {
		const token = i === 0 ? normalizeBinary(tokens[0]) : tokens[i];
		if (!matchToken(token, rule.pattern[i])) {
			return false;
		}
	}

	if (rule.matchAnyArg && rule.matchAnyArg.length > 0) {
		const rest = tokens.slice(rule.pattern.length);
		const hit = rest.some((arg) => rule.matchAnyArg!.some((m) => matchToken(arg, m)));
		if (!hit) return false;
	}

	return true;
}

export function ruleMatchesUnit(unit: ParsedCommandUnit, rule: ExecPolicyRule): boolean {
	const variants = expandUnitVariants(unit);
	if (variants.primary.some((t) => tokensMatchRule(t, rule))) {
		return true;
	}
	if (rule.decision === "deny" || rule.decision === "prompt") {
		if (variants.restrictiveOnly.some((t) => tokensMatchRule(t, rule))) {
			return true;
		}
	}
	return false;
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
	let anyUnitBlocksStaticAllow = false;

	for (const unit of parsed.units) {
		const variants = expandUnitVariants(unit);
		if (variants.blockStaticAllow) {
			anyUnitBlocksStaticAllow = true;
		}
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

	if (parsed.hasOpaqueConstruct || parsed.hasRedirection || parsed.hasUnsafeEnv || anyUnitBlocksStaticAllow) {
		return null;
	}

	if (allUnitsCoveredByAllow && mostRestrictiveAllow) {
		return mostRestrictiveAllow;
	}

	return null;
}

export function isSingleSimpleCommand(command: string): boolean {
	const parsed = parseShellCommand(command.trim());
	return (
		parsed.units.length === 1 &&
		!parsed.hasOpaqueConstruct &&
		!parsed.hasRedirection &&
		!parsed.hasUnsafeEnv
	);
}

export function formatPattern(pattern: ReadonlyArray<string | ReadonlyArray<string>>): string {
	return pattern.map((slot) => (Array.isArray(slot) ? `(${slot.join("|")})` : slot)).join(" ");
}

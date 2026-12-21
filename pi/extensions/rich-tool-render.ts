import type {
	ExtensionAPI,
	Theme,
	ThemeBg,
	ThemeColor,
	ToolRenderContext,
	ToolRenderers,
} from "@earendil-works/pi-coding-agent";
import { type Component, Container, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";

const BASH_PREVIEW_LINES = 10;
const TICK_MS = 100;
const STALE_MS = 5_000;
const SPINNER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"] as const;
const ANSI_ESCAPE_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]/;
const HEX_ADDR_RE = /\b0x[0-9a-fA-F]{4,}\b/g;

const SHELL_KEYWORDS = new Set([
	"if",
	"then",
	"else",
	"elif",
	"fi",
	"for",
	"in",
	"do",
	"done",
	"while",
	"until",
	"case",
	"esac",
	"function",
	"select",
	"time",
	"local",
	"export",
	"unset",
	"readonly",
	"return",
	"break",
	"continue",
]);

const EXIT_RE = /(?:^|\n\n)Command exited with code (\d+)\s*$/;
const STATUS_RE =
	/(?:^|\n\n)(Command (?:timed out after \d+ seconds[^\n]*|aborted|terminated without an exit code))\s*$/;
const TRUNCATION_RE = /(?:^|\n\n)\[(Showing [^\n]*?)\. Full output: ([^\n\]]+)\]\s*$/;

type CardState = "pending" | "running" | "success" | "warning" | "error";

interface BashResultLike {
	content: ReadonlyArray<{ type: string; text?: string }>;
	details: unknown;
}

interface RowView {
	args: Record<string, unknown>;
	isPartial: boolean;
	isError: boolean;
	expanded: boolean;
	executionStarted: boolean;
	durationMs: number | undefined;
	outputPad: number;
	expandHint: string;
}

interface RowState {
	view?: RowView;
	result?: BashResultLike;
	startedAt?: number;
	endedAt?: number;
	interval?: ReturnType<typeof setInterval>;
	lastRenderAt?: number;
	invalidate?: () => void;
	version?: number;
}

function formatDuration(ms: number): string {
	const safe = Math.max(0, Math.round(ms));
	if (safe < 1000) return `${safe}ms`;
	if (safe < 60_000) return `${(safe / 1000).toFixed(1)}s`;
	const sec = Math.floor(safe / 1000);
	const min = Math.floor(sec / 60);
	const rem = sec % 60;
	return `${min}m${String(rem).padStart(2, "0")}s`;
}

function parseBashOutput(text: string): {
	output: string;
	exitCode?: number;
	note?: string;
	fullOutputPath?: string;
	truncated?: string;
} {
	let output = text;
	let exitCode: number | undefined;
	let note: string | undefined;

	const exit = EXIT_RE.exec(output);
	if (exit) {
		exitCode = Number(exit[1]);
		output = output.slice(0, exit.index);
	} else {
		const status = STATUS_RE.exec(output);
		if (status) {
			note = status[1].startsWith("Command timed out") ? "timed out" : status[1].replace(/^Command /, "");
			output = output.slice(0, status.index);
		}
	}

	let fullOutputPath: string | undefined;
	let truncated: string | undefined;
	const cut = TRUNCATION_RE.exec(output);
	if (cut) {
		truncated = cut[1];
		fullOutputPath = cut[2];
		output = output.slice(0, cut.index);
	}

	return { output, exitCode, note, fullOutputPath, truncated };
}

function summarizeCommand(command: string): string | undefined {
	const firstNonEmpty = command
		.split("\n")
		.map((line) => line.trim())
		.find((line) => line.length > 0 && !line.startsWith("#"));
	if (!firstNonEmpty) return undefined;
	// Drop a leading `cd ... && ` prefix so the header shows the actual action.
	const stripped = firstNonEmpty.replace(/^cd\s+(?:"[^"]*"|'[^']*'|[^\s;&|]+)\s*(?:&&|;)\s*/, "").trim();
	const target = stripped || firstNonEmpty;
	return target.length > 52 ? `${target.slice(0, 51)}…` : target;
}

/**
 * Lightweight shell syntax highlighter producing crisp per-token colors
 * (commands in green, keywords in coral, flags in ice blue, strings in mint,
 * operators/pipes in blue, variables in orange, comments in muted).
 */
function highlightShellLine(line: string, theme: Theme): string {
	let out = "";
	let i = 0;
	let expectCommand = true;
	const n = line.length;

	while (i < n) {
		const ch = line[i];

		// Whitespace
		if (ch === " " || ch === "\t") {
			let j = i + 1;
			while (j < n && (line[j] === " " || line[j] === "\t")) j++;
			out += line.slice(i, j);
			i = j;
			continue;
		}

		// Comment
		if (ch === "#" && (i === 0 || /\s/.test(line[i - 1] ?? ""))) {
			out += theme.fg("syntaxComment", line.slice(i));
			break;
		}

		// Single-quoted string
		if (ch === "'") {
			let j = i + 1;
			while (j < n && line[j] !== "'") j++;
			if (j < n) j++;
			out += theme.fg("syntaxString", line.slice(i, j));
			expectCommand = false;
			i = j;
			continue;
		}

		// Double-quoted string
		if (ch === '"') {
			let j = i + 1;
			while (j < n) {
				if (line[j] === "\\" && j + 1 < n) {
					j += 2;
					continue;
				}
				if (line[j] === '"') {
					j++;
					break;
				}
				j++;
			}
			out += theme.fg("syntaxString", line.slice(i, j));
			expectCommand = false;
			i = j;
			continue;
		}

		// Multi-char operators & redirects
		const two = line.slice(i, i + 2);
		if (two === "&&" || two === "||" || two === ">>" || two === "<<" || two === "2>" || two === "&>") {
			let j = i + 2;
			if ((two === "2>" || two === "&>") && line.slice(j, j + 2) === "&1") j += 2;
			if (two === "<<" && line[j] === "-") j++;
			out += theme.fg("syntaxOperator", line.slice(i, j));
			if (two === "&&" || two === "||") expectCommand = true;
			i = j;
			continue;
		}

		if (ch === "|" || ch === ";" || ch === "&" || ch === ">" || ch === "<" || ch === "(" || ch === ")") {
			out += theme.fg("syntaxOperator", ch);
			if (ch === "|" || ch === ";" || ch === "(") expectCommand = true;
			i++;
			continue;
		}

		// Variable expansion ($VAR, ${VAR}, $(...))
		if (ch === "$") {
			if (line[i + 1] === "{") {
				let j = i + 2;
				while (j < n && line[j] !== "}") j++;
				if (j < n) j++;
				out += theme.fg("syntaxType", line.slice(i, j));
				expectCommand = false;
				i = j;
				continue;
			}
			let j = i + 1;
			while (j < n && /[A-Za-z0-9_?@*#$-]/.test(line[j] ?? "")) j++;
			out += theme.fg("syntaxType", line.slice(i, j));
			expectCommand = false;
			i = j;
			continue;
		}

		// Regular token
		let j = i;
		while (j < n && !/[\s|;&><()"'#]/.test(line[j] ?? "")) {
			if (line[j] === "\\" && j + 1 < n) {
				j += 2;
				continue;
			}
			j++;
		}
		const token = line.slice(i, j);
		if (!token) {
			out += ch;
			i++;
			continue;
		}

		if (expectCommand) {
			// Env assignment prefix like `FOO=bar cmd`
			const eqIdx = token.indexOf("=");
			if (eqIdx > 0 && /^[A-Za-z_][A-Za-z0-9_]*$/.test(token.slice(0, eqIdx))) {
				out +=
					theme.fg("syntaxType", token.slice(0, eqIdx)) +
					theme.fg("syntaxOperator", "=") +
					theme.fg("syntaxString", token.slice(eqIdx + 1));
				// Still expecting the actual command after env assignment
			} else if (SHELL_KEYWORDS.has(token)) {
				out += theme.fg("syntaxKeyword", token);
				// `do`, `then`, `else`, `time` are followed by another command
				expectCommand = token === "do" || token === "then" || token === "else" || token === "time";
			} else {
				out += theme.fg("success", token);
				expectCommand = false;
			}
		} else if (SHELL_KEYWORDS.has(token)) {
			out += theme.fg("syntaxKeyword", token);
			if (token === "do" || token === "then" || token === "else") expectCommand = true;
		} else if (token.startsWith("-") && token.length > 1) {
			const eqIdx = token.indexOf("=");
			if (eqIdx > 0) {
				out +=
					theme.fg("syntaxNumber", token.slice(0, eqIdx)) +
					theme.fg("syntaxOperator", "=") +
					theme.fg("syntaxString", token.slice(eqIdx + 1));
			} else {
				out += theme.fg("syntaxNumber", token);
			}
		} else if (/^(?:0x[0-9a-fA-F]+|\d+(?:\.\d+)?)$/.test(token)) {
			out += theme.fg("syntaxNumber", token);
		} else if (token.includes("/") || token.startsWith("./") || token.startsWith("~/")) {
			out += theme.fg("syntaxVariable", token);
		} else {
			out += theme.fg("text", token);
		}

		i = j;
	}

	return out;
}

function styleOutputLine(line: string, isError: boolean, theme: Theme): string {
	// Never clobber tools that already emit ANSI color sequences (e.g. checksec, rg, pytest).
	if (ANSI_ESCAPE_RE.test(line)) return line;
	if (isError) return theme.fg("error", line);

	const trimmed = line.trim();
	if (!trimmed) return "";

	if (/^[-=─━]{3,}$/.test(trimmed)) {
		return theme.fg("dim", line);
	}
	if (/^@@\s.*@@/.test(trimmed)) {
		return theme.fg("accent", line);
	}
	if (line.startsWith("+") && !line.startsWith("+++")) {
		return theme.fg("toolDiffAdded", line);
	}
	if (line.startsWith("-") && !line.startsWith("---")) {
		return theme.fg("toolDiffRemoved", line);
	}
	if (/\b(?:error|fatal|exception|traceback|segmentation fault|failed)\b/i.test(trimmed)) {
		return theme.fg("error", line);
	}
	if (/\b(?:warn(?:ing)?|deprecated)\b/i.test(trimmed)) {
		return theme.fg("warning", line);
	}
	if (HEX_ADDR_RE.test(line)) {
		HEX_ADDR_RE.lastIndex = 0;
		const base = theme.getFgAnsi("toolOutput");
		const highlighted = line.replace(HEX_ADDR_RE, (m) => `${theme.fg("syntaxNumber", m)}${base}`);
		return `${base}${highlighted}\x1b[39m`;
	}
	return theme.fg("toolOutput", line);
}

function stateBorderColor(state: CardState): ThemeColor {
	if (state === "error") return "error";
	if (state === "warning") return "warning";
	if (state === "running" || state === "pending") return "accent";
	return "border";
}

function stateBg(state: CardState): ThemeBg {
	if (state === "error") return "toolErrorBg";
	if (state === "running" || state === "pending") return "toolPendingBg";
	return "toolSuccessBg";
}

function renderBar(
	left: string,
	right: string,
	label: string | undefined,
	width: number,
	border: (s: string) => string,
): string {
	const head = `${left}───`;
	const room = Math.max(0, width - visibleWidth(head) - visibleWidth(right));
	const text = label ? truncateToWidth(` ${label} `, room, "…") : "";
	const fill = "─".repeat(Math.max(0, room - visibleWidth(text)));
	return `${border(head)}${text}${border(fill)}${border(right)}`;
}

function renderContentRow(text: string, contentWidth: number, border: (s: string) => string): string {
	const pad = " ".repeat(Math.max(0, contentWidth - visibleWidth(text)));
	return `${border("│")} ${text}${pad} ${border("│")}`;
}

function stopTimer(state: RowState): void {
	if (!state.interval) return;
	clearInterval(state.interval);
	state.interval = undefined;
}

function tick(state: RowState, context: ToolRenderContext): void {
	const now = Date.now();
	if (context.executionStarted && context.isPartial) state.startedAt ??= now;
	const running = context.executionStarted && context.isPartial && !context.isError;
	if (running) {
		if (!state.interval) {
			state.lastRenderAt = now;
			state.interval = setInterval(() => {
				if (Date.now() - (state.lastRenderAt ?? 0) > STALE_MS) stopTimer(state);
				else state.invalidate?.();
			}, TICK_MS);
			state.interval.unref?.();
		}
		return;
	}
	if (state.startedAt !== undefined && !context.isPartial) state.endedAt ??= now;
	stopTimer(state);
}

class RichBashCard implements Component {
	private readonly state: RowState;
	private readonly theme: Theme;
	private cacheKey = "";
	private cache: string[] = [];

	constructor(state: RowState, theme: Theme) {
		this.state = state;
		this.theme = theme;
	}

	invalidate(): void {
		this.cacheKey = "";
	}

	render(width: number): string[] {
		const view = this.state.view;
		if (!view || width < 10) return [];
		this.state.lastRenderAt = Date.now();

		const result = this.state.result;
		const text = result
			? result.content
					.filter((c) => c.type === "text" && typeof c.text === "string")
					.map((c) => c.text as string)
					.join("\n")
			: undefined;
		const outcome = text === undefined ? undefined : parseBashOutput(text);
		const phase: CardState = view.isError
			? "error"
			: outcome?.note === "aborted"
				? "warning"
				: result && !view.isPartial
					? "success"
					: view.executionStarted || result
						? "running"
						: "pending";
		const running = phase === "running" && this.state.interval !== undefined;
		const frame = running ? Math.floor(Date.now() / TICK_MS) : 0;
		const key = `${width}:${this.state.version}:${frame}`;
		if (key === this.cacheKey) return this.cache;

		const pad = Math.max(0, Math.min(view.outputPad, Math.floor((width - 1) / 2)));
		const innerWidth = Math.max(8, width - pad * 2);
		const contentWidth = Math.max(1, innerWidth - 4);
		const theme = this.theme;
		const border = (s: string) => theme.fg(stateBorderColor(phase), s);

		const command = typeof view.args.command === "string" ? view.args.command : "";
		const timeout = typeof view.args.timeout === "number" ? view.args.timeout : undefined;
		const summary = summarizeCommand(command);

		const icon =
			phase === "running"
				? theme.fg("accent", SPINNER_FRAMES[frame % SPINNER_FRAMES.length])
				: phase === "pending"
					? theme.fg("muted", "◌")
					: phase === "error"
						? theme.fg("error", "✘")
						: phase === "warning"
							? theme.fg("warning", "⚠")
							: theme.fg("success", "✔");
		const unsandboxedBadge =
			view.args.unsandboxed === true ? ` ${theme.fg("warning", "[unsandboxed]")}` : "";
		const header =
			`${icon} ${theme.bold(theme.fg("toolTitle", "Bash"))}${unsandboxedBadge}` +
			(summary ? `${theme.fg("dim", " · ")}${theme.fg("muted", summary)}` : "");

		const outLines: string[] = [renderBar("╭", "╮", header, innerWidth, border)];

		// Highlighted command lines
		const cmdLines = (command || " ").replace(/\r\n?/g, "\n").split("\n");
		const renderedCmdLines = cmdLines.map((line, idx) => {
			const prompt = idx === 0 ? theme.fg("accent", "$") : " ";
			return `${prompt} ${highlightShellLine(line, theme)}`;
		});
		for (const line of renderedCmdLines) {
			for (const wrapped of wrapTextWithAnsi(line.replace(/\t/g, "   ").trimEnd(), contentWidth)) {
				outLines.push(renderContentRow(wrapped, contentWidth, border));
			}
		}

		// Output section
		const rawOutput = outcome?.output.trimEnd() ?? "";
		if (rawOutput) {
			outLines.push(renderBar("├", "┤", theme.fg("dim", "Output"), innerWidth, border));
			const allOutputLines = rawOutput.replace(/\r\n?/g, "\n").split("\n");
			const hidden = !view.expanded && allOutputLines.length > BASH_PREVIEW_LINES
				? allOutputLines.length - BASH_PREVIEW_LINES
				: 0;
			const visibleOutputLines = hidden > 0 ? allOutputLines.slice(-BASH_PREVIEW_LINES) : allOutputLines;
			if (hidden > 0) {
				const hintLine = `${theme.fg("dim", `… (${hidden} earlier lines, showing ${visibleOutputLines.length} of ${allOutputLines.length}) `)}${view.expandHint}`;
				outLines.push(renderContentRow(truncateToWidth(hintLine, contentWidth, "…"), contentWidth, border));
			}
			for (const line of visibleOutputLines) {
				const styled = styleOutputLine(line, view.isError, theme);
				for (const wrapped of wrapTextWithAnsi(styled.replace(/\t/g, "   ").trimEnd(), contentWidth)) {
					outLines.push(renderContentRow(wrapped, contentWidth, border));
				}
			}
		} else if (outcome && !view.isPartial) {
			outLines.push(renderContentRow(theme.fg("dim", "(no output)"), contentWidth, border));
		}

		if (outcome?.truncated) {
			const notice = theme.fg("warning", `${outcome.truncated}. Full output: ${outcome.fullOutputPath}`);
			for (const wrapped of wrapTextWithAnsi(notice, contentWidth)) {
				outLines.push(renderContentRow(wrapped, contentWidth, border));
			}
		}

		// Footer facts
		const elapsedMs =
			!view.isPartial && view.durationMs !== undefined
				? view.durationMs
				: this.state.startedAt !== undefined
					? (this.state.endedAt ?? Date.now()) - this.state.startedAt
					: undefined;
		const facts: string[] = [];
		if (elapsedMs !== undefined) facts.push(theme.fg("dim", `⏱ ${formatDuration(elapsedMs)}`));
		if (timeout !== undefined) facts.push(theme.fg("dim", `timeout ${timeout}s`));
		if (outcome?.exitCode !== undefined && outcome.exitCode !== 0) {
			facts.push(theme.fg("error", `exit ${outcome.exitCode}`));
		}
		if (outcome?.note) {
			facts.push(theme.fg(outcome.note === "aborted" ? "warning" : "error", outcome.note));
		}
		const footer = facts.length > 0 ? facts.join(theme.fg("dim", " · ")) : undefined;
		outLines.push(renderBar("╰", "╯", footer, innerWidth, border));

		const bgAnsi = theme.getBgAnsi(stateBg(phase));
		const margin = " ".repeat(pad);
		this.cache = outLines.map((line) => {
			const withBg = `${bgAnsi}${line.replace(/\x1b\[(?:0|49)?m/g, (reset) => `${reset}${bgAnsi}`)}\x1b[49m`;
			return `${margin}${withBg}${margin}`;
		});
		this.cacheKey = key;
		return this.cache;
	}
}

function createRichBashRenderers(): ToolRenderers {
	return {
		renderShell: "self",
		renderCall(args, theme, context) {
			const state = context.state as RowState;
			state.view = {
				args: args && typeof args === "object" && !Array.isArray(args) ? (args as Record<string, unknown>) : {},
				isPartial: context.isPartial,
				isError: context.isError,
				expanded: context.expanded,
				executionStarted: context.executionStarted,
				durationMs: context.durationMs,
				outputPad: context.outputPad,
				expandHint: context.keyHint("app.tools.expand", "to expand"),
			};
			state.invalidate = context.invalidate;
			state.version = (state.version ?? 0) + 1;
			tick(state, context);
			return context.lastComponent instanceof RichBashCard ? context.lastComponent : new RichBashCard(state, theme);
		},
		renderResult(result, _options, _theme, context) {
			const state = context.state as RowState;
			state.result = { content: result.content, details: result.details };
			state.view = {
				args:
					context.args && typeof context.args === "object" && !Array.isArray(context.args)
						? (context.args as Record<string, unknown>)
						: {},
				isPartial: context.isPartial,
				isError: context.isError,
				expanded: context.expanded,
				executionStarted: context.executionStarted,
				durationMs: context.durationMs,
				outputPad: context.outputPad,
				expandHint: context.keyHint("app.tools.expand", "to expand"),
			};
			state.version = (state.version ?? 0) + 1;
			return context.lastComponent instanceof Container ? context.lastComponent : new Container();
		},
	};
}

export default function richToolRenderExtension(pi: ExtensionAPI): void {
	let cachedBash: ToolRenderers | undefined;
	pi.registerToolRenderer((toolName, next) => {
		if (toolName === "bash") {
			cachedBash ??= createRichBashRenderers();
			return cachedBash;
		}
		return next();
	});
}

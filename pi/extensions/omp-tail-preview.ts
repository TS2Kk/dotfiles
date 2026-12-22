/**
 * pi-omp-tools 的 edit/write 卡片预览改为跟随尾部滚动。
 *
 * 上游 0.1.0 把 edit（12 行）与 write（10 行）的折叠预览固定在头部（`… N more lines`），
 * 而 bash 卡片跟随尾部，长 diff/长文件会藏住最新内容。本扩展复用上游卡片机制，只把这两个
 * builder 的预览边缘换成 `tail`；上游包缺失或导出形状变化时静默退回默认渲染。
 */
import {
	getAgentDir,
	getLanguageFromPath,
	highlightCode,
	renderDiff,
	type ExtensionAPI,
	type Theme,
	type ToolRenderers,
} from "@earendil-works/pi-coding-agent";
import { join } from "node:path";

type PreviewEdge = "head" | "tail";

interface CardResultLike {
	content: ReadonlyArray<{ type: string; text?: string }>;
	details: unknown;
}

interface CardInputLike {
	args: Record<string, unknown>;
	result: CardResultLike | undefined;
	isPartial: boolean;
	isError: boolean;
	expanded: boolean;
	expandHint: string;
	cwd: string;
	theme: Theme;
}

interface CardSnapshot {
	variant: "framed" | "inline";
	status: {
		title: string;
		description?: string;
		badge?: { label: string; color: "success" | "warning" };
	};
	headerMeta?: string;
	footerMeta?: string;
	sections?: Array<{ label?: string; lines: readonly string[]; separator?: boolean }>;
	state?: "pending" | "running" | "success" | "warning" | "error";
}

type CardBuilder = (input: CardInputLike) => CardSnapshot;

interface OutputPane {
	lines: string[];
	hidden: number;
}

interface OmpModules {
	createCardRenderers(build: CardBuilder): ToolRenderers;
	formatOutputPane(
		options: {
			lines: readonly string[];
			expanded: boolean;
			collapsedMaxLines: number;
			edge?: PreviewEdge;
			styleLine?: (line: string) => string;
			expandHint: string;
		},
		theme: Theme,
	): OutputPane;
	common: {
		lines(text: string): string[];
		pathArg(input: CardInputLike, key?: string, fallback?: string): string;
		resultText(result: CardResultLike | undefined): string | undefined;
		stringArg(args: Record<string, unknown>, key: string): string | undefined;
	};
	edit: {
		EDIT_PREVIEW_LINES: number;
		diffCounts(diff: string): { added: number; removed: number };
		editPairs(args: Record<string, unknown>): Array<{ oldText: string; newText: string }>;
	};
	write: { WRITE_PREVIEW_LINES: number };
	format: { plural(count: number, singular: string, pluralForm?: string): string };
}

const TAIL_EDGE: PreviewEdge = "tail";

function previewDiff(modules: OmpModules, input: CardInputLike): string[] {
	const { theme } = input;
	return modules.edit.editPairs(input.args).flatMap((pair, index) => [
		...(index > 0 ? [theme.fg("dim", "…")] : []),
		...(pair.oldText ? modules.common.lines(pair.oldText).map((line) => theme.fg("toolDiffRemoved", `-${line}`)) : []),
		...(pair.newText ? modules.common.lines(pair.newText).map((line) => theme.fg("toolDiffAdded", `+${line}`)) : []),
	]);
}

function createEditCard(modules: OmpModules): CardBuilder {
	return (input) => {
		const { theme } = input;
		const path = modules.common.pathArg(input);
		const text = modules.common.resultText(input.result);
		if (input.isError && text !== undefined) {
			return {
				variant: "framed",
				status: { title: "Edit", description: path },
				sections: [{ lines: modules.common.lines(text).map((line) => theme.fg("error", line)) }],
			};
		}
		const details = input.result?.details as { diff?: unknown } | undefined;
		const diff = typeof details?.diff === "string" && !input.isPartial ? details.diff : undefined;
		if (diff === undefined) {
			const preview = previewDiff(modules, input);
			const pane = modules.formatOutputPane(
				{
					lines: preview,
					expanded: input.expanded,
					collapsedMaxLines: modules.edit.EDIT_PREVIEW_LINES,
					edge: TAIL_EDGE,
					expandHint: input.expandHint,
				},
				theme,
			);
			return {
				variant: "framed",
				status: { title: "Edit", description: path },
				footerMeta: preview.length > 0 ? theme.fg("dim", "preview") : undefined,
				sections: [{ lines: pane.lines }],
			};
		}
		const { added, removed } = modules.edit.diffCounts(diff);
		const rendered = renderDiff(diff).split("\n");
		const pane = modules.formatOutputPane(
			{
				lines: rendered,
				expanded: input.expanded,
				collapsedMaxLines: modules.edit.EDIT_PREVIEW_LINES,
				edge: TAIL_EDGE,
				expandHint: input.expandHint,
			},
			theme,
		);
		return {
			variant: "framed",
			status: {
				title: "Edit",
				description: path,
				badge: { label: `+${added}/-${removed}`, color: added >= removed ? "success" : "warning" },
			},
			sections: [{ lines: pane.lines }],
		};
	};
}

function createWriteCard(modules: OmpModules): CardBuilder {
	return (input) => {
		const { theme } = input;
		const path = modules.common.pathArg(input);
		const text = modules.common.resultText(input.result);
		if (input.isError && text !== undefined) {
			return {
				variant: "framed",
				status: { title: "Write", description: path },
				sections: [{ lines: modules.common.lines(text).map((line) => theme.fg("error", line)) }],
			};
		}
		const content = modules.common.stringArg(input.args, "content") ?? "";
		const raw = content ? modules.common.lines(content) : [];
		const rawPath = modules.common.stringArg(input.args, "path");
		const language = rawPath ? getLanguageFromPath(rawPath) : undefined;
		let styled = raw.map((line) => theme.fg("toolOutput", line));
		if (language && raw.length > 0) {
			try {
				styled = highlightCode(raw.join("\n").replace(/\t/g, "   "), language);
			} catch {
				// Unknown grammar: the plain lines stay.
			}
		}
		const pane = modules.formatOutputPane(
			{
				lines: styled,
				expanded: input.expanded,
				collapsedMaxLines: modules.write.WRITE_PREVIEW_LINES,
				edge: TAIL_EDGE,
				expandHint: input.expandHint,
			},
			theme,
		);
		return {
			variant: "framed",
			status: { title: "Write", description: path },
			headerMeta: raw.length > 0 ? theme.fg("dim", modules.format.plural(raw.length, "line")) : undefined,
			sections: [{ lines: pane.lines.length > 0 ? pane.lines : [theme.fg("dim", "(empty)")] }],
		};
	};
}

async function loadOmpModules(): Promise<OmpModules | undefined> {
	try {
		const sourceDir = join(getAgentDir(), "npm", "node_modules", "pi-omp-tools", "src");
		const load = (relative: string) => import(join(sourceDir, relative));
		const [card, pane, common, edit, write, format] = await Promise.all([
			load("card.ts"),
			load("output-pane.ts"),
			load("tools/common.ts"),
			load("tools/edit.ts"),
			load("tools/write.ts"),
			load("format.ts"),
		]);
		if (
			typeof card.createCardRenderers !== "function" ||
			typeof pane.formatOutputPane !== "function" ||
			typeof common.lines !== "function" ||
			typeof common.pathArg !== "function" ||
			typeof common.resultText !== "function" ||
			typeof common.stringArg !== "function" ||
			typeof edit.EDIT_PREVIEW_LINES !== "number" ||
			typeof edit.diffCounts !== "function" ||
			typeof edit.editPairs !== "function" ||
			typeof write.WRITE_PREVIEW_LINES !== "number" ||
			typeof format.plural !== "function"
		) {
			return undefined;
		}
		return {
			createCardRenderers: card.createCardRenderers,
			formatOutputPane: pane.formatOutputPane,
			common,
			edit,
			write,
			format,
		};
	} catch {
		return undefined;
	}
}

export default async function ompTailPreviewExtension(pi: ExtensionAPI): Promise<void> {
	const modules = await loadOmpModules();
	if (!modules) return;
	const builders: Record<string, CardBuilder> = {
		edit: createEditCard(modules),
		write: createWriteCard(modules),
	};
	const renderers = new Map<string, ToolRenderers>();
	pi.registerToolRenderer((toolName, next) => {
		const build = builders[toolName];
		if (!build) return next();
		let value = renderers.get(toolName);
		if (!value) {
			value = modules.createCardRenderers(build);
			renderers.set(toolName, value);
		}
		return value;
	});
}

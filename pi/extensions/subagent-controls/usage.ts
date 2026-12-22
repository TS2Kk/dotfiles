/**
 * Usage accounting helpers shared by the cost guard and subagent billing.
 *
 * Mirrors pi's own session accounting (`core/usage-totals.js`): every assistant
 * message, `usage` entry, compaction/branch summary and tool result that carries
 * `usage` contributes to the session ledger. Subagent child sessions write their
 * spend to their own JSONL; this module turns that ledger into deltas the parent
 * can record with `pi.appendUsage({ kind: "subagent", note: outputFile })`.
 */
import fs from "node:fs";

export interface UsageTotals {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	costInput: number;
	costOutput: number;
	costCacheRead: number;
	costCacheWrite: number;
	costTotal: number;
}

export function emptyUsageTotals(): UsageTotals {
	return {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		costInput: 0,
		costOutput: 0,
		costCacheRead: 0,
		costCacheWrite: 0,
		costTotal: 0,
	};
}

function positive(value: unknown): number {
	return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
}

export function localDateString(date = new Date()): string {
	const year = date.getFullYear();
	const month = String(date.getMonth() + 1).padStart(2, "0");
	const day = String(date.getDate()).padStart(2, "0");
	return `${year}-${month}-${day}`;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
	return value !== null && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: undefined;
}

/** Add one pi usage object into totals. Returns false when it carries nothing billable. */
export function addUsage(target: UsageTotals, usage: unknown): boolean {
	const u = asRecord(usage);
	if (!u) return false;
	const cost = asRecord(u.cost) ?? {};
	const input = positive(u.input);
	const output = positive(u.output);
	const cacheRead = positive(u.cacheRead);
	const cacheWrite = positive(u.cacheWrite);
	const costInput = positive(cost.input);
	const costOutput = positive(cost.output);
	const costCacheRead = positive(cost.cacheRead);
	const costCacheWrite = positive(cost.cacheWrite);
	const explicitTotal = positive(cost.total);
	const costTotal = explicitTotal || costInput + costOutput + costCacheRead + costCacheWrite;
	if (input + output + cacheRead + cacheWrite + costTotal <= 0) return false;
	target.input += input;
	target.output += output;
	target.cacheRead += cacheRead;
	target.cacheWrite += cacheWrite;
	target.costInput += costInput;
	target.costOutput += costOutput;
	target.costCacheRead += costCacheRead;
	target.costCacheWrite += costCacheWrite;
	target.costTotal += costTotal;
	return true;
}

/** The `provider/model` key a session entry's usage belongs to, matching pi's cost breakdown. */
export function entryUsageKey(entry: unknown): string | undefined {
	const e = asRecord(entry);
	if (!e) return undefined;
	if (e.type === "message") {
		const message = asRecord(e.message);
		if (!message) return undefined;
		if (message.role === "assistant") {
			if (!asRecord(message.usage)) return undefined;
			const provider = typeof message.provider === "string" ? message.provider : "unknown";
			const model =
				typeof message.responseModel === "string"
					? message.responseModel
					: typeof message.model === "string"
						? message.model
						: "unknown";
			return `${provider}/${model}`;
		}
		if (message.role === "toolResult") {
			return asRecord(message.usage) ? "pi/tool-result" : undefined;
		}
		return undefined;
	}
	if (e.type === "usage") {
		if (!asRecord(e.usage)) return undefined;
		const provider = typeof e.provider === "string" ? e.provider : "unknown";
		const model = typeof e.model === "string" ? e.model : "unknown";
		return `${provider}/${model}`;
	}
	if (e.type === "compaction" || e.type === "branch_summary") {
		return asRecord(e.usage) ? "pi/summary" : undefined;
	}
	return undefined;
}

/** The usage object carried by a session entry (message, usage, compaction, branch summary). */
export function entryUsage(entry: unknown): unknown {
	const e = asRecord(entry);
	if (!e) return undefined;
	if (e.type === "message") return asRecord(e.message)?.usage;
	if (e.type === "usage" || e.type === "compaction" || e.type === "branch_summary") return e.usage;
	return undefined;
}

/** Cost of one ledger entry, as pi's footer and `/usage` count it. */
export function entryCost(entry: unknown): number {
	const usage = asRecord(entryUsage(entry));
	if (!usage) return 0;
	const cost = asRecord(usage.cost);
	if (!cost) return 0;
	const total = positive(cost.total);
	if (total > 0) return total;
	return positive(cost.input) + positive(cost.output) + positive(cost.cacheRead) + positive(cost.cacheWrite);
}

/** Local calendar day of a ledger entry, from its ISO timestamp. */
export function entryDate(entry: unknown): string | undefined {
	const e = asRecord(entry);
	const timestamp = e?.timestamp;
	if (typeof timestamp !== "string") return undefined;
	const date = new Date(timestamp);
	return Number.isNaN(date.getTime()) ? undefined : localDateString(date);
}

export function accumulateEntries(entries: Iterable<unknown>, into: Map<string, UsageTotals>): Map<string, UsageTotals> {
	for (const entry of entries) {
		const key = entryUsageKey(entry);
		if (!key) continue;
		let totals = into.get(key);
		if (!totals) {
			totals = emptyUsageTotals();
			into.set(key, totals);
		}
		addUsage(totals, entryUsage(entry));
	}
	return into;
}

/** Cumulative usage of a persisted session JSONL (e.g. a subagent child session), keyed by `provider/model`. */
export function parseSessionFileUsage(filePath: string): Map<string, UsageTotals> {
	const result = new Map<string, UsageTotals>();
	let text: string;
	try {
		text = fs.readFileSync(filePath, "utf8");
	} catch {
		return result;
	}
	const entries: unknown[] = [];
	for (const line of text.split("\n")) {
		const trimmed = line.trim();
		if (!trimmed) continue;
		try {
			entries.push(JSON.parse(trimmed));
		} catch {
			// Skip a malformed or partially flushed line.
		}
	}
	return accumulateEntries(entries, result);
}

/** Subagent usage already recorded in the parent ledger for one child session file. */
export function billedUsageForFile(entries: Iterable<unknown>, outputFile: string): Map<string, UsageTotals> {
	const result = new Map<string, UsageTotals>();
	for (const entry of entries) {
		const e = asRecord(entry);
		if (!e || e.type !== "usage" || e.kind !== "subagent" || e.note !== outputFile) continue;
		const provider = typeof e.provider === "string" ? e.provider : "unknown";
		const model = typeof e.model === "string" ? e.model : "unknown";
		const key = `${provider}/${model}`;
		let totals = result.get(key);
		if (!totals) {
			totals = emptyUsageTotals();
			result.set(key, totals);
		}
		addUsage(totals, e.usage);
	}
	return result;
}

const COST_EPSILON = 1e-9;

/** What still needs recording: cumulative child usage minus what the parent ledger already holds. */
export function usageDelta(cumulative: UsageTotals, billed: UsageTotals | undefined): UsageTotals | undefined {
	const base = billed ?? emptyUsageTotals();
	const delta: UsageTotals = {
		input: Math.max(0, cumulative.input - base.input),
		output: Math.max(0, cumulative.output - base.output),
		cacheRead: Math.max(0, cumulative.cacheRead - base.cacheRead),
		cacheWrite: Math.max(0, cumulative.cacheWrite - base.cacheWrite),
		costInput: Math.max(0, cumulative.costInput - base.costInput),
		costOutput: Math.max(0, cumulative.costOutput - base.costOutput),
		costCacheRead: Math.max(0, cumulative.costCacheRead - base.costCacheRead),
		costCacheWrite: Math.max(0, cumulative.costCacheWrite - base.costCacheWrite),
		costTotal: Math.max(0, cumulative.costTotal - base.costTotal),
	};
	const tokens = delta.input + delta.output + delta.cacheRead + delta.cacheWrite;
	if (tokens <= 0 && delta.costTotal <= COST_EPSILON) return undefined;
	return delta;
}

/** Shape `pi.appendUsage()` expects: a full pi usage object with cost split. */
export function toPiUsage(delta: UsageTotals): Record<string, unknown> {
	return {
		input: delta.input,
		output: delta.output,
		cacheRead: delta.cacheRead,
		cacheWrite: delta.cacheWrite,
		totalTokens: delta.input + delta.output + delta.cacheRead + delta.cacheWrite,
		cost: {
			input: delta.costInput,
			output: delta.costOutput,
			cacheRead: delta.costCacheRead,
			cacheWrite: delta.costCacheWrite,
			total: delta.costTotal,
			totalFromProvider: false,
		},
	};
}

/** Split a `provider/model` key, keeping slashes inside model ids (e.g. magpie/rainyun/x). */
export function splitUsageKey(key: string): { provider: string; model: string } {
	const slash = key.indexOf("/");
	if (slash <= 0) return { provider: "unknown", model: key || "unknown" };
	return { provider: key.slice(0, slash), model: key.slice(slash + 1) };
}

/** Sum of a ledger's entries whose timestamp falls on `date`. */
export function ledgerDayCost(entries: Iterable<unknown>, date: string): number {
	let total = 0;
	for (const entry of entries) {
		if (entryDate(entry) === date) total += entryCost(entry);
	}
	return total;
}

/** Sum of a ledger slice (entries appended since `startIndex`). */
export function ledgerSliceCost(entries: readonly unknown[], startIndex: number): number {
	const start = Math.max(0, Math.min(startIndex, entries.length));
	let total = 0;
	for (let index = start; index < entries.length; index += 1) total += entryCost(entries[index]);
	return total;
}

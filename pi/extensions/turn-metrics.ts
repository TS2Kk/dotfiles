import type { ExtensionAPI, Theme } from "@earendil-works/pi-coding-agent";
import { truncateToWidth } from "@earendil-works/pi-tui";

interface StatusUi {
  setStatus?(key: string, text: string | undefined): void;
  theme?: Theme;
}

interface SessionManagerLike {
  getBranch?(): Array<Record<string, unknown>>;
}

interface EventContext {
  mode?: string;
  hasUI?: boolean;
  ui?: StatusUi;
  sessionManager?: SessionManagerLike;
}

interface BeforeAgentStartEvent {
  messageType?: string;
  prompt?: unknown;
}

function extractTextFromContent(content: unknown): string {
  if (typeof content === "string") return content.trim();
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const block of content) {
    if (
      block &&
      typeof block === "object" &&
      (block as Record<string, unknown>).type === "text" &&
      typeof (block as Record<string, unknown>).text === "string"
    ) {
      parts.push((block as Record<string, unknown>).text as string);
    }
  }
  return parts.join("\n").trim();
}

function extractLatestBranchPrompt(ctx: EventContext | undefined): string {
  try {
    const branch = ctx?.sessionManager?.getBranch?.() ?? [];
    for (let i = branch.length - 1; i >= 0; i--) {
      const entry = branch[i];
      if (entry?.type !== "message") continue;
      const msg = entry.message as Record<string, unknown> | undefined;
      if (msg?.role !== "user") continue;
      const text = extractTextFromContent(msg.content);
      if (text) return text;
    }
  } catch {
    // ignore
  }
  return "";
}

function formatFooterLastPrompt(prompt: string): string | undefined {
  const compact = prompt.replace(/\s+/g, " ").trim();
  if (!compact) return undefined;
  const cols = process.stdout.columns || 120;
  if (cols < 80) return undefined;
  const maxTextCols = cols >= 120 ? 28 : cols >= 96 ? 18 : 12;
  const truncated = truncateToWidth(compact, maxTextCols, "…").replace(/\x1b\[[0-9;]*m/g, "");
  return `↳ ${truncated}`;
}

interface UsageLike {
  output?: unknown;
  outputTokens?: unknown;
}

interface MessageLike {
  role?: unknown;
  usage?: UsageLike;
}

interface MessageEvent {
  message?: MessageLike;
}

function formatDuration(ms: number): string {
  const safeMs = Math.max(0, ms);
  if (safeMs < 60000) {
    return `${(safeMs / 1000).toFixed(1)}s`;
  }
  const totalSeconds = Math.floor(safeMs / 1000);
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${minutes}m${String(seconds).padStart(2, "0")}s`;
}

function formatStatus(
  elapsedMs: number,
  tokPerSec: number | null,
  running: boolean,
): string {
  const prefix = running ? "…" : "";
  const duration = formatDuration(elapsedMs);
  if (tokPerSec !== null && Number.isFinite(tokPerSec) && tokPerSec > 0) {
    return `${prefix}${duration} · ${Math.round(tokPerSec)} tok/s`;
  }
  return `${prefix}${duration}`;
}

function positiveNumber(value: unknown): number | null {
  if (typeof value !== "number") return null;
  return Number.isFinite(value) && value > 0 ? value : null;
}

const THINKING_LABEL: Record<string, string> = {
  minimal: "min",
  low: "low",
  medium: "med",
  high: "high",
  xhigh: "xhigh",
  max: "max",
};

const THINKING_THEME_COLOR: Record<string, "thinkingMinimal" | "thinkingLow" | "thinkingMedium" | "thinkingHigh" | "thinkingXhigh" | "thinkingMax"> = {
  minimal: "thinkingMinimal",
  low: "thinkingLow",
  medium: "thinkingMedium",
  high: "thinkingHigh",
  xhigh: "thinkingXhigh",
  max: "thinkingMax",
};

export default function turnMetrics(pi: ExtensionAPI) {
  let runStartMs: number | null = null;
  let msgStartMs: number | null = null;
  let lastTokPerSec: number | null = null;
  let timer: NodeJS.Timeout | number | null = null;
  let thinkingTimer: NodeJS.Timeout | number | null = null;
  let lastThinkingLevel: string | null = null;
  let lastPromptText = "";
  let activeCtx: EventContext | undefined;

  const isTui = (ctx: EventContext | undefined): ctx is EventContext =>
    ctx?.mode === "tui" && Boolean(ctx.hasUI);

  const publishLastPrompt = (ctx: EventContext | undefined) => {
    if (!isTui(ctx)) return;
    ctx.ui?.setStatus?.("last-prompt", formatFooterLastPrompt(lastPromptText));
  };

  const onResize = () => {
    publishLastPrompt(activeCtx);
  };
  process.stdout.on("resize", onResize);

  const clearTimer = () => {
    if (timer !== null) {
      clearInterval(timer);
      timer = null;
    }
  };

  const clearThinkingTimer = () => {
    if (thinkingTimer !== null) {
      clearInterval(thinkingTimer);
      thinkingTimer = null;
    }
  };

  const publishThinking = (ctx: EventContext | undefined, force = false) => {
    if (!isTui(ctx)) return;
    const level = pi.getThinkingLevel() || "off";
    if (!force && level === lastThinkingLevel) return;
    lastThinkingLevel = level;
    if (level === "off") {
      ctx.ui?.setStatus?.("thinking-level", undefined);
      return;
    }
    const label = THINKING_LABEL[level] ?? level;
    const colorKey = THINKING_THEME_COLOR[level];
    const styled = colorKey && ctx.ui?.theme ? ctx.ui.theme.fg(colorKey, label) : label;
    ctx.ui?.setStatus?.("thinking-level", styled);
  };

  const startThinkingWatcher = (ctx: EventContext) => {
    activeCtx = ctx;
    publishThinking(ctx, true);
    clearThinkingTimer();
    thinkingTimer = setInterval(() => {
      publishThinking(activeCtx, false);
    }, 500);
    if (typeof thinkingTimer === "object" && thinkingTimer !== null && "unref" in thinkingTimer) {
      if (typeof thinkingTimer.unref === "function") thinkingTimer.unref();
    }
  };

  const publish = (ctx: EventContext | undefined, text: string | undefined) => {
    if (!isTui(ctx)) return;
    ctx.ui?.setStatus?.("turn-metrics", text);
  };

  pi.on("session_start", (_event: unknown, ctx: EventContext) => {
    clearTimer();
    runStartMs = null;
    msgStartMs = null;
    lastTokPerSec = null;
    lastPromptText = extractLatestBranchPrompt(ctx);
    if (isTui(ctx)) {
      ctx.ui?.setStatus?.("turn-metrics", undefined);
      publishLastPrompt(ctx);
      startThinkingWatcher(ctx);
    }
  });

  pi.on("session_switch", (_event: unknown, ctx: EventContext) => {
    lastPromptText = extractLatestBranchPrompt(ctx);
    if (isTui(ctx)) {
      publishLastPrompt(ctx);
      startThinkingWatcher(ctx);
    } else {
      clearTimer();
      clearThinkingTimer();
      activeCtx = undefined;
      lastThinkingLevel = null;
    }
  });

  pi.on("session_tree", (_event: unknown, ctx: EventContext) => {
    lastPromptText = extractLatestBranchPrompt(ctx);
    publishLastPrompt(ctx);
  });

  pi.on("before_agent_start", (event: BeforeAgentStartEvent, ctx: EventContext) => {
    if (event?.messageType === "custom") return;
    if (typeof event?.prompt === "string" && event.prompt.trim()) {
      lastPromptText = event.prompt;
      publishLastPrompt(ctx);
    }
  });

  pi.on("model_select", (_event: unknown, ctx: EventContext) => {
    if (isTui(ctx)) {
      activeCtx = ctx;
      publishThinking(ctx, true);
    }
  });

  pi.on("session_shutdown", () => {
    clearTimer();
    clearThinkingTimer();
    process.stdout.off("resize", onResize);
    activeCtx = undefined;
    lastThinkingLevel = null;
    lastPromptText = "";
  });

  pi.on("agent_start", (_event: unknown, ctx: EventContext) => {
    if (ctx.mode !== "tui" || !ctx.hasUI) return;
    clearTimer();
    runStartMs = runStartMs ?? Date.now();
    msgStartMs = null;
    publish(ctx, formatStatus(Date.now() - runStartMs, lastTokPerSec, true));
    timer = setInterval(() => {
      if (runStartMs === null) return;
      publish(ctx, formatStatus(Date.now() - runStartMs, lastTokPerSec, true));
    }, 500);
    if (typeof timer === "object" && timer !== null && "unref" in timer) {
      if (typeof timer.unref === "function") timer.unref();
    }
  });

  pi.on("message_start", (event: MessageEvent, ctx: EventContext) => {
    if (ctx.mode !== "tui" || !ctx.hasUI) return;
    if (event?.message?.role === "assistant") {
      msgStartMs = Date.now();
    }
  });

  pi.on("message_end", (event: MessageEvent, ctx: EventContext) => {
    if (ctx.mode !== "tui" || !ctx.hasUI) return;
    if (event?.message?.role !== "assistant") return;
    const usage = event?.message?.usage;
    const output = positiveNumber(usage?.output) ?? positiveNumber(usage?.outputTokens);
    if (output === null) return;
    const startMs = msgStartMs ?? runStartMs ?? Date.now();
    const seconds = Math.max((Date.now() - startMs) / 1000, 0.1);
    lastTokPerSec = output / seconds;
    const elapsed = runStartMs !== null ? Date.now() - runStartMs : 0;
    publish(ctx, formatStatus(elapsed, lastTokPerSec, true));
  });

  pi.on("agent_settled", (_event: unknown, ctx: EventContext) => {
    if (ctx.mode !== "tui" || !ctx.hasUI) return;
    clearTimer();
    if (runStartMs === null) return;
    const elapsedMs = Date.now() - runStartMs;
    publish(ctx, formatStatus(elapsedMs, lastTokPerSec, false));
    runStartMs = null;
    msgStartMs = null;
  });
}

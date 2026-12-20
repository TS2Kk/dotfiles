import type { ExtensionAPI, Theme } from "@earendil-works/pi-coding-agent";

interface StatusUi {
  setStatus?(key: string, text: string | undefined): void;
  theme?: Theme;
}

interface EventContext {
  mode?: string;
  hasUI?: boolean;
  ui?: StatusUi;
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
  let activeCtx: EventContext | undefined;

  const isTui = (ctx: EventContext | undefined): ctx is EventContext =>
    ctx?.mode === "tui" && Boolean(ctx.hasUI);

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
    if (isTui(ctx)) {
      ctx.ui?.setStatus?.("turn-metrics", undefined);
      startThinkingWatcher(ctx);
    }
  });

  pi.on("session_switch", (_event: unknown, ctx: EventContext) => {
    if (isTui(ctx)) {
      startThinkingWatcher(ctx);
    } else {
      clearTimer();
      clearThinkingTimer();
      activeCtx = undefined;
      lastThinkingLevel = null;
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
    activeCtx = undefined;
    lastThinkingLevel = null;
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

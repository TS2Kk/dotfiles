import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

interface CommandUi {
  notify?(message: string, level?: string): void;
}

interface CommandContext {
  ui?: CommandUi;
  isIdle?(): boolean;
  shutdown?(): unknown;
  sessionManager?: {
    getBranch?(): unknown;
  };
}

const CONTINUE_PROMPT = "继续完成上一步未尽的工作，不要重复已经完成的部分。";

function extractText(content: unknown): string {
  if (typeof content === "string") return content.trim();
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const part of content) {
    if (
      typeof part === "object" &&
      part !== null &&
      "type" in part &&
      part.type === "text" &&
      "text" in part &&
      typeof part.text === "string"
    ) {
      parts.push(part.text);
    }
  }
  return parts.join("\n").trim();
}

function notifyWarning(ctx: CommandContext, message: string): void {
  const ui = ctx.ui;
  if (ui && typeof ui.notify === "function") {
    ui.notify(message, "warning");
  }
}

function isIdle(ctx: CommandContext): boolean {
  if (typeof ctx.isIdle === "function") return Boolean(ctx.isIdle());
  return true;
}

export default function quickCommands(pi: ExtensionAPI) {
  pi.registerCommand("clear", {
    description: "新建空白会话，保留旧会话历史（同 /new）",
    handler: async (args, ctx) => {
      if (args.trim()) {
        ctx.ui.notify("/clear 不接受参数", "warning");
        return;
      }
      await ctx.newSession();
    },
  });

  pi.registerCommand("exit", {
    description: "退出 Pi 会话",
    handler: async (_args: string, ctx: CommandContext) => {
      if (typeof ctx.shutdown === "function") await ctx.shutdown();
    },
  });

  pi.registerCommand("continue", {
    description: "发送简短继续指令以衔接中断或未完成的任务",
    handler: async (args: string, ctx: CommandContext) => {
      if (!isIdle(ctx)) {
        notifyWarning(ctx, "当前仍在生成中，请稍后再试或直接输入纠偏指令");
        return;
      }
      const extra = typeof args === "string" ? args.trim() : "";
      const prompt = extra ? `${CONTINUE_PROMPT}\n\n补充要求：${extra}` : CONTINUE_PROMPT;
      await pi.sendUserMessage(prompt);
    },
  });

  pi.registerCommand("retry", {
    description: "重发当前分支上最后一条用户消息",
    handler: async (_args: string, ctx: CommandContext) => {
      if (!isIdle(ctx)) {
        notifyWarning(ctx, "当前仍在生成中，请先等待结束或按 Esc 中断后再重试");
        return;
      }
      const branch =
        typeof ctx.sessionManager?.getBranch === "function"
          ? ctx.sessionManager.getBranch()
          : [];
      const entries = Array.isArray(branch) ? [...branch].reverse() : [];
      let lastText = "";
      for (const entry of entries) {
        if (typeof entry !== "object" || entry === null) continue;
        if (!("type" in entry) || entry.type !== "message") continue;
        if (!("message" in entry)) continue;
        const message = entry.message;
        if (typeof message !== "object" || message === null) continue;
        if (!("role" in message) || message.role !== "user") continue;
        if (!("content" in message)) continue;
        const text = extractText(message.content);
        if (text) {
          lastText = text;
          break;
        }
      }
      if (!lastText) {
        notifyWarning(ctx, "当前会话没有可重试的用户消息");
        return;
      }
      await pi.sendUserMessage(lastText);
    },
  });
}

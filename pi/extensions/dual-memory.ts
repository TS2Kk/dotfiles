import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Type } from "typebox";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const MAX_INJECT_CHARS = 6000;
const SECRET_PATTERN =
  /-----BEGIN .*PRIVATE KEY-----|ghp_[A-Za-z0-9]{36}|github_pat_[A-Za-z0-9_]{20,}|sk-[A-Za-z0-9]{32,}|AKIA[0-9A-Z]{16}|botToken/;

const GLOBAL_TEMPLATE = `# Pi 全局记忆

> 跨项目的稳定偏好、约定与长期事实；保持简短，不要写入密钥。

`;

const PROJECT_TEMPLATE = `# Pi 项目记忆

> 当前项目的架构约定、命令与注意事项；保持简短，不要写入密钥。

`;

interface CommandContext {
  cwd?: string;
  mode?: string;
  hasUI?: boolean;
  ui?: {
    notify?(message: string, level?: string): void;
  };
}

interface BeforeAgentStartEvent {
  systemPrompt?: string;
}

function getAgentDir(): string {
  const envDir = process.env.PI_CODING_AGENT_DIR?.trim();
  if (envDir) return envDir;
  return path.join(os.homedir(), ".pi", "agent");
}

function getGlobalMemoryPath(): string {
  return path.join(getAgentDir(), "memory", "MEMORY.md");
}

function resolveProjectRoot(cwd: string): string {
  try {
    const root = execFileSync(
      "git",
      ["-C", cwd, "rev-parse", "--show-toplevel"],
      {
        encoding: "utf8",
        timeout: 1500,
        stdio: ["ignore", "pipe", "ignore"],
      },
    ).trim();
    if (root) return root;
  } catch {
    // 非 git 目录时退回 cwd
  }
  return path.resolve(cwd);
}

function getProjectMemoryPath(cwd: string): string {
  const root = resolveProjectRoot(cwd);
  const base =
    path
      .basename(root)
      .replace(/[^a-zA-Z0-9._-]+/g, "-")
      .slice(0, 40) || "project";
  const hash = crypto.createHash("sha256").update(root).digest("hex").slice(0, 10);
  return path.join(getAgentDir(), "memory", "projects", `${base}-${hash}`, "MEMORY.md");
}

function readMemoryFile(filePath: string): string {
  try {
    return fs.readFileSync(filePath, "utf8");
  } catch {
    return "";
  }
}

function truncateForInjection(content: string): string {
  if (content.length <= MAX_INJECT_CHARS) return content;
  return `${content.slice(0, MAX_INJECT_CHARS)}\n\n[内容已截断，仅注入前 ${MAX_INJECT_CHARS} 字符；请用 memory_read 查看全文]`;
}

function ensureParent(filePath: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
}

function report(ctx: CommandContext, message: string): void {
  if (ctx.hasUI && typeof ctx.ui?.notify === "function") {
    ctx.ui.notify(message, "info");
    return;
  }
  if (ctx.mode !== "rpc") {
    process.stderr.write(`${message}\n`);
  }
}

export default function dualMemoryExtension(pi: ExtensionAPI) {
  const readPathForScope = (scope: "global" | "project", cwd: string): string =>
    scope === "global" ? getGlobalMemoryPath() : getProjectMemoryPath(cwd);

  pi.on(
    "before_agent_start",
    async (event: BeforeAgentStartEvent, ctx: CommandContext) => {
      const cwd = ctx?.cwd || process.cwd();
      const globalContent = readMemoryFile(getGlobalMemoryPath());
      const projectContent = readMemoryFile(getProjectMemoryPath(cwd));

      const hasGlobal = globalContent.trim().length > 0;
      const hasProject = projectContent.trim().length > 0;
      if (!hasGlobal && !hasProject) return undefined;

      const sections: string[] = [];
      if (hasGlobal) {
        sections.push(
          `<global_memory path="${getGlobalMemoryPath()}">\n${truncateForInjection(globalContent)}\n</global_memory>`,
        );
      }
      if (hasProject) {
        sections.push(
          `<project_memory path="${getProjectMemoryPath(cwd)}">\n${truncateForInjection(projectContent)}\n</project_memory>`,
        );
      }

      const block = `<dual_memory>\n${sections.join("\n")}\n</dual_memory>`;
      const basePrompt = typeof event?.systemPrompt === "string" ? event.systemPrompt : "";
      return { systemPrompt: basePrompt ? `${basePrompt}\n\n${block}` : block };
    },
  );

  pi.registerTool({
    name: "memory_read",
    label: "Memory Read",
    description: "读取全局或当前项目的 Markdown 记忆原文与文件路径。",
    parameters: Type.Object({
      scope: Type.Union([
        Type.Literal("global"),
        Type.Literal("project"),
        Type.Literal("both"),
      ]),
    }),
    async execute(
      _toolCallId: string,
      params: { scope: "global" | "project" | "both" },
      _signal: unknown,
      _onUpdate: unknown,
      ctx: CommandContext,
    ) {
      const cwd = ctx?.cwd || process.cwd();
      const scopes: Array<"global" | "project"> =
        params.scope === "both" ? ["global", "project"] : [params.scope];

      const parts: string[] = [];
      for (const scope of scopes) {
        const filePath = readPathForScope(scope, cwd);
        const exists = fs.existsSync(filePath);
        const content = exists ? readMemoryFile(filePath) : "";
        parts.push(
          `[${scope}] ${filePath}\n${exists ? (content || "(文件存在但为空)") : "(文件不存在，当前为空)"}`,
        );
      }

      return {
        content: [{ type: "text", text: parts.join("\n\n") }],
        details: { scope: params.scope },
      };
    },
  });

  pi.registerTool({
    name: "memory_save",
    label: "Memory Save",
    description: "向全局或当前项目的 Markdown 记忆追加或替换内容。",
    parameters: Type.Object({
      scope: Type.Union([Type.Literal("global"), Type.Literal("project")]),
      content: Type.String(),
      mode: Type.Optional(
        Type.Union([Type.Literal("append"), Type.Literal("replace")]),
      ),
    }),
    async execute(
      _toolCallId: string,
      params: {
        scope: "global" | "project";
        content: string;
        mode?: "append" | "replace";
      },
      _signal: unknown,
      _onUpdate: unknown,
      ctx: CommandContext,
    ) {
      if (typeof params.content !== "string") {
        return {
          content: [{ type: "text", text: "错误：content 必须是字符串。" }],
          details: {},
        };
      }
      if (SECRET_PATTERN.test(params.content)) {
        return {
          content: [
            {
              type: "text",
              text: "错误：内容疑似包含私钥、API Key 或 botToken 等高特征密钥，已拒绝写入记忆。",
            },
          ],
          details: { rejected: true },
        };
      }

      const cwd = ctx?.cwd || process.cwd();
      const filePath = readPathForScope(params.scope, cwd);
      const mode = params.mode ?? "append";
      const content = params.content;
      ensureParent(filePath);

      if (mode === "replace") {
        const normalized = content.endsWith("\n") ? content : `${content}\n`;
        fs.writeFileSync(filePath, normalized, "utf8");
      } else {
        if (!fs.existsSync(filePath)) {
          fs.writeFileSync(filePath, "", "utf8");
        }
        const existing = readMemoryFile(filePath);
        const needsLeadingNewline =
          existing.length > 0 && !existing.endsWith("\n");
        const appended = content.endsWith("\n") ? content : `${content}\n`;
        fs.appendFileSync(
          filePath,
          `${needsLeadingNewline ? "\n" : ""}${appended}`,
          "utf8",
        );
      }

      return {
        content: [
          {
            type: "text",
            text: `已${mode === "replace" ? "替换" : "追加"} ${params.scope} 记忆：${filePath}`,
          },
        ],
        details: { scope: params.scope, mode, path: filePath },
      };
    },
  });

  pi.registerCommand("memory", {
    description: "查看或初始化全局/项目 Markdown 记忆",
    handler: async (args: string, ctx: CommandContext) => {
      const action = typeof args === "string" ? args.trim().toLowerCase() : "";
      const cwd = ctx?.cwd || process.cwd();
      const globalPath = getGlobalMemoryPath();
      const projectPath = getProjectMemoryPath(cwd);

      if (action === "init") {
        const created: string[] = [];
        if (!fs.existsSync(globalPath)) {
          ensureParent(globalPath);
          fs.writeFileSync(globalPath, GLOBAL_TEMPLATE, "utf8");
          created.push(globalPath);
        }
        if (!fs.existsSync(projectPath)) {
          ensureParent(projectPath);
          fs.writeFileSync(projectPath, PROJECT_TEMPLATE, "utf8");
          created.push(projectPath);
        }
        if (created.length > 0) {
          report(ctx, `已初始化记忆文件：\n${created.join("\n")}`);
        } else {
          report(ctx, "全局与项目记忆文件均已存在，无需初始化。");
        }
        return;
      }

      const summarize = (label: string, filePath: string): string => {
        if (!fs.existsSync(filePath)) return `${label}：${filePath}（不存在）`;
        const content = readMemoryFile(filePath);
        const lines = content.length === 0 ? 0 : content.split(/\r?\n/).length;
        return `${label}：${filePath}（${lines} 行）`;
      };

      report(
        ctx,
        [summarize("全局记忆", globalPath), summarize("项目记忆", projectPath)].join(
          "\n",
        ),
      );
    },
  });
}

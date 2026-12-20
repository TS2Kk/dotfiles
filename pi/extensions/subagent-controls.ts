import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

interface UiLike {
  notify?(message: string, level?: string): void;
  select?(
    title: string,
    options: string[],
  ): Promise<string | undefined> | string | undefined;
  input?(
    title: string,
    placeholder?: string,
  ): Promise<string | undefined> | string | undefined;
}

interface CommandContext {
  cwd?: string;
  mode?: string;
  hasUI?: boolean;
  ui?: UiLike;
}

interface EventContext {
  mode?: string;
  hasUI?: boolean;
  ui?: UiLike;
}

interface MessageEvent {
  message?: {
    usage?: {
      cost?: {
        total?: unknown;
      };
    };
  };
}

const DEFAULT_TURN_WARN_USD = 2.0;
const DEFAULT_DAY_WARN_USD = 10.0;

function getAgentDir(): string {
  const envDir = process.env.PI_CODING_AGENT_DIR?.trim();
  if (envDir) return envDir;
  return path.join(os.homedir(), ".pi", "agent");
}

function parsePositiveEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined) return fallback;
  const value = Number(raw.trim());
  if (!Number.isFinite(value) || value <= 0) return fallback;
  return value;
}

function localDateString(date = new Date()): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

function notify(ctx: { ui?: UiLike }, message: string, level = "info"): void {
  if (typeof ctx.ui?.notify === "function") {
    ctx.ui.notify(message, level);
  }
}

function readText(filePath: string): string | null {
  try {
    return fs.readFileSync(filePath, "utf8");
  } catch {
    return null;
  }
}

function listAgents(agentsDir: string): string[] {
  try {
    return fs
      .readdirSync(agentsDir)
      .filter((name) => name.toLowerCase().endsWith(".md"))
      .map((name) => name.slice(0, -3))
      .filter((name) => name.length > 0)
      .sort();
  } catch {
    return [];
  }
}

function extractModel(content: string): string | null {
  const lines = content.split(/\r?\n/);
  if (lines[0]?.trim() !== "---") return null;
  for (let i = 1; i < lines.length; i += 1) {
    const line = lines[i];
    if (line.trim() === "---") break;
    const match = /^model\s*:\s*(.*)$/.exec(line.trim());
    if (match) {
      const value = match[1].trim();
      if (value) return value;
    }
  }
  return null;
}

function updateFrontmatterModel(content: string, model: string): string | null {
  const eol = content.includes("\r\n") ? "\r\n" : "\n";
  const lines = content.split(/\r?\n/);
  if (lines[0]?.trim() !== "---") return null;

  let closingIndex = -1;
  for (let i = 1; i < lines.length; i += 1) {
    if (lines[i].trim() === "---") {
      closingIndex = i;
      break;
    }
  }
  if (closingIndex === -1) return null;

  for (let i = 1; i < closingIndex; i += 1) {
    if (/^\s*model\s*:/.test(lines[i])) {
      lines[i] = `model: ${model}`;
      return lines.join(eol);
    }
  }

  lines.splice(closingIndex, 0, `model: ${model}`);
  return lines.join(eol);
}

export default function subagentControls(pi: ExtensionAPI) {
  const agentDir = getAgentDir();
  const agentsDir = path.join(agentDir, "agents");

  const resolveTargetPath = (agentName: string): string =>
    path.join(agentsDir, `${agentName}.md`);

  const projectAgentExists = (cwd: string, agentName: string): boolean =>
    fs.existsSync(path.join(cwd, ".pi", "agents", `${agentName}.md`));

  const resolveModelChoice = async (
    ctx: CommandContext,
  ): Promise<string | undefined> => {
    const candidates: string[] = [];
    for (const name of listAgents(agentsDir)) {
      const content = readText(resolveTargetPath(name));
      if (!content) continue;
      const model = extractModel(content);
      if (model && !candidates.includes(model)) candidates.push(model);
    }

    if (candidates.length > 0 && typeof ctx.ui?.select === "function") {
      const customLabel = "自定义输入…";
      const picked = await Promise.resolve(
        ctx.ui.select("选择模型：", [...candidates, customLabel]),
      );
      if (!picked) return undefined;
      if (picked !== customLabel) return picked.trim() || undefined;
    }

    if (typeof ctx.ui?.input === "function") {
      const value = await Promise.resolve(
        ctx.ui.input("输入模型 (provider/modelId)：", candidates[0] ?? ""),
      );
      const trimmed = typeof value === "string" ? value.trim() : "";
      return trimmed || undefined;
    }
    return undefined;
  };

  pi.registerCommand("subagent-model", {
    description: "切换子代理模型（修改 <agentDir>/agents/<name>.md 的 frontmatter）",
    handler: async (args: string, ctx: CommandContext) => {
      const tokens =
        typeof args === "string" ? args.trim().split(/\s+/).filter(Boolean) : [];
      const cwd = ctx?.cwd || process.cwd();

      let agentName = tokens[0] ?? "";
      let model = tokens[1] ?? "";

      if (!agentName || !model) {
        const isTui = ctx.mode === "tui" && Boolean(ctx.hasUI);
        if (!isTui || typeof ctx.ui?.select !== "function") {
          notify(
            ctx,
            "用法：/subagent-model <agentName> <provider/modelId>（无 UI 模式需传完整两参数）",
            "warning",
          );
          return;
        }

        const agents = listAgents(agentsDir);
        if (agents.length === 0) {
          notify(ctx, `未在 ${agentsDir} 找到任何子代理 .md 文件`, "warning");
          return;
        }
        const pickedAgent = await Promise.resolve(
          ctx.ui.select("选择子代理：", agents),
        );
        if (!pickedAgent) return;
        agentName = pickedAgent;

        model = (await resolveModelChoice(ctx)) ?? "";
        if (!model) return;
      }

      if (!/^[A-Za-z0-9._-]+$/.test(agentName)) {
        notify(ctx, `非法的子代理名称：${agentName}`, "error");
        return;
      }

      const targetPath = resolveTargetPath(agentName);
      const content = readText(targetPath);
      if (content === null) {
        const hint = projectAgentExists(cwd, agentName)
          ? `（仅发现项目级 ${path.join(cwd, ".pi", "agents", `${agentName}.md`)}，未修改）`
          : "";
        notify(ctx, `未找到子代理文件：${targetPath}${hint}`, "error");
        return;
      }

      const updated = updateFrontmatterModel(content, model);
      if (updated === null) {
        notify(
          ctx,
          `无法更新 ${targetPath}：未找到有效的 YAML frontmatter（首尾 --- 块）`,
          "error",
        );
        return;
      }

      try {
        fs.writeFileSync(targetPath, updated, "utf8");
      } catch (error) {
        notify(ctx, `写入 ${targetPath} 失败：${String(error)}`, "error");
        return;
      }

      const projectHint = projectAgentExists(cwd, agentName)
        ? `\n注意：项目级 ${path.join(cwd, ".pi", "agents", `${agentName}.md`)} 可能存在覆盖优先级，本次仅修改全局文件。`
        : "";
      notify(
        ctx,
        `已将 ${agentName} 的模型设为 ${model}（${targetPath}）。请执行 /reload 使配置生效。${projectHint}`,
      );
    },
  });

  const warnTurnUsd = parsePositiveEnv(
    "PI_COST_WARN_TURN_USD",
    DEFAULT_TURN_WARN_USD,
  );
  const warnDayUsd = parsePositiveEnv(
    "PI_COST_WARN_DAY_USD",
    DEFAULT_DAY_WARN_USD,
  );

  const statePath = path.join(agentDir, "state", "cost-guard.json");
  let currentDate = localDateString();
  let dayUsd = 0;
  let turnUsd = 0;
  let turnWarned = false;
  let dayWarned = false;

  const loadDayState = (): void => {
    const today = localDateString();
    currentDate = today;
    try {
      const raw = fs.readFileSync(statePath, "utf8");
      const parsed: unknown = JSON.parse(raw);
      if (
        typeof parsed === "object" &&
        parsed !== null &&
        "date" in parsed &&
        "totalUsd" in parsed &&
        parsed.date === today &&
        typeof parsed.totalUsd === "number" &&
        Number.isFinite(parsed.totalUsd) &&
        parsed.totalUsd >= 0
      ) {
        dayUsd = parsed.totalUsd;
      } else {
        dayUsd = 0;
      }
    } catch {
      dayUsd = 0;
    }
  };

  const saveDayState = (): void => {
    try {
      fs.mkdirSync(path.dirname(statePath), { recursive: true });
      fs.writeFileSync(
        statePath,
        JSON.stringify({ date: currentDate, totalUsd: dayUsd }),
        "utf8",
      );
    } catch {
      // 状态落盘失败静默忽略
    }
  };

  const syncDate = (): void => {
    const today = localDateString();
    if (today !== currentDate) {
      currentDate = today;
      dayUsd = 0;
      dayWarned = false;
      loadDayState();
    }
  };

  loadDayState();

  pi.on("agent_start", (_event: unknown, _ctx: EventContext) => {
    turnUsd = 0;
    turnWarned = false;
    syncDate();
  });

  pi.on("message_end", (event: MessageEvent, ctx: EventContext) => {
    const rawCost = event?.message?.usage?.cost?.total;
    if (
      typeof rawCost !== "number" ||
      !Number.isFinite(rawCost) ||
      rawCost <= 0
    ) {
      return;
    }

    syncDate();
    turnUsd += rawCost;
    dayUsd += rawCost;
    saveDayState();

    if (ctx.mode !== "tui" || !ctx.hasUI) return;

    if (!turnWarned && turnUsd > warnTurnUsd) {
      turnWarned = true;
      notify(
        ctx,
        `本轮费用已达 $${turnUsd.toFixed(2)}，超过单轮提醒阈值 $${warnTurnUsd.toFixed(2)}（未中断运行）。`,
        "warning",
      );
    }

    if (!dayWarned && dayUsd > warnDayUsd) {
      dayWarned = true;
      notify(
        ctx,
        `今日累计费用已达 $${dayUsd.toFixed(2)}，超过单日提醒阈值 $${warnDayUsd.toFixed(2)}（未中断运行）。`,
        "warning",
      );
    }
  });
}

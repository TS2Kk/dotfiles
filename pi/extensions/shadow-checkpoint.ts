import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const MAX_TRACKED_FILES = 8000;
const EXCLUDE_RULES = [
  ".git/",
  ".env",
  ".env.*",
  "node_modules/",
  ".venv/",
  "venv/",
  "__pycache__/",
  "target/",
  "dist/",
  "build/",
  ".next/",
  ".cache/",
  "*.log",
].join("\n");

const FORBIDDEN_PREFIXES = ["/etc", "/usr", "/var", "/proc", "/sys"];

function getAgentDir(): string {
  return process.env.PI_CODING_AGENT_DIR?.trim() || join(homedir(), ".pi", "agent");
}

function sanitizeRef(raw: string): string {
  const cleaned = raw.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^[-.]+|[-.]+$/g, "");
  return cleaned || "root";
}

function realWorkdir(cwd: string): string | null {
  if (!cwd) return null;
  try {
    return realpathSync(cwd) || null;
  } catch {
    try {
      return resolve(cwd);
    } catch {
      return null;
    }
  }
}

function isEligibleWorkdir(cwd: string): string | null {
  const workDir = realWorkdir(cwd);
  if (!workDir) return null;
  const home = homedir();
  if (workDir === "/" || workDir === home || (home && workDir === resolve(home))) return null;
  for (const prefix of FORBIDDEN_PREFIXES) {
    if (workDir === prefix || workDir.startsWith(prefix + "/")) return null;
  }
  return workDir;
}

function shadowRepoDir(workDir: string): string {
  const hash = createHash("sha256").update(workDir).digest("hex").slice(0, 16);
  return join(getAgentDir(), "checkpoints", `${hash}.git`);
}

function runGit(workDir: string, shadowDir: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd: workDir,
    env: { ...process.env, GIT_DIR: shadowDir, GIT_WORK_TREE: workDir },
    encoding: "utf8",
    timeout: 10000,
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function runGitSoft(workDir: string, shadowDir: string, args: string[]): string | null {
  try {
    return runGit(workDir, shadowDir, args);
  } catch {
    return null;
  }
}

function ensureShadowRepo(workDir: string, shadowDir: string): void {
  if (!existsSync(shadowDir)) {
    mkdirSync(dirname(shadowDir), { recursive: true });
    execFileSync("git", ["init", "--bare", shadowDir], {
      encoding: "utf8",
      timeout: 10000,
      stdio: ["ignore", "pipe", "pipe"],
    });
    runGit(workDir, shadowDir, ["config", "core.bare", "false"]);
    runGit(workDir, shadowDir, ["config", "user.name", "pi-checkpoint"]);
    runGit(workDir, shadowDir, ["config", "user.email", "pi-checkpoint@local"]);
    runGit(workDir, shadowDir, ["config", "core.autocrlf", "false"]);
  }
  const excludePath = join(shadowDir, "info", "exclude");
  try {
    mkdirSync(dirname(excludePath), { recursive: true });
    writeFileSync(excludePath, EXCLUDE_RULES + "\n", "utf8");
  } catch {
    // best-effort exclude rules
  }
}

function resolveCommit(workDir: string, shadowDir: string, ref: string): string | null {
  const sha = runGitSoft(workDir, shadowDir, ["rev-parse", "--verify", `refs/checkpoints/${ref}^{commit}`]);
  return sha ? sha.trim() : null;
}

function takeSnapshot(
  workDir: string,
  shadowDir: string,
  refName: string,
  message: string,
): { commit?: string; skipped?: string } {
  try {
    ensureShadowRepo(workDir, shadowDir);

    const others = runGitSoft(workDir, shadowDir, ["ls-files", "--others", "--cached", "--exclude-standard"]);
    if (others !== null) {
      const count = others ? others.split("\n").filter(Boolean).length : 0;
      if (count > MAX_TRACKED_FILES) {
        return { skipped: `too many files (${count})` };
      }
    }

    runGit(workDir, shadowDir, ["add", "-A"]);
    const tree = runGit(workDir, shadowDir, ["write-tree"]);

    const prevHead = runGitSoft(workDir, shadowDir, ["rev-parse", "--verify", "refs/heads/main^{commit}"]);
    const parent = prevHead ? prevHead.trim() : null;

    if (parent) {
      const prevTree = runGitSoft(workDir, shadowDir, ["rev-parse", `${parent}^{tree}`]);
      if (prevTree && prevTree.trim() === tree) {
        runGit(workDir, shadowDir, ["update-ref", `refs/checkpoints/${refName}`, parent]);
        return { commit: parent };
      }
    }

    const commitArgs = parent
      ? ["commit-tree", tree, "-p", parent, "-m", message]
      : ["commit-tree", tree, "-m", message];
    const commit = runGit(workDir, shadowDir, commitArgs);
    runGit(workDir, shadowDir, ["update-ref", "refs/heads/main", commit]);
    runGit(workDir, shadowDir, ["update-ref", `refs/checkpoints/${refName}`, commit]);
    return { commit };
  } catch (error) {
    return { skipped: error instanceof Error ? error.message : String(error) };
  }
}

function listCheckpointRefs(
  workDir: string,
  shadowDir: string,
): Array<{ ref: string; sha: string; time: string; summary: string }> {
  const out = runGitSoft(workDir, shadowDir, [
    "for-each-ref",
    "--sort=-creatordate",
    "--format=%(refname:short)|%(objectname)|%(creatordate:iso8601)|%(subject)",
    "refs/checkpoints",
  ]);
  if (!out) return [];
  return out
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const [ref = "", sha = "", time = "", summary = ""] = line.split("|");
      return { ref: ref.replace(/^checkpoints\//, ""), sha, time, summary };
    })
    .slice(0, 10);
}

function restoreFromCommit(
  workDir: string,
  shadowDir: string,
  commitSha: string,
  backupCommit?: string,
): boolean {
  try {
    if (backupCommit) {
      // Remove files tracked in the pre-restore snapshot that did not exist at commitSha
      // (excluded paths like .env / node_modules are never tracked in backupCommit and stay untouched).
      const addedRaw = execFileSync(
        "git",
        ["diff", "--name-only", "-z", "--diff-filter=A", commitSha, backupCommit],
        {
          cwd: workDir,
          env: { ...process.env, GIT_DIR: shadowDir, GIT_WORK_TREE: workDir },
          encoding: "utf8",
          timeout: 10000,
          stdio: ["ignore", "pipe", "pipe"],
        },
      );
      for (const rel of addedRaw.split("\0")) {
        if (!rel || rel.startsWith("/") || rel.includes("..")) continue;
        try {
          rmSync(join(workDir, rel), { force: true });
        } catch {
          // ignore individual unlink failure
        }
      }
    }
    runGit(workDir, shadowDir, ["checkout", "-f", commitSha, "--", "."]);
    return true;
  } catch {
    return false;
  }
}

export default function shadowCheckpoint(pi: ExtensionAPI) {
  const getWorkContext = (ctx: any): { workDir: string; shadowDir: string } | null => {
    const cwd = typeof ctx?.cwd === "string" ? ctx.cwd : process.cwd();
    const workDir = isEligibleWorkdir(cwd);
    if (!workDir) return null;
    return { workDir, shadowDir: shadowRepoDir(workDir) };
  };

  const safeSnapshot = (
    workCtx: { workDir: string; shadowDir: string },
    ref: string,
    message: string,
  ): { commit?: string; skipped?: string } => {
    try {
      return takeSnapshot(workCtx.workDir, workCtx.shadowDir, sanitizeRef(ref), message);
    } catch (error) {
      return { skipped: error instanceof Error ? error.message : String(error) };
    }
  };

  pi.on("agent_start", (_event: unknown, ctx: any) => {
    try {
      const workCtx = getWorkContext(ctx);
      if (!workCtx) return;
      const leafId = ctx?.sessionManager?.getLeafId?.() || "root";
      const ref = sanitizeRef(String(leafId));
      safeSnapshot(workCtx, ref, `auto checkpoint ${ref}`);
    } catch {
      // never block the session
    }
  });

  pi.on("session_tree", async (event: any, ctx: any) => {
    try {
      if (ctx?.mode !== "tui" || !ctx?.hasUI) return;
      const workCtx = getWorkContext(ctx);
      if (!workCtx) return;
      const targetId = event?.newLeafId || ctx?.sessionManager?.getLeafId?.();
      if (!targetId) return;
      const ref = sanitizeRef(String(targetId));
      const commitSha = resolveCommit(workCtx.workDir, workCtx.shadowDir, ref);
      if (!commitSha) return;

      const ok = await ctx.ui.confirm(
        "还原磁盘快照？",
        "检测到该分支节点存在 Shadow Git 文件快照（不会改动项目 .git 历史）。还原前会自动备份当前工作区。是否同步还原文件？",
      );
      if (!ok) return;

      const backupRef = `pre-restore-${Date.now()}`;
      const backup = safeSnapshot(workCtx, backupRef, `backup before restore to ${ref}`);
      const restored = restoreFromCommit(workCtx.workDir, workCtx.shadowDir, commitSha, backup.commit);
      if (restored) {
        ctx.ui.notify(`已还原快照 ${ref}（备份 ref: ${backupRef}）`, "info");
      } else {
        ctx.ui.notify(`还原快照 ${ref} 失败（备份 ref: ${backupRef}）`, "error");
      }
    } catch {
      // never block the session
    }
  });

  pi.registerCommand("checkpoint", {
    description: "管理 Shadow Git 文件快照：list | save [label] | restore <ref>",
    handler: async (args: string, ctx: any) => {
      try {
        const workCtx = getWorkContext(ctx);
        if (!workCtx) {
          ctx.ui.notify("当前目录不适合创建文件快照。", "warning");
          return;
        }
        const parts = (args || "").trim().split(/\s+/).filter(Boolean);
        const sub = parts[0] || "list";

        if (sub === "list") {
          const items = listCheckpointRefs(workCtx.workDir, workCtx.shadowDir);
          if (items.length === 0) {
            ctx.ui.notify("暂无快照记录。", "info");
            return;
          }
          const text = items.map((it, i) => `${i + 1}. [${it.time}] ${it.ref} — ${it.summary}`).join("\n");
          ctx.ui.notify(`最近快照：\n${text}`, "info");
          return;
        }

        if (sub === "save") {
          const label = parts.slice(1).join(" ") || "manual";
          const ref = `manual-${Date.now()}`;
          const result = safeSnapshot(workCtx, ref, `manual checkpoint: ${label}`);
          if (result.commit) {
            ctx.ui.notify(`已创建快照 ${ref}`, "info");
          } else {
            ctx.ui.notify(`快照跳过：${result.skipped ?? "未知原因"}`, "warning");
          }
          return;
        }

        if (sub === "restore") {
          const rawRef = parts.slice(1).join(" ");
          if (!rawRef) {
            ctx.ui.notify("用法：/checkpoint restore <refName>", "warning");
            return;
          }
          const ref = sanitizeRef(rawRef);
          const commitSha = resolveCommit(workCtx.workDir, workCtx.shadowDir, ref);
          if (!commitSha) {
            ctx.ui.notify(`未找到快照：${ref}`, "warning");
            return;
          }
          const backupRef = `pre-restore-${Date.now()}`;
          const backup = safeSnapshot(workCtx, backupRef, `backup before restore to ${ref}`);
          const restored = restoreFromCommit(workCtx.workDir, workCtx.shadowDir, commitSha, backup.commit);
          if (restored) {
            ctx.ui.notify(`已还原快照 ${ref}（备份 ref: ${backupRef}）`, "info");
          } else {
            ctx.ui.notify(`还原快照 ${ref} 失败（备份 ref: ${backupRef}）`, "error");
          }
          return;
        }

        ctx.ui.notify("用法：/checkpoint [list] | /checkpoint save [label] | /checkpoint restore <ref>", "info");
      } catch {
        // never block the session
      }
    },
  } as any);
}

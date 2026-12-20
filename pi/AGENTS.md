# Pi 全局协作纪律

## 上下文与阶段管理
- 单阶段内上下文过长时，使用 `/compact` 压缩。
- 跨阶段或切换大任务前，先输出精简交接文档：已完成项、变更文件、验证结果、未决事项，再开启 `/new`。

## 安全与凭据红线
- 严禁打印、回显、提交或写入仓库任何 API Key、OAuth Token、私钥或 `~/.config/environment.d/99-agent-secrets.conf` 内容。
- 修改 `dotfiles` 仓库后，必须通过 `./tools/check-sync.sh` 与 `./test/run` 校验。

## CTF / 安全研究工作流
- 处理未知二进制样本、Pwn/逆向题目或跑 exp 时，优先通过本机 `ctfrun` / `ctfdbg`（firejail 断网沙箱）执行。
- 除明确需要连接远端靶机且经用户确认外，不得加 `-n`/`--net`。
- 严禁在宿主机裸跑来源不明的可执行样本。

## dotfiles 与 omp 隔离
- 严禁改动 `~/.omp/agent/`，严禁全局导出 `PI_CODING_AGENT_DIR` / `PI_CONFIG_DIR`。
- 仓库 `MANIFEST.tsv` 中 Pi 相关配置必须按单文件或仓库独占子目录登记。

---
name: dotfiles-sync
description: 维护本机 TS2Kk/dotfiles 仓库改动、MANIFEST.tsv 单文件登记、安装同步与验证流程
---

# Dotfiles 同步流程

适用仓库：`/home/srk/Projects/dotfiles`（`TS2Kk/dotfiles`）。

## 改动规范

- 新增/迁移文件必须在 `MANIFEST.tsv` 中**逐文件**或按**仓库独占子目录**登记，严禁把含运行态文件的父目录（如 `~/.pi/agent`）整目录登记。
- 每条 4 列（可选第 5 列 `state` 或 `mirror`）、Tab 分隔、字段无首尾空格、LF 换行：
  `仓库相对路径	目标部署路径	user|root	说明	[state|mirror]`
- 路径与说明保持准确，不重复登记同一目标路径。

## 应用与验证

```bash
cd /home/srk/Projects/dotfiles
./install.sh --apply          # 部署改动
./tools/check-sync.sh         # 检查仓库与实机一致性
./test/run                    # 运行仓库测试
./tool/mycfg-pkgs check       # 检查已装包与清单差异（写入用 write --apply）
```

## 注意

- 先完成全部编辑，再统一应用与验证。
- 验证至少覆盖：改动相关测试、`check-sync.sh` 与必要的语法/JSON 校验。
- 不执行无关系统修改；不提交未确认的临时产物。

---
description: 启动 Linux Pwn 题目分析流程（加载 ctf-sandbox 与 pwn-exploit 技能）
argument-hint: "<binary> [补充说明]"
---
请加载 `ctf-sandbox` 与 `pwn-exploit` Skill，对目标 `${1:-当前目录下的题目二进制}` 开展 Pwn 分析。
补充说明：${@:2}

执行要求：
1. 严守断网沙箱纪律（`ctfrun` / `ctfdbg`），保持原始样本只读。
2. 先完成 Phase 1 起手侦察（`file`、`checksec`、`readelf -d`、`ctfrun ldd`、libc/seccomp 判定），按 `[observed]` 列出事实。
3. 给出漏洞类型与原语阶梯路线，并在本地沙箱中编写可切换 `args.REMOTE`/`args.GDB` 的 `exp.py` 验证打通。

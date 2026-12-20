---
name: ctf-sandbox
description: 本机 CTF/Pwn/逆向安全测试工作流，使用 ctfrun/ctfdbg 断网沙箱与项目权限模板
---

# CTF 沙箱工作流

## 运行不可信样本

- Pwn、逆向二进制、解析器与 exploit 脚本一律在沙箱运行，不在宿主机直接执行。
- 默认使用 `ctfrun`（firejail，默认断网）：
  `ctfrun ./pwn`、`ctfrun python3 exp.py`
- 需要调试时使用 `ctfdbg`。
- 不要在 `$HOME` 或 `/` 下运行 `ctfrun`。

## 项目权限模板

1. 复制权限模板到项目：
   ```bash
   install -Dm644 ~/.pi/agent/templates/ctf-permission-config.json \
     .pi/extensions/pi-permission-system/config.json
   ```
2. 在 Pi 中信任该项目，使项目级权限配置生效。
3. 仅当目标确实需要联网（下载依赖、访问远程服务）才使用 `-n`/`--net`。

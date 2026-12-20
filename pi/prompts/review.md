---
description: 委派 reviewer 子代理对当前改动做只读对抗性代码与安全审查
argument-hint: "[审查重点]"
---
请委派只读子代理 `reviewer` 审查当前工作区的 git 改动（优先 `git diff` / `git diff --staged`），重点关注：${@:-逻辑漏洞、权限绕过、竞态条件、凭据泄露、边界条件与测试缺口}。

要求：
- 只基于真实代码与仓库证据输出，按严重级别（严重/高/中/低）列出问题并附文件、行号与证据等级（`[observed]`/`[inferred]`/`[unverified]`）。
- 不修改磁盘文件，区分已证实缺陷与待验证推测项。

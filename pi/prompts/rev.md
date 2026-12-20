---
description: 启动逆向工程或授权白盒安全审计流程（加载 reverse-audit 与 ctf-sandbox 技能）
argument-hint: "<target> [目标说明]"
---
请加载 `reverse-audit` 与 `ctf-sandbox` Skill，对目标 `${1:-当前目录样本}` 开展逆向分析与白盒审计。
关注重点：${@:2}

执行要求：
1. 先自行完成平台/运行时判型与 G1–G4 门禁（明确一句话交付约束、工具盘点、归属层与未改基线）。
2. 优先走零浪费侦察与动态实测验证，结论按 `[observed]` / `[inferred]` / `[unverified]` 分级。
3. 完成后按三位一体规格交付：根因与风险、沙箱内最小可复现验证、纵深防御修复建议。

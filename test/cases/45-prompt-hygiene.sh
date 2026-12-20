#!/usr/bin/env bash
set -euo pipefail
source "$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)/../lib/base-test.sh"

require_command python3

python3 - "$ROOT" <<'PY' || fail 'Pi 提示词与技能防投毒/隐藏 Unicode 扫描'
import os
import re
import sys
import unicodedata

root = sys.argv[1]
scan_dirs = [
    os.path.join(root, "pi"),
    os.path.join(root, "pi-telegram"),
    os.path.join(root, "shared", "skills"),
]
text_exts = {".md", ".json", ".ts", ".js", ".sh", ".py"}
suspicious_shell = re.compile(
    r"(?:curl|wget)[^\n|]{0,160}\|\s*(?:sh|bash|zsh)\b|base64\s+-d[^\n|]{0,80}\|\s*(?:sh|bash|zsh)\b",
    re.IGNORECASE,
)

unicode_hits = []
shell_hits = []
scanned = 0

for base in scan_dirs:
    if not os.path.isdir(base):
        continue
    for dirpath, _dirnames, filenames in os.walk(base):
        for name in sorted(filenames):
            if os.path.splitext(name)[1].lower() not in text_exts:
                continue
            path = os.path.join(dirpath, name)
            rel = os.path.relpath(path, root)
            scanned += 1
            with open(path, encoding="utf-8") as f:
                text = f.read()
            for lineno, line in enumerate(text.splitlines(), 1):
                for col, ch in enumerate(line, 1):
                    cp = ord(ch)
                    cat = unicodedata.category(ch)
                    if (
                        cat in ("Cf", "Cs")
                        or (0xE0000 <= cp <= 0xE007F)
                        or cp in (0x200B, 0x200C, 0x200D, 0x2060, 0xFEFF)
                    ):
                        unicode_hits.append(f"{rel}:{lineno}:{col} U+{cp:04X} ({unicodedata.name(ch, '?')})")
                if rel.endswith(".md") and suspicious_shell.search(line):
                    shell_hits.append(f"{rel}:{lineno}")

assert scanned > 0, "未扫描到任何 Pi 提示词或技能文件"
if unicode_hits:
    print("发现可疑隐藏/双向控制 Unicode 字符：", file=sys.stderr)
    for hit in unicode_hits[:20]:
        print(" ", hit, file=sys.stderr)
    sys.exit(1)
if shell_hits:
    print("Markdown 提示词/技能中发现可疑管道执行命令：", file=sys.stderr)
    for hit in shell_hits[:20]:
        print(" ", hit, file=sys.stderr)
    sys.exit(1)
PY
pass 'Pi 提示词、技能与扩展无隐藏 Unicode 及可疑下载执行指令'

PI_CORE="/usr/lib/node_modules/pi/packages/coding-agent/dist/core"
if command -v node >/dev/null 2>&1 && [[ -f "$PI_CORE/prompt-templates.js" && -f "$PI_CORE/skills.js" ]]; then
  node --input-type=module - "$ROOT" "$PI_CORE" <<'JS' || fail 'Pi 原生模板与技能 frontmatter/解析校验'
import { loadPromptTemplates, expandPromptTemplate } from "/usr/lib/node_modules/pi/packages/coding-agent/dist/core/prompt-templates.js";
import { loadSkillsFromDir } from "/usr/lib/node_modules/pi/packages/coding-agent/dist/core/skills.js";

const root = process.argv[2];
const tplRes = loadPromptTemplates({
  cwd: root,
  agentDir: `${root}/pi`,
  promptPaths: [],
  includeDefaults: true,
});
if (tplRes.diagnostics.length > 0) {
  console.error("Prompt template diagnostics:", tplRes.diagnostics);
  process.exit(1);
}
for (const tpl of tplRes.templates) {
  const expanded = expandPromptTemplate(`/${tpl.name} target extra`, tplRes.templates);
  if (expanded.includes("${")) {
    console.error(`Unexpanded template placeholder in /${tpl.name}`);
    process.exit(1);
  }
}

const skillRes = loadSkillsFromDir({
  dir: `${root}/shared/skills`,
  source: "user",
});
if (skillRes.diagnostics.length > 0) {
  console.error("Skill diagnostics:", skillRes.diagnostics);
  process.exit(1);
}
JS
  pass 'Pi 原生模板展开与技能 frontmatter 零告警'
else
  skip 'Pi 原生模板展开与技能 frontmatter 零告警' '未安装 node 或系统 Pi 包'
fi

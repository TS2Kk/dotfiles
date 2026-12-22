# 为已应用上一版 reviewer 白名单的实机补齐收紧的 deny 规则（sort 捆绑短选项/长选项缩写、
# git grep pager/textconv、git cat-file --filters）；只插入缺失行，幂等，跟随符号链接写入真实文件。
target="${HOME}/.pi/agent/agents/reviewer.md"
if [[ ! -f "$target" ]]; then
  echo "未找到 reviewer 代理配置：$target（跳过）"
  exit 0
fi
if ! command -v python3 >/dev/null 2>&1; then
  echo "缺少 python3，无法合并 reviewer 白名单（跳过）"
  exit 0
fi
python3 - "$target" <<'PY'
import os
import sys
import tempfile

link = sys.argv[1]
path = os.path.realpath(link)
rules = [
    '    "git grep *-O*": deny',
    '    "git grep *--open-files-in-pager*": deny',
    '    "git grep *--textconv*": deny',
    '    "git cat-file *--filters*": deny',
    '    "sort *-*o*": deny',
    '    "sort *--c*": deny',
]

with open(path, "r", encoding="utf-8") as handle:
    text = handle.read()
lines = text.splitlines(keepends=True)
if not lines or lines[0].strip() != "---":
    print(f"reviewer 配置缺少 frontmatter，跳过：{link}")
    sys.exit(0)
closing = None
for index in range(1, len(lines)):
    if lines[index].strip() == "---":
        closing = index
        break
if closing is None:
    print(f"reviewer 配置 frontmatter 未闭合，跳过：{link}")
    sys.exit(0)
frontmatter = lines[1:closing]
if not any(line.strip() == "bash:" for line in frontmatter):
    print(f"reviewer 配置没有 permission.bash 白名单，跳过：{link}")
    sys.exit(0)

existing = {line.strip() for line in frontmatter}
missing = [f"{rule}\n" for rule in rules if rule.strip() not in existing]
if not missing:
    print(f"reviewer deny 规则已是最新：{link}")
    sys.exit(0)

updated = "".join(lines[:closing] + missing + lines[closing:])
mode = os.stat(path).st_mode & 0o777
fd, tmp_path = tempfile.mkstemp(dir=os.path.dirname(path), prefix=".reviewer.", suffix=".tmp")
try:
    with os.fdopen(fd, "w", encoding="utf-8") as handle:
        handle.write(updated)
    os.chmod(tmp_path, mode)
    os.replace(tmp_path, path)
except BaseException:
    try:
        os.unlink(tmp_path)
    except OSError:
        pass
    raise
print(f"已为 reviewer 补齐 {len(missing)} 条 deny 规则：{link}")
PY

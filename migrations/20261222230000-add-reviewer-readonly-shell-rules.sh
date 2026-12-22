# 给实机 reviewer 子代理的 permission.bash 白名单补齐只读辅助命令与 git 只读子命令
# （head/tail/sort/diff/cd、git ls-files/grep/describe 等），使 `git diff --stat | head`
# 这类组合只读命令不再被 `"*": deny` 拦截；只插入缺失行，幂等，不改动用户自定义内容。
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

path = sys.argv[1]
rules = [
    '    "git ls-files": allow',
    '    "git ls-files *": allow',
    '    "git ls-tree": allow',
    '    "git ls-tree *": allow',
    '    "git describe": allow',
    '    "git describe *": allow',
    '    "git shortlog": allow',
    '    "git shortlog *": allow',
    '    "git rev-list": allow',
    '    "git rev-list *": allow',
    '    "git merge-base": allow',
    '    "git merge-base *": allow',
    '    "git tag -l*": allow',
    '    "git worktree list": allow',
    '    "git worktree list *": allow',
    '    "git diff *--ext*": deny',
    '    "git diff *--text*": deny',
    '    "git log *--ext*": deny',
    '    "git show *--ext*": deny',
    '    "git show *--text*": deny',
    '    "cd": allow',
    '    "cd *": allow',
    '    "head *": allow',
    '    "tail *": allow',
    '    "nl *": allow',
    '    "cut *": allow',
    '    "sort *": allow',
    '    "sort *-o*": deny',
    '    "sort *-*o*": deny',
    '    "sort *--c*": deny',
    '    "sort *--compress-program*": deny',
    '    "diff *": allow',
    '    "cmp *": allow',
]

with open(path, "r", encoding="utf-8") as handle:
    text = handle.read()
lines = text.splitlines(keepends=True)
if not lines or lines[0].strip() != "---":
    print(f"reviewer 配置缺少 frontmatter，跳过：{path}")
    sys.exit(0)
closing = None
for index in range(1, len(lines)):
    if lines[index].strip() == "---":
        closing = index
        break
if closing is None:
    print(f"reviewer 配置 frontmatter 未闭合，跳过：{path}")
    sys.exit(0)
frontmatter = lines[1:closing]
if not any(line.strip() == "bash:" for line in frontmatter):
    print(f"reviewer 配置没有 permission.bash 白名单，跳过：{path}")
    sys.exit(0)

existing = {line.strip() for line in frontmatter}
missing = [f"{rule}\n" for rule in rules if rule.strip() not in existing]
if not missing:
    print(f"reviewer 只读白名单已是最新：{path}")
    sys.exit(0)

# Insert before the end of the permission block: directly ahead of the closing frontmatter fence.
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
print(f"已为 reviewer 补齐 {len(missing)} 条只读白名单规则：{path}")
PY

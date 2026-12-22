# 将实机 reviewer 代理白名单对齐仓库种子：移除可被选项缩写/捆绑绕过的 git grep、git cat-file 与 fd 规则，
# 收紧 git branch 通配，补 find 只读检索与 --ext-diff/--textconv 拒绝；只处理精确匹配行，幂等，跟随符号链接。
target="${HOME}/.pi/agent/agents/reviewer.md"
if [[ ! -f "$target" ]]; then
  echo "未找到 reviewer 代理配置：$target（跳过）"
  exit 0
fi
if ! command -v python3 >/dev/null 2>&1; then
  echo "缺少 python3，无法对齐 reviewer 白名单（跳过）"
  exit 0
fi
python3 - "$target" <<'PY'
import os
import sys
import tempfile

link = sys.argv[1]
path = os.path.realpath(link)

remove_rules = {
    '"git grep": allow',
    '"git grep *": allow',
    '"git grep *-O*": deny',
    '"git grep *--open-files-in-pager*": deny',
    '"git grep *--textconv*": deny',
    '"git cat-file": allow',
    '"git cat-file *": allow',
    '"git cat-file *--filters*": deny',
    '"fd *": allow',
    '"fd *-x*": deny',
    '"fd *-X*": deny',
    '"fd *--exec*": deny',
    '"git branch --list*": allow',
    '"git branch -a*": allow',
    '"git branch -r*": allow',
    '"git branch -v*": allow',
}

add_rules = [
    '    "find *": allow',
    '    "find *-exec*": deny',
    '    "find *-execdir*": deny',
    '    "find *-ok*": deny',
    '    "find *-okdir*": deny',
    '    "find *-delete*": deny',
    '    "find *-fprint*": deny',
    '    "find *-fls*": deny',
    '    "git branch --list": allow',
    '    "git branch --list *": allow',
    '    "git branch -a": allow',
    '    "git branch -r": allow',
    '    "git branch -v": allow',
    '    "git branch -vv": allow',
    '    "git branch -av": allow',
    '    "git branch -rv": allow',
    '    "git branch -avv": allow',
    '    "git branch -rvv": allow',
    '    "git diff *--ext*": deny',
    '    "git diff *--text*": deny',
    '    "git log *--ext*": deny',
    '    "git log *--text*": deny',
    '    "git show *--ext*": deny',
    '    "git show *--text*": deny',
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
bash_start = next((i for i, line in enumerate(lines[:closing]) if line.strip() == "bash:"), None)
if bash_start is None:
    print(f"reviewer 配置没有 permission.bash 白名单，跳过：{link}")
    sys.exit(0)
# The bash block ends at the next line indented two spaces or less (next key or closing fence).
bash_end = closing
for index in range(bash_start + 1, closing):
    stripped = lines[index].strip()
    if stripped and not lines[index].startswith("    "):
        bash_end = index
        break

# Only the frontmatter's bash block is edited; prose elsewhere is left untouched.
removed = 0
kept = lines[: bash_start + 1]
for line in lines[bash_start + 1 : bash_end]:
    if line.strip() in remove_rules:
        removed += 1
        continue
    kept.append(line)
kept.extend(lines[bash_end:])
lines = kept
# Recompute bash block bounds after removals.
closing = next(i for i in range(1, len(lines)) if lines[i].strip() == "---")
bash_start = next(i for i in range(closing) if lines[i].strip() == "bash:")
bash_end = closing
for index in range(bash_start + 1, closing):
    stripped = lines[index].strip()
    if stripped and not lines[index].startswith("    "):
        bash_end = index
        break

existing = {line.strip() for line in lines[bash_start + 1 : bash_end]}
missing = [f"{rule}\n" for rule in add_rules if rule.strip() not in existing]
if removed == 0 and not missing:
    print(f"reviewer 白名单已与仓库对齐：{link}")
    sys.exit(0)

updated = "".join(lines[:bash_end] + missing + lines[bash_end:])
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
print(f"reviewer 白名单已对齐：移除 {removed} 行，补齐 {len(missing)} 条规则：{link}")
PY

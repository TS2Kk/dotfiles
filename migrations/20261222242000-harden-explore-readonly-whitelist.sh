# 将实机 Explore 子代理白名单与 reviewer 对齐加固：移除可被选项缩写/捆绑绕过的 fd 与通配 git branch 规则，
# 补 find 只读检索与 git diff/log/show 的 --ext*/--text* 拒绝；只处理精确匹配行，幂等，跟随符号链接。
target="${HOME}/.pi/agent/agents/Explore.md"
if [[ ! -f "$target" ]]; then
  echo "未找到 Explore 代理配置：$target（跳过）"
  exit 0
fi
if ! command -v python3 >/dev/null 2>&1; then
  echo "缺少 python3，无法对齐 Explore 白名单（跳过）"
  exit 0
fi
python3 - "$target" <<'PY'
import os
import sys
import tempfile

link = sys.argv[1]
path = os.path.realpath(link)

remove_rules = {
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
    '    "git diff *--ext*": deny',
    '    "git diff *--text*": deny',
    '    "git log *--ext*": deny',
    '    "git log *--text*": deny',
    '    "git show *--ext*": deny',
    '    "git show *--text*": deny',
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
]

with open(path, "r", encoding="utf-8") as handle:
    text = handle.read()
lines = text.splitlines(keepends=True)
if not lines or lines[0].strip() != "---":
    print(f"Explore 配置缺少 frontmatter，跳过：{link}")
    sys.exit(0)
closing = next((i for i in range(1, len(lines)) if lines[i].strip() == "---"), None)
if closing is None:
    print(f"Explore 配置 frontmatter 未闭合，跳过：{link}")
    sys.exit(0)
bash_start = next((i for i in range(closing) if lines[i].strip() == "bash:"), None)
if bash_start is None:
    print(f"Explore 配置没有 permission.bash 白名单，跳过：{link}")
    sys.exit(0)
bash_end = closing
for index in range(bash_start + 1, closing):
    stripped = lines[index].strip()
    if stripped and not lines[index].startswith("    "):
        bash_end = index
        break

removed = 0
kept = lines[: bash_start + 1]
for line in lines[bash_start + 1 : bash_end]:
    if line.strip() in remove_rules:
        removed += 1
        continue
    kept.append(line)
kept.extend(lines[bash_end:])
lines = kept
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
    print(f"Explore 白名单已对齐：{link}")
    sys.exit(0)

updated = "".join(lines[:bash_end] + missing + lines[bash_end:])
mode = os.stat(path).st_mode & 0o777
fd, tmp_path = tempfile.mkstemp(dir=os.path.dirname(path), prefix=".explore.", suffix=".tmp")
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
print(f"Explore 白名单已对齐：移除 {removed} 行，补齐 {len(missing)} 条规则：{link}")
PY

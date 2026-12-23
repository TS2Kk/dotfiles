#!/usr/bin/env bash
set -euo pipefail
source "$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)/../lib/base-test.sh"

if command -v luac >/dev/null 2>&1; then
  for file in "$ROOT"/hypr/*.lua; do
    [[ -f "$file" ]] || continue
    luac -p "$file" || fail 'Hyprland Lua 语法' "${file#"$ROOT/"}"
    pass "Hyprland Lua 语法：${file#"$ROOT/"}"
  done
else
  skip 'Hyprland Lua 语法' '缺少命令：luac'
fi
require_command git
files=$(git -C "$ROOT" ls-files '*.sh') || fail '取得 git 跟踪的 shell 文件'
while IFS= read -r file; do
  case "$file" in ''|archive/*) continue ;; esac
  bash -n "$ROOT/$file" || fail 'bash 语法' "$file"
  pass "bash 语法：$file"
done <<< "$files"
# tool/ 和 local/bin 下的脚本没有 .sh 后缀，git ls-files '*.sh' 扫不到
for file in "$ROOT"/tool/mycfg-* "$ROOT"/local/bin/*; do
  [[ -f "$file" ]] || continue
  case "$(head -n 1 -- "$file")" in
    *python*)
      python3 -c 'import sys; compile(open(sys.argv[1]).read(), sys.argv[1], "exec")' "$file" ||
        fail 'python 语法' "${file#"$ROOT"/}"
      pass "python 语法：${file#"$ROOT"/}"
      ;;
    *)
      bash -n "$file" || fail 'bash 语法' "${file#"$ROOT"/}"
      pass "bash 语法：${file#"$ROOT"/}"
      ;;
  esac
done
for file in "$ROOT"/local/lib/mycfg-desktop/*.py "$ROOT"/local/lib/ctfrun/*.py "$ROOT"/kitty/smart_paste.py "$ROOT"/tools/*.py; do
  [[ -f "$file" ]] || continue
  python3 -c 'import sys; compile(open(sys.argv[1]).read(), sys.argv[1], "exec")' "$file" ||
    fail 'python 语法' "${file#"$ROOT"/}"
  pass "python 语法：${file#"$ROOT"/}"
done
for file in "$ROOT"/local/lib/ctfrun/*.sh "$ROOT"/tools/lib/*.sh; do
  [[ -f "$file" ]] || continue
  bash -n "$file" || fail 'bash 语法' "${file#"$ROOT"/}"
  pass "bash 语法：${file#"$ROOT"/}"
done
if command -v zsh >/dev/null 2>&1; then
  for file in home/.zshrc p10k/.p10k.zsh; do
    zsh -n "$ROOT/$file" || fail 'zsh 语法' "$file"
    pass "zsh 语法：$file"
  done
else
  skip 'zsh 语法' '缺少命令：zsh'
fi
for file in "$ROOT/xdg-desktop-portal/hyprland-portals.conf" "$ROOT"/systemd/user/*.service; do
  [[ -f "$file" && -s "$file" ]] || fail '配置存在且非空' "$file"
  pass "配置存在且非空：${file#"$ROOT/"}"
done
if command -v python3 >/dev/null 2>&1; then
  python3 -c '
import json, sys
with open(sys.argv[1], encoding="utf-8") as f:
    data = json.load(f)
assert isinstance(data, dict), "not a JSON object"
clean_after = data.get("cleanAfter")
assert clean_after is True, f"unexpected cleanAfter: {clean_after!r}"
assert "removemake" not in data, "removemake should stay default"
assert "version" not in data and "buildDir" not in data, "avoid host/version-specific keys"
' "$ROOT/yay/config.json" || fail 'yay 配置 JSON 语法与极简约束' 'yay/config.json'
  pass 'yay 配置 JSON 语法与极简约束：yay/config.json'
else
  skip 'yay 配置 JSON 语法与极简约束' '缺少命令：python3'
fi
if command -v python3 >/dev/null 2>&1; then
  for pi_dir in "$ROOT/pi" "$ROOT/pi-telegram"; do
    [[ -d "$pi_dir" ]] || continue
    while IFS= read -r -d '' file; do
      python3 -c '
import json, sys
with open(sys.argv[1], encoding="utf-8") as f:
    data = json.load(f)
assert isinstance(data, dict), "not a JSON object"
' "$file" || fail 'Pi JSON 语法与非空对象约束' "${file#"$ROOT/"}"
      pass "Pi JSON 语法：${file#"$ROOT/"}"
    done < <(find "$pi_dir" -type f -name '*.json' -print0 | LC_ALL=C sort -z)
  done
  python3 -c '
import json, sys
with open(sys.argv[1], encoding="utf-8") as f:
    data = json.load(f)
packages = data.get("packages", [])
assert not any(isinstance(pkg, str) and "pi-telegram" in pkg for pkg in packages), "pi-telegram must not be configured in global pi/settings.json packages"
assert not any(
    isinstance(pkg, str) and ("@qusic/pi-telegram" in pkg or pkg == "pi-telegram" or pkg.startswith("pi-telegram@"))
    for pkg in packages
), "@qusic/pi-telegram must not be configured in global pi/settings.json packages"
assert not any(
    isinstance(pkg, str) and "pi-permission-classifier" in pkg for pkg in packages
), "pi-permission-classifier has been replaced by built-in codex-guardian"
def exact_index(prefix):
    for i, pkg in enumerate(packages):
        if isinstance(pkg, str) and (pkg == prefix or pkg.startswith(prefix + "@")):
            return i
    return None
subagents = exact_index("npm:@gotgenes/pi-subagents")
worktrees = exact_index("npm:@gotgenes/pi-subagents-worktrees")
if subagents is not None and worktrees is not None:
    assert subagents < worktrees, "@gotgenes/pi-subagents must load before @gotgenes/pi-subagents-worktrees"
' "$ROOT/pi/settings.json" || fail 'Pi 包配置与加载顺序约束' 'pi/settings.json'
  pass 'Pi 包配置与加载顺序约束'
  python3 -c '
import json, sys
with open(sys.argv[1], encoding="utf-8") as f:
    data = json.load(f)
packages = data.get("packages", [])
assert not any(
    isinstance(pkg, str) and "pi-permission-classifier" in pkg for pkg in packages
), "pi-permission-classifier has been replaced by built-in codex-guardian in pi-telegram"
' "$ROOT/pi-telegram/settings.json" || fail 'Pi Telegram 包配置约束' 'pi-telegram/settings.json'
  pass 'Pi Telegram 包配置约束'
  for cfg in \
    "$ROOT/pi/extensions/pi-permission-system/config.json" \
    "$ROOT/pi-telegram/extensions/pi-permission-system/config.json" \
    "$ROOT/pi/templates/ctf-permission-config.json"; do
    python3 -c '
import json, sys
with open(sys.argv[1], encoding="utf-8") as f:
    data = json.load(f)
chain = data.get("authorizerChain", [])
assert "codex-guardian" in chain, f"missing codex-guardian in authorizerChain: {chain!r}"
assert "permission-judge" not in chain, f"retired permission-judge still in authorizerChain: {chain!r}"
' "$cfg" || fail 'Pi permission-system 接入 codex-guardian' "${cfg#"$ROOT/"}"
    pass "Pi permission-system 接入 codex-guardian：${cfg#"$ROOT/"}"
  done
else
  skip 'Pi JSON 语法' '缺少命令：python3'
fi

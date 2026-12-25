#!/usr/bin/env bash
set -euo pipefail
source "$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)/../lib/base-test.sh"

require_command git
# shellcheck source=tools/lib/manifest.sh
source "$ROOT/tools/lib/manifest.sh"
manifest="$ROOT/MANIFEST.tsv"
assert_file "$manifest" 'MANIFEST 存在'
if LC_ALL=C grep -q $'\r' "$manifest"; then
  fail 'MANIFEST 没有 CRLF' '发现 CR 字符'
fi
pass 'MANIFEST 没有 CRLF'
[[ -s "$manifest" && "$(tail -c 1 -- "$manifest" | od -An -tu1)" =~ ^[[:space:]]*10[[:space:]]*$ ]] ||
  fail 'MANIFEST 以换行结尾'
pass 'MANIFEST 以换行结尾'

declare -A destinations=()
line_no=0
while IFS= read -r line; do
  line_no=$((line_no+1))
  label="MANIFEST 第 $line_no 行"
  parse_rc=0
  manifest_parse_line "$line" || parse_rc=$?
  if [[ "$parse_rc" -eq 2 ]]; then continue; fi
  if [[ "$parse_rc" -ne 0 ]]; then
    fail "$label 语法合法" "$MANIFEST_ERR"
  fi
  src="$MANIFEST_SRC"
  dst="$MANIFEST_DST"
  mode="$MANIFEST_MODE"
  extra="$MANIFEST_EXTRA"
  [[ -e "$ROOT/$src" ]] || fail "$label src 存在" "$src"
  [[ "$extra" != mirror || -d "$ROOT/$src" ]] || fail "$label mirror 仅用于目录" "$src"
  # 新增配置应能在 git add 前测试，但不能被忽略而在提交时遗漏。
  git -C "$ROOT" ls-files --cached --others --exclude-standard --error-unmatch -- "$src" >/dev/null 2>&1 ||
    fail "$label src 被 git 跟踪或为非忽略的新文件" "$src"
  [[ "$src" != archive/* ]] || fail "$label src 不在 archive/" "$src"
  # A trailing slash or ~/ versus an absolute HOME path denotes the same destination.
  dst_key="$(manifest_expand_dst "$dst")"
  while [[ "$dst_key" != / && "$dst_key" == */ ]]; do dst_key="${dst_key%/}"; done
  [[ -z "${destinations[$dst_key]+present}" ]] ||
    fail "$label dst 不重复" "$dst：${destinations[$dst_key]} 与 $src"
  destinations["$dst_key"]="$src"
  pass "$label：$src"
done < "$manifest"

# 活跃 systemd 配置必须进入部署清单，防止文件存在但恢复时遗漏。
if [[ -d "$ROOT/systemd/user" ]]; then
  while IFS= read -r -d '' file; do
    src="${file#"$ROOT/"}"
    awk -F '\t' -v src="$src" '$1 == src { found=1 } END { exit !found }' "$manifest" ||
      fail 'systemd 配置纳入 MANIFEST' "$src"
    pass "systemd 部署覆盖：$src"
  done < <(find "$ROOT/systemd/user" -type f -print0)
fi

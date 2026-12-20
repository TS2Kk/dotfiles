#!/usr/bin/env bash
set -euo pipefail
source "$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)/../lib/base-test.sh"

require_command grep
require_command git
patterns='-----BEGIN [A-Z ]*PRIVATE KEY-----|ghp_[A-Za-z0-9]{36}|github_pat_[A-Za-z0-9_]{20,}|xox[bpoa]-[A-Za-z0-9-]{10,}|sk-(ant|proj)-[A-Za-z0-9_-]{20,}|sk-[A-Za-z0-9]{32,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{35}|(^|[^0-9A-Za-z])[0-9]{8,10}:[A-Za-z0-9_-]{35}($|[^0-9A-Za-z_-])'
scan_file() {
  local file="$1" matches status
  # Print locations only, so a failing log does not disclose the secret itself.
  if matches=$(grep -InE -- "$patterns" "$file"); then
    lines=$(printf '%s\n' "$matches" | cut -d: -f1 | paste -sd, -)
    fail '仓库文件没有高特征密钥' "${file#"$ROOT"/}:$lines 命中密钥特征（内容不打印）"
  else
    status=$?
    [[ "$status" -eq 1 ]] || fail '密钥扫描可读取文件' "$file (grep exit $status)"
  fi
}
scanned=0
while IFS= read -r -d '' rel; do
  case "$rel" in archive/*) continue ;; esac
  [[ -f "$ROOT/$rel" ]] || continue
  scan_file "$ROOT/$rel"
  scanned=$((scanned+1))
done < <(git -C "$ROOT" ls-files -z --cached --others --exclude-standard)
[[ "$scanned" -gt 0 ]] || fail '密钥扫描覆盖仓库文件' '未扫描到任何文件'
pass "全仓库密钥扫描完成（共 $scanned 个文件）"

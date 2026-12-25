#!/usr/bin/env bash
# 按 MANIFEST.tsv 比对仓库与实机，只读，不改任何文件。
# 用法：tools/check-sync.sh [过滤关键字]
# 退出码 0 = 必查项一致；1 = 有差异、实机缺失或必查项无法比对。
set -u
REPO="$(cd "$(dirname "$(realpath "$0")")/.." && pwd)"
MANIFEST="$REPO/MANIFEST.tsv"
# shellcheck source=tools/lib/manifest.sh
source "$REPO/tools/lib/manifest.sh"
filter="${1:-}"

same=0; driftn=0; extran=0; diffn=0; missing=0; errors=0; state_errors=0

check_non_mirror_dir() {
  local src_dir="$1" dst_dir="$2"
  local rel_file extra_count=0 diff_count=0
  local diff_notes=()

  while IFS= read -r -d '' f; do
    rel_file="${f#"$src_dir/"}"
    case "$rel_file" in *__pycache__/*) continue ;; esac
    if [[ ! -e "$dst_dir/$rel_file" ]]; then
      diff_notes+=("Missing in live: $rel_file")
      diff_count=$((diff_count+1))
    elif ! cmp -s -- "$f" "$dst_dir/$rel_file"; then
      diff_notes+=("Files $f and $dst_dir/$rel_file differ")
      diff_count=$((diff_count+1))
    fi
  done < <(find "$src_dir" -type f -print0)

  while IFS= read -r -d '' f; do
    rel_file="${f#"$dst_dir/"}"
    case "$rel_file" in *__pycache__/*) continue ;; esac
    if [[ ! -e "$src_dir/$rel_file" ]]; then
      extra_count=$((extra_count+1))
    fi
  done < <(find "$dst_dir" -type f -print0)

  if [[ "$diff_count" -gt 0 ]]; then
    printf 'DIFF      %-48s -> %s\n' "$src" "$dst_dir"
    printf '            %s\n' "${diff_notes[@]:0:6}"
    diffn=$((diffn+1))
  elif [[ "$extra_count" -gt 0 ]]; then
    printf 'extra     %-48s -> %s (仓库文件一致，实机额外 %s 个文件)\n' "$src" "$dst_dir" "$extra_count"
    extran=$((extran+1))
    same=$((same+1))
  else
    printf 'same      %-48s (%s 文件)\n' "$src" "$(find "$src_dir" -type f ! -path '*/__pycache__/*' | wc -l)"
    same=$((same+1))
  fi
}

while IFS= read -r line || [[ -n "$line" ]]; do
  parse_rc=0
  manifest_parse_line "$line" || parse_rc=$?
  if [[ "$parse_rc" -eq 2 ]]; then continue; fi
  if [[ "$parse_rc" -ne 0 ]]; then
    printf 'INVALID   %s\n' "$MANIFEST_ERR" >&2
    diffn=$((diffn+1))
    continue
  fi
  src="$MANIFEST_SRC"
  dst="$MANIFEST_DST"
  extra="$MANIFEST_EXTRA"
  cls="${extra:-config}"
  [ -n "$filter" ] && case "$src" in *"$filter"*) ;; *) continue ;; esac
  dst_exp="$(manifest_expand_dst "$dst")"

  if [[ ! -e "$dst_exp" && ! -L "$dst_exp" ]]; then
    printf 'MISSING   %-48s -> %s\n' "$src" "$dst_exp"
    missing=$((missing+1))
    continue
  fi
  if [[ -L "$dst_exp" && ! -e "$dst_exp" ]]; then
    if [[ "$cls" == state ]]; then
      printf 'drift     %-48s -> %s (悬空符号链接；运行时状态，不计失败)\n' "$src" "$dst_exp"
      driftn=$((driftn+1))
    else
      printf 'MISSING   %-48s -> %s (悬空符号链接)\n' "$src" "$dst_exp"
      missing=$((missing+1))
    fi
    continue
  fi

  if [ -d "$REPO/$src" ]; then
    if [[ "$cls" == mirror ]]; then
      if diff -rq -x '__pycache__' "$REPO/$src" "$dst_exp" >/dev/null 2>&1; then
        printf 'same      %-48s (%s 文件)\n' "$src" "$(find "$REPO/$src" -type f ! -path '*/__pycache__/*' | wc -l)"
        same=$((same+1))
      else
        printf 'DIFF      %-48s -> %s\n' "$src" "$dst_exp"
        diff -rq -x '__pycache__' "$REPO/$src" "$dst_exp" 2>&1 | sed 's/^/            /' | head -6
        diffn=$((diffn+1))
      fi
    else
      check_non_mirror_dir "$REPO/${src%/}" "${dst_exp%/}"
    fi
  else
    cmp_rc=0
    cmp -s -- "$REPO/$src" "$dst_exp" || cmp_rc=$?
    if (( cmp_rc > 1 )); then
      if [[ "$cls" == state ]]; then
        printf 'UNCHECKED %-48s -> %s (无法比对；运行时状态，不计失败)\n' "$src" "$dst_exp"
        state_errors=$((state_errors+1))
      else
        printf 'ERROR     %-48s -> %s (无法比对，请检查读取权限和文件类型)\n' "$src" "$dst_exp"
        errors=$((errors+1))
      fi
    elif (( cmp_rc == 0 )); then
      printf 'same      %-48s\n' "$src"
      same=$((same+1))
    elif [ "$cls" = "state" ]; then
      printf 'drift     %-48s -> %s (%s 行差异；运行时状态，不计失败)\n' "$src" "$dst_exp" "$(diff "$REPO/$src" "$dst_exp" | grep -c '^[<>]')"
      driftn=$((driftn+1))
    else
      printf 'DIFF      %-48s -> %s (%s 行差异)\n' "$src" "$dst_exp" "$(diff "$REPO/$src" "$dst_exp" | grep -c '^[<>]')"
      diffn=$((diffn+1))
    fi
  fi
done < "$MANIFEST"

echo
# 桌面维护页按固定格式解析最后一行，额外诊断单列。
if (( errors || state_errors )); then
  echo "无法比对 $errors / 状态未核验 $state_errors"
fi
echo "一致 $same / 状态漂移 $driftn / 实机额外 $extran / 有差异 $diffn / 实机缺失 $missing"
[ "$diffn" -eq 0 ] && [ "$missing" -eq 0 ] && [ "$errors" -eq 0 ] || exit 1

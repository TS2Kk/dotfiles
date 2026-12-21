# 清理退役的 pi-permission-classifier 配置文件（已由内置 Codex Guardian 扩展全面替代）。
# 只删除与仓库退役版本 SHA-256 一致的普通文件；用户修改或符号链接保留并打印提示。
retired_manifest_entries=(
  'pi/extensions/pi-permission-classifier/config.json'
  'pi-telegram/extensions/pi-permission-classifier/config.json'
)

if [[ -z "${MYCONFIG_REPO:-}" || ! -f "$MYCONFIG_REPO/MANIFEST.tsv" ]]; then
  echo "找不到仓库的 MANIFEST.tsv（MYCONFIG_REPO=${MYCONFIG_REPO:-未设置}）；请先更新仓库。" >&2
  exit 1
fi
manifest="$MYCONFIG_REPO/MANIFEST.tsv"
for entry in "${retired_manifest_entries[@]}"; do
  if awk -F '\t' -v src="$entry" '$1 == src { found = 1 } END { exit !found }' "$manifest"; then
    echo "MANIFEST.tsv 仍包含退役条目 $entry；请先更新并运行 install.sh --apply，再执行本迁移。" >&2
    exit 1
  fi
done

prune_regular() {
  local path="$1"
  shift
  local checksum actual expected matched=0
  if [[ ! -e "$path" && ! -L "$path" ]]; then
    echo "已不存在：$path"
    return 0
  fi
  if [[ ! -f "$path" || -L "$path" ]]; then
    echo "不是普通文件或为符号链接，保留不动：$path"
    return 0
  fi
  if ! checksum=$(sha256sum -- "$path"); then
    echo "无法计算哈希，保留不动：$path"
    return 0
  fi
  actual="${checksum%% *}"
  for expected in "$@"; do
    if [[ "$actual" == "$expected" ]]; then
      matched=1
      break
    fi
  done
  if [[ "$matched" -eq 1 ]]; then
    rm -- "$path"
    echo "已清理退役配置：$path"
  else
    echo "内容不匹配，保留不动：$path"
  fi
}

prune_regular "$HOME/.pi/agent/extensions/pi-permission-classifier/config.json" \
  'd172130dbfa2b509881a41c15dbf0cd0bc1fd2a77e892ae44d8448038193aab0'
prune_regular "$HOME/.pi/telegram/extensions/pi-permission-classifier/config.json" \
  '604d3fa8a34726fa0f6f4eeb204ac87408c3253af674a01879a60aa749586d29'

for dir in \
  "$HOME/.pi/agent/extensions/pi-permission-classifier" \
  "$HOME/.pi/telegram/extensions/pi-permission-classifier"; do
  if [[ -d "$dir" && ! -L "$dir" ]]; then
    rmdir --ignore-fail-on-non-empty -- "$dir" 2>/dev/null || true
  fi
done

cat <<'EOF'

退役的 pi-permission-classifier 配置清理完成。
如本机 ~/.pi/agent/settings.json 或 ~/.pi/telegram/settings.json（运行时 state 文件）仍残留
"npm:pi-permission-classifier@0.7.2"，可手动移除或执行 install.sh --apply --restore-state，
随后在 Pi 内运行 /reload（并按需重启 systemctl --user restart pi-telegram.service）。
EOF

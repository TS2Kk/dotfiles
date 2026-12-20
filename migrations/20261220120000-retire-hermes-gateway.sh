# Phase 4：清理退役的 Hermes gateway systemd 用户单元与 drop-in 配置。
# 只删除与归档版本 SHA-256 一致的普通文件；用户修改和符号链接保留并打印人工处理提示。
retired_manifest_entries=(
  'systemd/user/hermes-gateway.service'
  'systemd/user/hermes-gateway.service.d/launch.conf'
  'systemd/user/hermes-gateway.service.d/proxy.conf'
  'systemd/user/hermes-gateway.service.d/computer-use-wayland.conf'
  'systemd/user/hermes-gateway.service.d/override.conf'
)

if [[ -z "${MYCONFIG_REPO:-}" || ! -f "$MYCONFIG_REPO/MANIFEST.tsv" ]]; then
  echo "找不到 Phase 4 仓库的 MANIFEST.tsv（MYCONFIG_REPO=${MYCONFIG_REPO:-未设置}）；请先更新仓库。" >&2
  exit 1
fi
manifest="$MYCONFIG_REPO/MANIFEST.tsv"
for entry in "${retired_manifest_entries[@]}"; do
  if awk -F '\t' -v src="$entry" '$1 == src { found = 1 } END { exit !found }' "$manifest"; then
    echo "MANIFEST.tsv 仍包含退役条目 $entry；请先更新到 Phase 4 并运行 install.sh --apply，再执行本迁移。" >&2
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

prune_regular "$HOME/.config/systemd/user/hermes-gateway.service" \
  'af8ed0be5a164fa107031435133807f702fb05a1e52de3672b03ae47573639d8'
prune_regular "$HOME/.config/systemd/user/hermes-gateway.service.d/computer-use-wayland.conf" \
  '628f850a2aab5391fe3ec03b08ad208cd42bad7a7f6d0b9137d8b043d809a0b1'
prune_regular "$HOME/.config/systemd/user/hermes-gateway.service.d/launch.conf" \
  '39a6b6caefa12d76391b507a587261f37980bc84618d9bf61746a1395b320f2f'
prune_regular "$HOME/.config/systemd/user/hermes-gateway.service.d/override.conf" \
  '37fd70d1d8b2535c75f390903ad55bf5b38043e5e1e7d92004fcf12f2a383f7b'
prune_regular "$HOME/.config/systemd/user/hermes-gateway.service.d/proxy.conf" \
  '006d245f7d6be4465abc14587fab256166ee608506b4ac27b370ebe1f3a4e05e'

dropin_dir="$HOME/.config/systemd/user/hermes-gateway.service.d"
if [[ -d "$dropin_dir" && ! -L "$dropin_dir" ]]; then
  rmdir --ignore-fail-on-non-empty -- "$dropin_dir" 2>/dev/null || true
fi

cat <<'EOF'

文件清理完成。以下步骤需要手动执行（本迁移不会调用 systemctl 或 sudo）：
  1) systemctl --user disable --now hermes-gateway.service
  2) systemctl --user daemon-reload
  3) systemctl --user enable --now pi-telegram.service
EOF

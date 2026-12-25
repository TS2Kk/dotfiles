# 封存退役的 Pi Telegram 远程入口（systemd 用户单元、守护启动器与托管配置）。
# 只删除与归档版本 SHA-256 一致的普通文件；用户修改、运行态数据（telegram.json/sessions 等）与符号链接保留不动。
retired_manifest_entries=(
  'pi-telegram/AGENTS.md'
  'pi-telegram/settings.json'
  'pi-telegram/extensions/pi-permission-system/config.json'
  'pi-telegram/codex-guardian.policy.json'
  'pi-telegram/codex-guardian.json'
  'local/bin/pi-telegram-daemon'
  'systemd/user/pi-telegram.service'
  'systemd/user/pi-telegram.service.d/proxy.conf'
  'systemd/user/pi-telegram.service.d/override.conf'
)

if [[ -z "${MYCONFIG_REPO:-}" || ! -f "$MYCONFIG_REPO/MANIFEST.tsv" ]]; then
  echo "找不到仓库的 MANIFEST.tsv（MYCONFIG_REPO=${MYCONFIG_REPO:-未设置}）；请先更新仓库。" >&2
  exit 1
fi
manifest="$MYCONFIG_REPO/MANIFEST.tsv"
for entry in "${retired_manifest_entries[@]}"; do
  if awk -F '\t' -v src="$entry" '$1 == src { found = 1 } END { exit !found }' "$manifest"; then
    echo "MANIFEST.tsv 仍包含退役条目 $entry；请先更新仓库并运行 install.sh --apply，再执行本迁移。" >&2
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

prune_regular "$HOME/.config/systemd/user/pi-telegram.service" \
  '1826ddef2506e13e7bed24526cad459caac8425a73ca63b384020ebbf083e64e'
prune_regular "$HOME/.config/systemd/user/pi-telegram.service.d/proxy.conf" \
  '6a6580e0678826995d320425bfdd065cbcbe4a03254a8ff6b1bb40b4adcf98a9'
prune_regular "$HOME/.config/systemd/user/pi-telegram.service.d/override.conf" \
  '37fd70d1d8b2535c75f390903ad55bf5b38043e5e1e7d92004fcf12f2a383f7b'
prune_regular "$HOME/.local/bin/pi-telegram-daemon" \
  '9ea9ed629d4821f0394d62f08876ec847b19b0369e13250939a592388ed214a5'
prune_regular "$HOME/.pi/telegram/AGENTS.md" \
  'a0e39f1d2b932f2c8df03db7ec02469d86862cc321e2c56db605ffdf6ffb5784'
prune_regular "$HOME/.pi/telegram/settings.json" \
  '749edda837b79914b55fa8b01dd5308e03f2a9acdb622a4f205005453388d80c'
prune_regular "$HOME/.pi/telegram/extensions/pi-permission-system/config.json" \
  '49dbbd8229d39a18e989ed862f44d9b8cdc3a6f70c1c838a0ca5fa23b1ce62c6'
prune_regular "$HOME/.pi/telegram/extensions/.codex-guardian-managed" \
  '18eabcf0607c5325bff8692ea6eca9f01e4c8b559eb6676c581cde8e6536a984'
prune_regular "$HOME/.pi/telegram/codex-guardian.policy.json" \
  '8e93f7b92f0953fd674a3e0daa399a079daef1ef896db61e7d87535834075500'
prune_regular "$HOME/.pi/telegram/codex-guardian.json" \
  '0eba9f880649c9196746c20fa9443f59e46d8c26e9cfea0ec0e253037b925999'

for dir in \
  "$HOME/.config/systemd/user/pi-telegram.service.d" \
  "$HOME/.pi/telegram/extensions/pi-permission-system" \
  "$HOME/.pi/telegram/extensions" \
  "$HOME/.pi/telegram"; do
  if [[ -d "$dir" && ! -L "$dir" ]]; then
    rmdir --ignore-fail-on-non-empty -- "$dir" 2>/dev/null || true
  fi
done

cat <<'EOF'

文件清理完成。若本机曾启用过 pi-telegram.service，请手动执行（本迁移不会调用 systemctl）：
  1) systemctl --user disable --now pi-telegram.service
  2) systemctl --user daemon-reload
EOF

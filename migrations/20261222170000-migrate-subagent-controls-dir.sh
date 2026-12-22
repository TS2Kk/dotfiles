# 清理退役的单文件扩展 subagent-controls.ts（已升级为 subagent-controls/ 目录扩展，避免 Pi 重复加载）。
# 只删除与仓库退役版本 SHA-256 一致的普通文件；用户自定义修改或符号链接保留并打印提示。
retired_entry='pi/extensions/subagent-controls.ts'

if [[ -z "${MYCONFIG_REPO:-}" || ! -f "$MYCONFIG_REPO/MANIFEST.tsv" ]]; then
  echo "找不到仓库的 MANIFEST.tsv（MYCONFIG_REPO=${MYCONFIG_REPO:-未设置}）；请先更新仓库。" >&2
  exit 1
fi
if awk -F '\t' -v src="$retired_entry" '$1 == src { found = 1 } END { exit !found }' "$MYCONFIG_REPO/MANIFEST.tsv"; then
  echo "MANIFEST.tsv 仍包含退役条目 $retired_entry；请先更新并运行 install.sh --apply，再执行本迁移。" >&2
  exit 1
fi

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
    echo "已清理退役单文件扩展：$path"
  else
    echo "内容不匹配，保留不动：$path"
  fi
}

prune_regular "$HOME/.pi/agent/extensions/subagent-controls.ts" \
  '8c44784a749bfdd9add350b085b58b2bc38addfa4a3e70142128371d005f908d'

echo "subagent-controls.ts 迁移清理完成；请在 Pi 内执行 /reload 使新版 subagent-controls/ 目录扩展生效。"

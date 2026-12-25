#!/usr/bin/env bash
# 按 MANIFEST.tsv 把仓库里的配置装回实机。
# 默认只打印计划；确认无误后加 --apply 才真正写入。
# root 权限的那些条目永远只打印 sudo 命令，不自己执行。
set -euo pipefail
# 从脚本的真实文件位置取目录；不经过 pwd 的命令替换，目录名末尾的
# 空格或换行不会被 shell 的命令替换规则吃掉（换行路径下面明确拒绝）。
REPO="$(realpath -- "$0")"
REPO="${REPO%/*}"
[ -n "$REPO" ] || REPO=/
MANIFEST="$REPO/MANIFEST.tsv"
APPLY=0
RESTORE_STATE=0
PI_ONLY=0
PI_UI=
for arg in "$@"; do
  case "$arg" in
    --apply) [[ "$APPLY" -eq 0 ]] || exit 2; APPLY=1 ;;
    --restore-state) [[ "$RESTORE_STATE" -eq 0 ]] || exit 2; RESTORE_STATE=1 ;;
    --pi) [[ "$PI_ONLY" -eq 0 ]] || exit 2; PI_ONLY=1 ;;
    --pi-ui=nvim-sidebar|--pi-ui=boxed-editor|--pi-ui=hermes-header|--pi-ui=turn-metrics)
      [[ -z "$PI_UI" ]] || exit 2
      PI_UI=${arg#*=} ;;
    *) echo '用法：install.sh [--apply] [--restore-state] [--pi] 或 install.sh [--apply] --pi-ui={nvim-sidebar,boxed-editor,hermes-header,turn-metrics}' >&2; exit 2 ;;
  esac
done

[ -f "$MANIFEST" ] || { echo "找不到 $MANIFEST"; exit 1; }
# shellcheck source=tools/lib/manifest.sh
source "$REPO/tools/lib/manifest.sh"

# 安装记录是单行 repo=路径。换行路径无法往返，必须在复制文件前拒绝，
# 避免装机返回成功却留下已装命令读不了的记录。
case "$REPO" in
  *$'\n'*)
    printf '无法记录 dotfiles 工作区：检出路径含换行：%q\n' "$REPO" >&2
    echo '单行安装记录不能保存换行路径；请把仓库移到不含换行的路径后重试。' >&2
    exit 2
    ;;
esac

root_cmds=()
state_policy_drifts=()
count_user=0
count_root=0
greetd_changed=0

install_file_atomic() {
  local src_path="$1"
  local dst_path="$2"
  local rel_src="$3"
  local dst_dir dst_base tmp_dst rc src_mode dst_mode

  # 目标若是真实目录，直接报错，不往目录里写也不覆盖目录。
  if [[ -d "$dst_path" && ! -L "$dst_path" ]]; then
    printf '目标路径是目录，拒绝覆盖文件：%s -> %s\n' "$rel_src" "$dst_path" >&2
    return 1
  fi

  # 仅对普通文件比较内容与权限：完全一致时跳过写入，避免无意义触发
  # Hyprland / Kitty / Alacritty 等配置热重载。
  if [[ ! -L "$src_path" && ! -L "$dst_path" && -f "$dst_path" ]] && cmp -s -- "$src_path" "$dst_path"; then
    src_mode=$(stat -c '%a' -- "$src_path")
    dst_mode=$(stat -c '%a' -- "$dst_path")
    if [[ "$src_mode" == "$dst_mode" ]]; then
      echo "same  $rel_src  ->  $dst_path"
      return 0
    fi
  fi

  dst_dir=$(dirname -- "$dst_path")
  dst_base=$(basename -- "$dst_path")
  # 同目录暂存再 mv -fT 原子 rename，避免监听进程读到原地截断的半截文件。
  tmp_dst=$(mktemp "$dst_dir/.${dst_base}.install.XXXXXX") || return $?
  rc=0
  cp -aT -- "$src_path" "$tmp_dst" || rc=$?
  if [[ "$rc" -ne 0 ]]; then
    rm -f -- "$tmp_dst" || true
    return "$rc"
  fi
  mv -fT -- "$tmp_dst" "$dst_path" || rc=$?
  if [[ "$rc" -ne 0 ]]; then
    rm -f -- "$tmp_dst" || true
    return "$rc"
  fi
  echo "copy  $rel_src  ->  $dst_path"
}

# 独立终端入口，只更新一个已有 UI 文件，跳过全量安装和所有收尾操作。
if [[ -n "$PI_UI" ]]; then
  [[ $PI_ONLY == 0 && $RESTORE_STATE == 0 ]] || exit 2
  rel="pi/extensions/$PI_UI.ts"
  target="~/.pi/agent/extensions/$PI_UI.ts"
  matches=0
  while IFS= read -r line || [[ -n "$line" ]]; do
    [[ $line == "$rel"$'\t'* ]] || continue
    if ! manifest_parse_line "$line" || [[ $MANIFEST_DST != "$target" || $MANIFEST_MODE != user || -n $MANIFEST_EXTRA ]]; then
      echo 'UI 清单映射不符合预期' >&2
      exit 1
    fi
    ((matches+=1))
  done < "$MANIFEST"
  [[ $matches == 1 ]] || { echo 'UI 清单条目缺失或重复' >&2; exit 1; }
  src="$REPO/$rel"
  dst=$(manifest_expand_dst "$target")
  check_ui_files() {
    local file
    for file in "$src" "$dst"; do
      [[ -f $file && $(realpath -e -- "$file") == "$file" ]] || {
        echo '仅支持已有普通文件，拒绝符号链接或重定向目录' >&2
        return 1
      }
    done
  }
  check_ui_files
  snapshot=$(mktemp -d)
  trap 'rm -rf -- "$snapshot"' EXIT
  cp -- "$src" "$snapshot/new"
  cp -- "$dst" "$snapshot/old"
  chmod 644 "$snapshot/new"
  if cmp -s "$snapshot/old" "$snapshot/new"; then
    echo "same  $rel"
    exit 0
  fi
  # 审阅内容必须能安全、完整地显示在终端上。
  python3 - "$snapshot/old" "$snapshot/new" <<'PY'
from pathlib import Path
import sys, unicodedata
for path in sys.argv[1:]:
    text = Path(path).read_bytes().decode('utf-8')
    if any(c not in '\n\t' and unicodedata.category(c) in ('Cc', 'Cf') for c in text):
        sys.exit('文件含控制字符或隐藏格式字符，取消终端预览')
PY
  rc=0
  diff -u --label "$target" --label "$rel" "$snapshot/old" "$snapshot/new" || rc=$?
  [[ $rc == 1 ]] || exit 1
  [[ $APPLY == 1 ]] || exit 0
  [[ -t 0 && -t 1 ]] || { echo '请在个人终端查看差异并确认' >&2; exit 1; }
  read -r -p "仅更新 $target (0644)，输入 $PI_UI 确认：" answer
  [[ $answer == "$PI_UI" ]] || { echo '已取消' >&2; exit 1; }
  check_ui_files
  if ! cmp -s "$snapshot/old" "$dst" || ! cmp -s "$snapshot/new" "$src"; then
    echo '确认期间文件已变化，请重新查看差异' >&2
    exit 1
  fi
  install_file_atomic "$snapshot/new" "$dst" "$rel"
  cmp -s "$snapshot/new" "$dst" || { echo '部署校验失败' >&2; exit 1; }
  echo '校验通过，请重启 Pi。'
  exit 0
fi

while IFS= read -r line || [[ -n "$line" ]]; do
  parse_rc=0
  manifest_parse_line "$line" || parse_rc=$?
  if [[ "$parse_rc" -eq 2 ]]; then continue; fi
  if [[ "$parse_rc" -ne 0 ]]; then
    printf '无效 MANIFEST 条目：%s\n' "$MANIFEST_ERR" >&2
    exit 1
  fi
  src="$MANIFEST_SRC"
  dst="$MANIFEST_DST"
  mode="$MANIFEST_MODE"
  desc="$MANIFEST_DESC"
  extra="$MANIFEST_EXTRA"
  if [[ "$PI_ONLY" -eq 1 ]]; then
    case "$src" in
      pi/*|shared/skills/*|rpiv-todo/config.json|tools/pi-compaction.py) ;;
      *) continue ;;
    esac
  fi
  if [[ ! -e "$REPO/$src" ]]; then
    printf '无效 MANIFEST 条目（源文件不存在）：%s\n' "$src" >&2
    exit 1
  fi
  if [[ "$extra" == mirror && ! -d "$REPO/$src" ]]; then
    printf '无效 MANIFEST 条目（mirror 仅适用于目录）：%s\n' "$src" >&2
    exit 1
  fi
  dst_exp="$(manifest_expand_dst "$dst")"
  if [[ "$extra" == mirror ]]; then
    dst_norm="${dst_exp%/}"
    case "$dst_norm" in
      ""|"/"|"$HOME"|"$HOME/.config"|"$HOME/.local"|"$HOME/.local/share"|"$HOME/.local/state"|"$HOME/.pi"|"$HOME/.pi/agent")
        printf '拒绝危险的 mirror 目标路径：%s -> %s\n' "$src" "$dst_exp" >&2
        exit 1
        ;;
    esac
  fi
  # 状态快照只初始化缺失文件；明确恢复时才覆盖已有 GUI / 输入法选择。
  if [[ "${extra:-}" == state && "$RESTORE_STATE" -eq 0 && ( -e "$dst_exp" || -L "$dst_exp" ) ]]; then
    echo "保留  $src  ->  $dst_exp（已有运行状态）"
    case "$src" in
      pi/agents/*.md|pi/settings.json)
        if [[ -f "$dst_exp" ]] && ! cmp -s -- "$REPO/$src" "$dst_exp"; then
          state_policy_drifts+=("$src -> $dst_exp")
        fi
        ;;
    esac
    continue
  fi
  if [ "$mode" = "root" ]; then
    count_root=$((count_root+1))
    if [ -d "$REPO/$src" ]; then
      printf -v command_line 'sudo cp -a -- %q %q' "$REPO/$src/." "$dst/"
      root_cmds+=("$command_line")
    else
      install_mode=644
      [[ ! -x "$REPO/$src" ]] || install_mode=755
      printf -v command_line 'sudo install -Dm%s -- %q %q' "$install_mode" "$REPO/$src" "$dst"
      root_cmds+=("$command_line")
      # /etc/greetd 或 /etc/pam.d/greetd 这次要动的话，下面得配一句警告
      case "$dst" in
        /etc/greetd/*|/etc/pam.d/greetd)
          cmp -s "$REPO/$src" "$dst_exp" 2>/dev/null || greetd_changed=1
          ;;
      esac
    fi
    continue
  fi
  count_user=$((count_user+1))
  if [ "$APPLY" -eq 1 ]; then
    mkdir -p "$(dirname "$dst_exp")"
    if [ -d "$REPO/$src" ]; then
      mkdir -p "$dst_exp"
      if command -v rsync >/dev/null 2>&1; then
        if [[ "$extra" == mirror ]]; then
          rsync -a --delete --exclude '__pycache__' -- "$REPO/$src/" "$dst_exp/"
          echo "sync  $src  ->  $dst_exp/ (mirror)"
        else
          rsync -a --exclude '__pycache__' -- "$REPO/$src/" "$dst_exp/"
          echo "sync  $src  ->  $dst_exp/"
        fi
      else
        if [[ "$extra" == mirror ]]; then
          # 无 rsync 时对 mirror 目录按原路径清理旧文件再复制，保持语义一致
          find "$dst_exp" -mindepth 1 -maxdepth 1 -exec rm -rf -- {} +
        fi
        cp -a "$REPO/$src/." "$dst_exp/"
        echo "copy  $src  ->  $dst_exp/"
      fi
    else
      install_file_atomic "$REPO/$src" "$dst_exp" "$src"
    fi
  else
    echo "计划  $src  ->  $dst_exp"
  fi
done < "$MANIFEST"

echo
echo "user 条目 $count_user 个，root 条目 $count_root 个。"

if [[ "${#state_policy_drifts[@]}" -gt 0 ]]; then
  echo
  echo "提示：以下受保护的 state 策略/角色文件与仓库模板存在差异（未自动覆盖）："
  for item in "${state_policy_drifts[@]}"; do
    echo "  - $item"
  done
  echo "请用 diff -u 核对并按需定向合并，或确认后运行 install.sh --apply --restore-state。"
fi

if [[ "$PI_ONLY" -eq 1 ]]; then
  if [[ "$APPLY" -eq 1 ]]; then
    echo
    if ! python3 -B "$REPO/tools/pi-compaction.py" --agent-dir "$HOME/.pi/agent" --apply; then
      echo "Pi 文件已同步，但压缩阈值刷新失败；检查上面的错误后重试 $0 --apply --pi。" >&2
      exit 1
    fi
  fi
  exit 0
fi

# 首次安装只补齐缺失的 MIME 键；已有用户选择和其他 MIME 组保持原样。
mime_helper="$REPO/local/bin/mycfg-desktop"
mime_lib="$REPO/local/lib/mycfg-desktop/integration.py"
if [[ -f "$mime_helper" && -f "$mime_lib" ]]; then
  echo
  mime_args=(mime-defaults --plain)
  [[ "$APPLY" -eq 1 ]] && mime_args+=(--apply)
  if ! python3 -B "$mime_helper" "${mime_args[@]}" 2>&1; then
    echo 'MIME 默认应用未补齐：装好 xdg-utils 后重跑 install.sh --apply，或用 mycfg-desktop mime-status 核对。' >&2
  fi
fi

# 已安装命令和 Noctalia 面板据此定位本次 checkout。只写一行，同目录临时
# 文件再 rename，原子替换；MYCONFIG_REPO 可用于单次显式覆盖。
if [ "$APPLY" -eq 1 ]; then
  state_dir="${XDG_STATE_HOME:-$HOME/.local/state}/my_config"
  record="$state_dir/repo"
  # -T：目标是目录时失败，而不是把临时文件移动进去；指向目录的符号链接
  # 同样不会被跟随。成功时 rename 原子替换普通记录文件。
  if mkdir -p -- "$state_dir" && staged=$(mktemp "$state_dir/.repo.XXXXXX") &&
     printf 'repo=%s\n' "$REPO" > "$staged" && chmod 600 -- "$staged" && mv -fT -- "$staged" "$record"; then
    echo "绑定  $REPO  ->  $record"
  else
    if [ -n "${staged:-}" ]; then rm -f -- "$staged" || true; fi
    echo "无法写入 dotfiles 工作区记录：$record" >&2
    echo "记录必须是普通文件；若该路径是目录或链接，请先备份并移走后重试。" >&2
    echo "也可在命令环境中设置 MYCONFIG_REPO=$REPO（安装记录仍需修复）。" >&2
    exit 1
  fi
fi

if [ "$count_root" -gt 0 ]; then
  echo
  echo "===== root 条目（自己跑，需要 sudo） ====="
  for c in "${root_cmds[@]}"; do echo "$c"; done
  echo "sudo udevadm control --reload-rules && sudo udevadm trigger --subsystem-match=leds"
  echo "sudo systemctl daemon-reload"
  echo "sudo systemctl enable --now keyd"
fi

if [ "$greetd_changed" -eq 1 ]; then
  echo
  echo "===== 这次动了 greetd 的文件，读这段 ====="
  echo "两个文件都不需要为生效去重启 greetd：/etc/pam.d/greetd 每次认证都重读，"
  echo "/etc/greetd/config.toml 下次 greetd 起来时读（下次开机即可）。"
  echo
  echo "千万别在图形会话里跑 systemctl restart greetd。greeter 会去抢 vt=1，"
  echo "把当前 Hyprland/uwsm 会话挤成 inactive：桌面消失但进程还在，"
  echo "重新登录会被已有会话挡住或直接失败。"
  echo "真要立刻生效：登出到登录界面之后再重启，或者干脆等下次开机。"
  echo
  echo "万一已经踩了：loginctl list-sessions  找到自己那个 seat0 会话号，"
  echo "  另一块 VT 上跑 loginctl activate <会话号>；同一块 VT 被 greeter 占着就先 sudo systemctl stop greetd。"
fi

echo
echo "===== 装完还要自己做的 ====="
"$REPO/tool/mycfg-post"
pending=$("$REPO/tool/mycfg-migrate" list || true)
pkgs=$("$REPO/tool/mycfg-pkgs" check --summary 2>/dev/null || true)
case "$pkgs" in
  *'缺 0'*|'') ;;
  *) echo; echo "$pkgs"; echo "装包命令：tool/mycfg-pkgs install" ;;
esac

if [ -n "$pending" ]; then
  printf '%s\n' "$pending"
  pending_count=0
  while IFS= read -r migration; do pending_count=$((pending_count+1)); done <<< "$pending"
  echo "migrations: $pending_count 条待办，跑 tool/mycfg-migrate run --apply"
fi

if [ "$APPLY" -eq 0 ]; then
  echo
  echo "以上只是计划。要落地：$0 --apply"
fi

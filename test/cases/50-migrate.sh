#!/usr/bin/env bash
set -euo pipefail
source "$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)/../lib/base-test.sh"

for cmd in mktemp grep; do require_command "$cmd"; done
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
repo="$tmp/repo with spaces"
mkdir -p "$repo/migrations"
state="$tmp/state"

cat > "$repo/migrations/001-ok.sh" <<'EOF'
echo ok1
EOF
cat > "$repo/migrations/002-fail.sh" <<'EOF'
echo fail
exit 1
EOF
cat > "$repo/migrations/003-ok.sh" <<'EOF'
echo ok3
EOF

run() { MYCONFIG_REPO="$repo" MYCONFIG_STATE_DIR="$state" HOME="$tmp/home" "$ROOT/tool/mycfg-migrate" "$@"; }

run list >/dev/null && pass 'list 有待办时 exit 0' || fail 'list 有待办时 exit 0'
assert_eq '001-ok.sh 002-fail.sh 003-ok.sh' "$(run list | paste -sd' ' -)" 'list 按文件名顺序列出待办'
run run >/dev/null
[[ ! -e $state ]] || fail 'run 默认 dry-run 不建状态目录'
pass 'run 默认 dry-run 不建状态目录'

if out=$(run run --apply); then
  fail '失败的迁移让 run --apply 退出非 0'
fi
pass '失败的迁移让 run --apply 退出非 0'
[[ -e "$state/001-ok.sh" ]] || fail '成功的迁移写入 marker'
pass '成功的迁移写入 marker'
[[ ! -e "$state/002-fail.sh" ]] || fail '失败的迁移不写 marker'
pass '失败的迁移不写 marker'
[[ ! -e "$state/003-ok.sh" ]] || fail '失败后不执行后续迁移'
pass '失败后不执行后续迁移'

rm -f "$repo/migrations/002-fail.sh"
printf 'sentinel\n' >> "$state/001-ok.sh"
run run --apply >/dev/null || fail '修掉失败项后能跑完'
pass '修掉失败项后能跑完'
[[ -e "$state/003-ok.sh" ]] || fail '补跑未完成的迁移'
pass '补跑未完成的迁移'
grep -q sentinel "$state/001-ok.sh" || fail '已完成迁移不会重跑'
pass '已完成迁移不会重跑'
status=0
run list >/dev/null || status=$?
assert_eq 3 "$status" '无待办时 list exit 3'

# A real command failure, rather than an explicit exit, must stop the child.
printf 'false\nprintf should-not-run\\n\n' > "$repo/migrations/004-command-fails.sh"
status=0
run run --apply > "$tmp/failure.log" 2>&1 || status=$?
assert_eq 1 "$status" '迁移命令失败会停止 runner'
[[ ! -e "$state/004-command-fails.sh" && ! -d "$state/.lock" ]] || fail '失败后不记 marker 且释放锁'
pass '失败后不记 marker 且释放锁'

# Marker publication failure must stop later migrations and remove the temp file.
rm -- "$repo/migrations/004-command-fails.sh"
mkdir -p "$tmp/bin"
printf '#!/usr/bin/env bash\nprintf partial\nexit 1\n' > "$tmp/bin/date"
chmod +x "$tmp/bin/date"
printf ':\n' > "$repo/migrations/004-marker.sh"
printf ':\n' > "$repo/migrations/005-later.sh"
status=0
PATH="$tmp/bin:$PATH" run run --apply >/dev/null 2>&1 || status=$?
assert_eq 1 "$status" 'marker 写入失败会停止 runner'
[[ ! -e "$state/004-marker.sh" && ! -e "$state/005-later.sh" && ! -d "$state/.lock" ]] || fail 'marker 失败不留完成记录或锁'
[[ -z "$(find "$state" -name '.marker.*' -print -quit)" ]] || fail 'marker 失败清理临时文件'
pass 'marker 失败不留完成记录、锁或临时文件'

rm -- "$repo/migrations/004-marker.sh" "$repo/migrations/005-later.sh"
cat > "$repo/migrations/006-concurrent.sh" <<'EOF'
printf 'run\n' >> "$MYCONFIG_REPO/executions"
touch "$MYCONFIG_REPO/entered"
while [[ ! -e "$MYCONFIG_REPO/release" ]]; do sleep 0.02; done
EOF
runner_pid=''
trap 'touch "$repo/release"; [[ -z "$runner_pid" ]] || wait "$runner_pid" || true; rm -rf "$tmp"' EXIT
run run --apply > "$tmp/first.log" 2>&1 &
runner_pid=$!
for ((i=0; i<200; i++)); do
  [[ ! -e "$repo/entered" ]] || break
  sleep 0.02
done
[[ -e "$repo/entered" ]] || fail '并发测试的首个 runner 已进入迁移'
status=0
run run --apply > "$tmp/second.log" 2>&1 || status=$?
touch "$repo/release"
wait "$runner_pid" || fail '首个 runner 成功'
runner_pid=''
assert_eq 1 "$status" '并发 runner 被锁拒绝'
assert_eq run "$(cat "$repo/executions")" '并发迁移只执行一次'
[[ -s "$state/006-concurrent.sh" && ! -d "$state/.lock" ]] || fail '并发完成后 marker 完整且释放锁'
pass '并发完成后 marker 完整且释放锁'

violations=0
for file in "$ROOT"/migrations/*.sh; do
  [[ "$(stat -c %a -- "$file")" == 644 ]] || { echo "权限不是 644：$file" >&2; violations=$((violations+1)); }
  head -n 1 -- "$file" | grep -q '^#!' && { echo "带了 shebang：$file" >&2; violations=$((violations+1)); }
done
[[ "$violations" -eq 0 ]] || fail '仓库里的迁移都是 0644 且无 shebang'
pass '仓库里的迁移都是 0644 且无 shebang'

xwayland_migration=20261130164000-prune-xwayland-display.sh
env_dir="$tmp/home/.config/environment.d"
legacy="$env_dir/xwayland-satellite.conf"
mkdir -p "$env_dir" "$tmp/xwayland-repo/migrations"
repo="$tmp/xwayland-repo"
cp -- "$ROOT/migrations/$xwayland_migration" "$repo/migrations/"
cat > "$tmp/retired-display.conf" <<'EOF'
# Let X11/AWT/Swing apps find xwayland-satellite under niri.
# Used by apps like HMCL that still need an X11 DISPLAY.
DISPLAY=:0
EOF

state="$tmp/xwayland-new"
run run --apply >/dev/null
[[ ! -e "$legacy" && -f "$state/$xwayland_migration" ]] || fail '新装没有旧 DISPLAY 配置'
pass '新装没有旧 DISPLAY 配置'

state="$tmp/xwayland-managed"
cp -- "$tmp/retired-display.conf" "$legacy"
run run --apply >/dev/null
[[ ! -e "$legacy" && -f "$state/$xwayland_migration" ]] || fail '升级只清理原样的旧 DISPLAY 配置'
pass '升级只清理原样的旧 DISPLAY 配置'

state="$tmp/xwayland-edited"
printf 'DISPLAY=:9\n' > "$legacy"
out=$(run run --apply)
assert_eq 'DISPLAY=:9' "$(cat "$legacy")" '保留用户编辑过的 DISPLAY 配置'
[[ "$out" == *保留* ]] || fail '报告保留了修改过的旧文件'
pass '报告保留了修改过的旧文件'

state="$tmp/xwayland-symlink"
ln -sf -- "$tmp/retired-display.conf" "$legacy"
run run --apply >/dev/null
[[ -L "$legacy" ]] || fail '即使内容一致也保留旧配置的符号链接'
pass '即使内容一致也保留旧配置的符号链接'

# Hyprland Phase 2: 清理退役的 mycfg-desktop Niri/kanshi 模块及旧字节码
desktop_migration=20261217164000-prune-mycfg-desktop-legacy.sh
desktop_repo="$tmp/desktop-migrate-repo"
desktop_home="$tmp/desktop-migrate-home"
desktop_lib="$desktop_home/.local/lib/mycfg-desktop"
mkdir -p "$desktop_repo/migrations" "$desktop_repo/local/lib" "$desktop_repo/tools/lib" \
         "$desktop_home/.local/bin" "$desktop_home/.local/lib"
cp -- "$ROOT/migrations/$desktop_migration" "$desktop_repo/migrations/"
cp -a -- "$ROOT/local/lib/mycfg-desktop" "$desktop_repo/local/lib/mycfg-desktop"
cp -- "$ROOT/tools/check-sync.sh" "$desktop_repo/tools/check-sync.sh"
cp -- "$ROOT/tools/lib/manifest.sh" "$desktop_repo/tools/lib/manifest.sh"
printf 'local/lib/mycfg-desktop/\t~/.local/lib/mycfg-desktop/\tuser\tdesktop lib\tmirror\n' > "$desktop_repo/MANIFEST.tsv"
cp -a -- "$ROOT/local/lib/mycfg-desktop" "$desktop_lib"
cp -- "$ROOT/local/bin/mycfg-desktop" "$desktop_home/.local/bin/mycfg-desktop"

run_desktop_migrate() {
  MYCONFIG_REPO="$desktop_repo" MYCONFIG_STATE_DIR="$state" HOME="$desktop_home" \
    "$ROOT/tool/mycfg-migrate" "$@"
}

if git -C "$ROOT" cat-file -e 82e07dce9348202fcfc14d5096fb5a2993f7f4d9:local/lib/mycfg-desktop/kanshi_config.py 2>/dev/null; then
  git -C "$ROOT" show 82e07dce9348202fcfc14d5096fb5a2993f7f4d9:local/lib/mycfg-desktop/kanshi_config.py > "$tmp/retired-kanshi.py"
  git -C "$ROOT" show 82e07dce9348202fcfc14d5096fb5a2993f7f4d9:local/lib/mycfg-desktop/layout.py > "$tmp/retired-layout.py"

  # 1. 未升级 CLI 前拒绝清理，避免破坏仍引用旧模块的已装命令
  state="$tmp/desktop-pre-upgrade"
  cp -- "$tmp/retired-kanshi.py" "$desktop_lib/kanshi_config.py"
  cp -- "$tmp/retired-layout.py" "$desktop_lib/layout.py"
  cp -- "$desktop_lib/display.py" "$tmp/new-display.py"
  printf 'from kanshi_config import KanshiConfig\n' > "$desktop_lib/display.py"
  status=0
  run_desktop_migrate run --apply >/dev/null 2>&1 || status=$?
  assert_eq 1 "$status" '未更新 mycfg-desktop 前拒绝清理退役模块'
  [[ -f "$desktop_lib/kanshi_config.py" && -f "$desktop_lib/layout.py" && ! -e "$state/$desktop_migration" ]] ||
    fail '前置检查拦截时保留旧模块且不写 marker'
  pass '前置检查拦截时保留旧模块且不写 marker'
  cp -- "$tmp/new-display.py" "$desktop_lib/display.py"

  # 2. 升级路径：清理退役模块与 __pycache__ 字节码，使 check-sync.sh 从 DIFF 变为一致
  mkdir -p "$desktop_lib/__pycache__"
  printf 'stale-pyc' > "$desktop_lib/__pycache__/kanshi_config.cpython-313.pyc"
  printf 'stale-pyc' > "$desktop_lib/__pycache__/layout.cpython-313.pyc"
  status=0
  HOME="$desktop_home" "$desktop_repo/tools/check-sync.sh" > "$tmp/sync-before.log" || status=$?
  assert_eq 1 "$status" '清理前 check-sync.sh 检测到退役模块导致 DIFF'
  grep -q '^DIFF .*local/lib/mycfg-desktop/' "$tmp/sync-before.log" ||
    fail '清理前 check-sync.sh 报告 local/lib/mycfg-desktop/ DIFF'
  pass '清理前 check-sync.sh 报告 local/lib/mycfg-desktop/ DIFF'

  state="$tmp/desktop-upgrade"
  run_desktop_migrate run --apply >/dev/null || fail '升级后清理退役模块成功'
  [[ ! -e "$desktop_lib/kanshi_config.py" && ! -e "$desktop_lib/layout.py" && ! -e "$desktop_lib/__pycache__" ]] ||
    fail '退役模块与空 __pycache__ 均已清理'
  [[ -f "$state/$desktop_migration" ]] || fail '清理完成后记录迁移 marker'
  HOME="$desktop_home" "$desktop_repo/tools/check-sync.sh" > "$tmp/sync-after.log" ||
    fail '清理后 check-sync.sh 通过且无 DIFF' "$(cat "$tmp/sync-after.log")"
  grep -q '^same .*local/lib/mycfg-desktop/' "$tmp/sync-after.log" ||
    fail '清理后 check-sync.sh 显示 local/lib/mycfg-desktop/ 一致'
  pass '升级清理退役模块与旧字节码后 check-sync.sh 恢复一致'

  # 3. 历史旧版 kanshi_config.py 哈希也受支持
  for old_rev in 443ee6bf6bb8c5416745206e5f744ed5c53f3f96 bee5115e7e3b93e10082e1f6c3fa55dde0ad951b; do
    git -C "$ROOT" show "$old_rev:local/lib/mycfg-desktop/kanshi_config.py" > "$desktop_lib/kanshi_config.py"
    state="$tmp/desktop-hist-$old_rev"
    run_desktop_migrate run --apply >/dev/null || fail "历史版本 $old_rev kanshi_config.py 可清理"
    [[ ! -e "$desktop_lib/kanshi_config.py" ]] || fail "已删除历史版本 $old_rev kanshi_config.py"
  done
  pass '支持清理全部历史提交版本的 kanshi_config.py'

  # 4. 幂等性：文件已不存在时重复直接执行与经 runner 执行均成功
  out=$(HOME="$desktop_home" MYCONFIG_REPO="$desktop_repo" bash -euo pipefail "$desktop_repo/migrations/$desktop_migration") ||
    fail '退役模块已不存在时直接重复执行幂等成功'
  [[ "$out" == *已不存在* ]] || fail '幂等执行打印已不存在说明' "$out"
  state="$tmp/desktop-idempotent"
  run_desktop_migrate run --apply >/dev/null || fail '无旧文件时 runner 幂等执行成功'
  run_desktop_migrate run --apply >/dev/null || fail '已记录 marker 时再次运行 runner 成功'
  pass '退役模块清理迁移满足幂等性'

  # 5. 安全路径：用户修改过的文件、对应字节码以及指向退役内容的符号链接均保留不动
  printf '# user customized kanshi_config\n' > "$desktop_lib/kanshi_config.py"
  printf '# user customized layout\n' > "$desktop_lib/layout.py"
  mkdir -p "$desktop_lib/__pycache__"
  printf 'keep-pyc' > "$desktop_lib/__pycache__/kanshi_config.cpython-313.pyc"
  state="$tmp/desktop-edited"
  out=$(run_desktop_migrate run --apply) || fail '用户修改过的模块触发安全保留并正常退出'
  assert_eq '# user customized kanshi_config' "$(cat "$desktop_lib/kanshi_config.py")" '保留用户修改的 kanshi_config.py'
  assert_eq '# user customized layout' "$(cat "$desktop_lib/layout.py")" '保留用户修改的 layout.py'
  [[ -f "$desktop_lib/__pycache__/kanshi_config.cpython-313.pyc" ]] || fail '源模块保留时不删其字节码'
  [[ "$out" == *保留不动* ]] || fail '输出保留不动提示' "$out"
  pass '用户修改的模块和对应字节码均完整保留'

  rm -f -- "$desktop_lib/kanshi_config.py" "$desktop_lib/layout.py" "$desktop_lib/__pycache__/kanshi_config.cpython-313.pyc"
  rmdir -- "$desktop_lib/__pycache__"
  ln -s -- "$tmp/retired-kanshi.py" "$desktop_lib/kanshi_config.py"
  ln -s -- "$tmp/retired-layout.py" "$desktop_lib/layout.py"
  state="$tmp/desktop-symlink"
  run_desktop_migrate run --apply >/dev/null
  [[ -L "$desktop_lib/kanshi_config.py" && -L "$desktop_lib/layout.py" ]] ||
    fail '即使内容一致也保留退役模块的符号链接'
  pass '即使内容一致也保留退役模块的符号链接'
else
  fail 'git 历史缺少 82e07dc 退役模块快照，无法验证退役迁移哈希'
fi

# Phase 3: 清理退役的 Niri/kanshi 配置、Portal 路由、systemd wants 链接与截图脚本
retire_migration=20261217230000-retire-niri-kanshi.sh
retire_repo="$tmp/retire-repo"
mkdir -p "$retire_repo/migrations"
cp -- "$ROOT/migrations/$retire_migration" "$retire_repo/migrations/"

seed_retired_home() {
  local home="$1"
  mkdir -p "$home/.config/niri" "$home/.config/kanshi" "$home/.config/xdg-desktop-portal" \
           "$home/.config/systemd/user/kanshi.service.d" \
           "$home/.config/systemd/user/niri-screenshare.service.d" \
           "$home/.config/systemd/user/graphical-session.target.wants" \
           "$home/.local/bin"
  cp -- "$ROOT/archive/niri-kanshi/niri/config.kdl" "$home/.config/niri/config.kdl"
  cp -- "$ROOT/archive/niri-kanshi/niri/mycfg-layout.kdl" "$home/.config/niri/mycfg-layout.kdl"
  cp -- "$ROOT/archive/niri-kanshi/niri/noctalia.kdl" "$home/.config/niri/noctalia.kdl"
  cp -- "$ROOT/archive/niri-kanshi/kanshi/config" "$home/.config/kanshi/config"
  cp -- "$ROOT/archive/niri-kanshi/xdg-desktop-portal/niri-portals.conf" "$home/.config/xdg-desktop-portal/niri-portals.conf"
  printf '[preferred]\norg.freedesktop.impl.portal.ScreenCast=niri\n' > "$home/.config/xdg-desktop-portal/portals.conf"
  cp -- "$ROOT/archive/niri-kanshi/systemd/user/kanshi.service" "$home/.config/systemd/user/kanshi.service"
  cp -- "$ROOT/archive/niri-kanshi/systemd/user/kanshi.service.d/10-not-hyprland.conf" "$home/.config/systemd/user/kanshi.service.d/10-not-hyprland.conf"
  cp -- "$ROOT/archive/niri-kanshi/systemd/user/niri-screenshare.service.d/10-mycfg-no-portal-config.conf" "$home/.config/systemd/user/niri-screenshare.service.d/10-mycfg-no-portal-config.conf"
  cp -- "$ROOT/archive/niri-kanshi/local/bin/screenshot-annotate" "$home/.local/bin/screenshot-annotate"
  ln -s -- "$home/.config/systemd/user/kanshi.service" "$home/.config/systemd/user/graphical-session.target.wants/kanshi.service"
}

# 1. 前置保护：MANIFEST.tsv 仍列退役条目时拒绝执行，不删除文件也不写 marker
retire_home="$tmp/retire-preflight-home"
seed_retired_home "$retire_home"
printf 'niri/config.kdl\t~/.config/niri/config.kdl\tuser\tfixture\n' > "$retire_repo/MANIFEST.tsv"
retire_state="$tmp/retire-preflight-state"
status=0
HOME="$retire_home" MYCONFIG_REPO="$retire_repo" MYCONFIG_STATE_DIR="$retire_state" \
  "$ROOT/tool/mycfg-migrate" run --apply > "$tmp/retire-preflight.log" 2>&1 || status=$?
assert_eq 1 "$status" 'MANIFEST 仍列退役条目时迁移 exit 1'
grep -Fq 'niri/config.kdl' "$tmp/retire-preflight.log" || fail '前置保护提示仍列出的退役条目'
[[ ! -e "$retire_state/$retire_migration" && -f "$retire_home/.config/niri/config.kdl" ]] ||
  fail '前置保护失败不写 marker 且不删除文件'
pass '前置保护拦截时保留文件且不写 marker'

printf 'kanshi/config\t~/.config/kanshi/config\tuser\tfixture\n' > "$retire_repo/MANIFEST.tsv"
rm -- "$retire_home/.config/niri/config.kdl"
status=0
HOME="$retire_home" MYCONFIG_REPO="$retire_repo" MYCONFIG_STATE_DIR="$retire_state" \
  "$ROOT/tool/mycfg-migrate" run --apply > "$tmp/retire-preflight-other.log" 2>&1 || status=$?
assert_eq 1 "$status" 'MANIFEST 仍列其他退役条目时同样拒绝执行'
grep -Fq 'kanshi/config' "$tmp/retire-preflight-other.log" || fail '前置保护提示其他退役条目'
pass '前置保护检查全部退役条目'

printf 'hypr/hyprland.lua\t~/.config/hypr/hyprland.lua\tuser\tfixture\n' > "$retire_repo/MANIFEST.tsv"

run_retire() {
  local home="$1" state_dir="$2" action="$3"
  HOME="$home" MYCONFIG_REPO="$retire_repo" MYCONFIG_STATE_DIR="$state_dir" \
    "$ROOT/tool/mycfg-migrate" "$action" --apply
}

retire_stub_dir="$tmp/retire-stubs"
mkdir -p "$retire_stub_dir"
for cmd in sudo pacman yay systemctl noctalia; do
  cat > "$retire_stub_dir/$cmd" <<'STUB'
#!/usr/bin/env bash
printf '%s %s\n' "${0##*/}" "$*" >> "$RETIRE_STUB_LOG"
exit 99
STUB
  chmod +x "$retire_stub_dir/$cmd"
done
export RETIRE_STUB_LOG="$tmp/retire-stub.log"

# 2. 全部内容匹配：按哈希删除普通文件、清理 wants 链接与空目录，只打印手动命令
retire_home="$tmp/retire-match-home"
seed_retired_home "$retire_home"
printf 'keep\n' > "$retire_home/.config/xdg-desktop-portal/hyprland-portals.conf"
retire_state="$tmp/retire-match-state"
PATH="$retire_stub_dir:$PATH" run_retire "$retire_home" "$retire_state" run > "$tmp/retire-match.log" ||
  fail '全部匹配时迁移成功'
for path in \
  "$retire_home/.config/niri/config.kdl" \
  "$retire_home/.config/niri/mycfg-layout.kdl" \
  "$retire_home/.config/niri/noctalia.kdl" \
  "$retire_home/.config/kanshi/config" \
  "$retire_home/.config/xdg-desktop-portal/niri-portals.conf" \
  "$retire_home/.config/xdg-desktop-portal/portals.conf" \
  "$retire_home/.config/systemd/user/kanshi.service" \
  "$retire_home/.config/systemd/user/kanshi.service.d/10-not-hyprland.conf" \
  "$retire_home/.config/systemd/user/niri-screenshare.service.d/10-mycfg-no-portal-config.conf" \
  "$retire_home/.local/bin/screenshot-annotate" \
  "$retire_home/.config/systemd/user/graphical-session.target.wants/kanshi.service"; do
  [[ ! -e "$path" && ! -L "$path" ]] || fail '已删除退役文件或 wants 链接' "$path"
done
pass '哈希匹配的普通文件与目标精确匹配的 wants 链接均被删除'
for dir in \
  "$retire_home/.config/niri" \
  "$retire_home/.config/kanshi" \
  "$retire_home/.config/systemd/user/kanshi.service.d" \
  "$retire_home/.config/systemd/user/niri-screenshare.service.d"; do
  [[ ! -d "$dir" ]] || fail '已清理空的退役目录' "$dir"
done
pass '空的退役目录被清理'
assert_eq keep "$(cat "$retire_home/.config/xdg-desktop-portal/hyprland-portals.conf")" '保留活跃 Hyprland Portal 路由'
[[ -f "$retire_state/$retire_migration" ]] || fail '迁移完成写入 marker'
pass '迁移完成写入 marker'
[[ ! -e "$RETIRE_STUB_LOG" ]] || fail '迁移不调用 sudo/pacman/yay/systemctl/noctalia' "$(cat "$RETIRE_STUB_LOG")"
pass 'PATH 桩证明迁移不执行外部命令'
for text in \
  'systemctl --user daemon-reload' \
  'tool/mycfg-post --apply' \
  'rm -f ~/.config/niri/noctalia.kdl && rmdir ~/.config/niri' \
  'yay -Rns niri-screenshare' \
  'sudo pacman -Rns niri kanshi xwayland-satellite swaybg xdg-desktop-portal-wlr xdg-desktop-portal-gnome satty' \
  'sudo pacman -S --needed grim slurp' \
  'systemctl --user restart xdg-desktop-portal-hyprland.service xdg-desktop-portal.service' \
  '/home/srk/Projects/niri' \
  'pacman -Rns $(pacman -Qdtq)'; do
  grep -Fq -- "$text" "$tmp/retire-match.log" || fail '打印后续手动命令' "$text"
done
if grep -Fq 'grim/slurp 随 xdg-desktop-portal-wlr 移除' "$tmp/retire-match.log"; then
  fail '不再把 grim/slurp 标为随退役包移除'
fi
pass '迁移只打印 systemctl、mycfg-post、Noctalia 清理与按顺序卸载命令，并保留 grim/slurp'

# 3. 安全路径：用户修改、符号链接、漂移的 Noctalia 主题与不匹配 wants 链接均保留
retire_home="$tmp/retire-safe-home"
seed_retired_home "$retire_home"
printf '// user edited\n' > "$retire_home/.config/niri/config.kdl"
printf 'drifted runtime theme\n' > "$retire_home/.config/niri/noctalia.kdl"
printf '// user kanshi config\n' > "$retire_home/.config/kanshi/config"
rm -- "$retire_home/.local/bin/screenshot-annotate"
ln -s -- "$ROOT/archive/niri-kanshi/local/bin/screenshot-annotate" "$retire_home/.local/bin/screenshot-annotate"
rm -- "$retire_home/.config/systemd/user/graphical-session.target.wants/kanshi.service"
ln -s -- /tmp/other-kanshi.service "$retire_home/.config/systemd/user/graphical-session.target.wants/kanshi.service"
out=$(HOME="$retire_home" MYCONFIG_REPO="$retire_repo" PATH="$retire_stub_dir:$PATH" \
  bash -euo pipefail "$retire_repo/migrations/$retire_migration") || fail '安全路径迁移成功'
assert_eq '// user edited' "$(cat "$retire_home/.config/niri/config.kdl")" '保留用户修改的 niri 配置'
assert_eq 'drifted runtime theme' "$(cat "$retire_home/.config/niri/noctalia.kdl")" '保留漂移的 Noctalia niri 主题'
assert_eq '// user kanshi config' "$(cat "$retire_home/.config/kanshi/config")" '保留用户修改的 kanshi 配置'
[[ -L "$retire_home/.local/bin/screenshot-annotate" ]] || fail '即使内容一致也保留截图脚本符号链接'
pass '即使内容一致也保留截图脚本符号链接'
[[ -L "$retire_home/.config/systemd/user/graphical-session.target.wants/kanshi.service" &&
   "$(readlink -- "$retire_home/.config/systemd/user/graphical-session.target.wants/kanshi.service")" == /tmp/other-kanshi.service ]] ||
  fail '保留目标不匹配的 wants 符号链接'
pass '保留目标不匹配的 wants 符号链接'
[[ ! -e "$retire_home/.config/niri/mycfg-layout.kdl" ]] || fail '同目录中匹配的退役文件仍删除'
[[ ! -e "$retire_home/.config/xdg-desktop-portal/portals.conf" ]] || fail '同目录中匹配的 portals.conf 仍删除'
[[ ! -e "$retire_home/.config/systemd/user/kanshi.service" ]] || fail '同目录中匹配的 kanshi.service 仍删除'
pass '安全路径下仍按哈希删除匹配的普通文件'
[[ -d "$retire_home/.config/niri" && -d "$retire_home/.config/kanshi" ]] || fail '非空退役目录保留'
[[ ! -d "$retire_home/.config/systemd/user/kanshi.service.d" &&
   ! -d "$retire_home/.config/systemd/user/niri-screenshare.service.d" ]] || fail '空 drop-in 目录清理'
pass '只清理空目录，保留仍有文件的目录'
[[ "$out" == *保留不动* ]] || fail '输出保留不动提示' "$out"
grep -Fq '内容不匹配，保留不动' <<< "$out" || fail '修改过的文件打印内容不匹配提示' "$out"
grep -Fq '不是普通文件或为符号链接，保留不动' <<< "$out" || fail '符号链接打印保留提示' "$out"
grep -Fq '内容与仓库种子不一致，保留不动' <<< "$out" || fail '输出漂移主题提示' "$out"
grep -Fq '先运行 tool/mycfg-post --apply' <<< "$out" || fail '漂移主题提示先移除 Noctalia niri 模板' "$out"
grep -Fq 'rm -f ~/.config/niri/noctalia.kdl && rmdir ~/.config/niri' <<< "$out" ||
  fail '漂移主题打印人工清理提示' "$out"
pass '漂移主题与修改文件打印保留和人工处理提示'
[[ ! -e "$RETIRE_STUB_LOG" ]] || fail '安全路径也不执行外部命令' "$(cat "$RETIRE_STUB_LOG")"

# 4. 幂等性：文件已不存在时直接执行与经 runner 执行均成功
out=$(HOME="$retire_home" MYCONFIG_REPO="$retire_repo" bash -euo pipefail \
  "$retire_repo/migrations/$retire_migration") || fail '退役文件不存在时直接重复执行幂等成功'
[[ "$out" == *已不存在* ]] || fail '幂等执行打印已不存在说明' "$out"
pass '文件已不存在时直接执行迁移幂等成功'
retire_state="$tmp/retire-idempotent-state"
PATH="$retire_stub_dir:$PATH" run_retire "$retire_home" "$retire_state" run >/dev/null ||
  fail '无退役文件时 runner 幂等执行成功'
[[ -f "$retire_state/$retire_migration" ]] || fail '幂等执行写入 marker'
pass '无退役文件时 runner 幂等执行成功并写 marker'

# 封存退役的 Pi Telegram：哈希匹配删除、用户修改与 telegram.json 保留、幂等
tg_migration=20261225160000-retire-pi-telegram.sh
tg_repo="$tmp/tg-retire-repo"
tg_home="$tmp/tg-retire-home"
mkdir -p "$tg_repo/migrations" \
         "$tg_home/.config/systemd/user/pi-telegram.service.d" \
         "$tg_home/.local/bin" \
         "$tg_home/.pi/telegram/extensions/pi-permission-system"
cp -- "$ROOT/migrations/$tg_migration" "$tg_repo/migrations/"
printf 'hypr/hyprland.lua\t~/.config/hypr/hyprland.lua\tuser\tfixture\n' > "$tg_repo/MANIFEST.tsv"
cp -- "$ROOT/archive/pi-telegram/systemd/user/pi-telegram.service" "$tg_home/.config/systemd/user/pi-telegram.service"
cp -- "$ROOT/archive/pi-telegram/systemd/user/pi-telegram.service.d/proxy.conf" "$tg_home/.config/systemd/user/pi-telegram.service.d/proxy.conf"
cp -- "$ROOT/archive/pi-telegram/systemd/user/pi-telegram.service.d/override.conf" "$tg_home/.config/systemd/user/pi-telegram.service.d/override.conf"
cp -- "$ROOT/archive/pi-telegram/local/bin/pi-telegram-daemon" "$tg_home/.local/bin/pi-telegram-daemon"
cp -- "$ROOT/archive/pi-telegram/pi-telegram/AGENTS.md" "$tg_home/.pi/telegram/AGENTS.md"
cp -- "$ROOT/archive/pi-telegram/pi-telegram/codex-guardian.policy.json" "$tg_home/.pi/telegram/codex-guardian.policy.json"
printf '{"botToken":"keep"}\n' > "$tg_home/.pi/telegram/telegram.json"
printf '// customized\n' > "$tg_home/.pi/telegram/settings.json"

tg_state="$tmp/tg-retire-state"
HOME="$tg_home" MYCONFIG_REPO="$tg_repo" MYCONFIG_STATE_DIR="$tg_state" \
  "$ROOT/tool/mycfg-migrate" run --apply >/dev/null || fail 'Pi Telegram 退役迁移执行成功'
for removed in \
  "$tg_home/.config/systemd/user/pi-telegram.service" \
  "$tg_home/.config/systemd/user/pi-telegram.service.d/proxy.conf" \
  "$tg_home/.config/systemd/user/pi-telegram.service.d/override.conf" \
  "$tg_home/.local/bin/pi-telegram-daemon" \
  "$tg_home/.pi/telegram/AGENTS.md" \
  "$tg_home/.pi/telegram/codex-guardian.policy.json"; do
  [[ ! -e "$removed" ]] || fail '已删除匹配的 Pi Telegram 退役文件' "$removed"
done
[[ ! -d "$tg_home/.config/systemd/user/pi-telegram.service.d" ]] || fail '清理空的 pi-telegram.service.d'
[[ -f "$tg_home/.pi/telegram/telegram.json" ]] || fail '保留用户私密运行态 telegram.json'
assert_eq '// customized' "$(cat "$tg_home/.pi/telegram/settings.json")" '保留用户修改过的 pi-telegram settings.json'
[[ -f "$tg_state/$tg_migration" ]] || fail 'Pi Telegram 退役迁移写入 marker'
pass 'Pi Telegram 退役迁移按哈希清理并保护用户修改与运行态数据'

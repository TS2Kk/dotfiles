#!/usr/bin/env bash
set -euo pipefail
source "$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)/../lib/base-test.sh"

tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
repo="$tmp/repo with 'quote"
mkdir -p "$repo/tool" "$repo/tools/lib" "$tmp/bin" "$tmp/home with spaces"
cp -- "$ROOT/install.sh" "$repo/install.sh"
cp -- "$ROOT/tool/mycfg-post" "$repo/tool/mycfg-post"
cp -- "$ROOT/tools/check-sync.sh" "$repo/tools/check-sync.sh"
cp -- "$ROOT/tools/lib/manifest.sh" "$repo/tools/lib/manifest.sh"
for name in mycfg-migrate mycfg-pkgs; do
  printf '#!/usr/bin/env bash\nexit 0\n' > "$repo/tool/$name"
  chmod +x "$repo/tool/$name"
done
export HOME="$tmp/home with spaces"
run() { "$repo/install.sh" "$@"; }

: > "$repo/MANIFEST.tsv"
run > "$tmp/empty.log" || fail '空 MANIFEST dry-run 成功'
grep -q 'user 条目 0 个，root 条目 0 个' "$tmp/empty.log" || fail '空 MANIFEST 计数为零'
[[ -z "$(find "$HOME" -mindepth 1 -print -quit)" ]] || fail 'dry-run 不写入 HOME'
pass '空 MANIFEST dry-run 成功且不写入 HOME'
for args in --unknown '--apply extra'; do
  status=0
  # Intentional word splitting exercises both invalid argument lists.
  run $args > /dev/null 2>&1 || status=$?
  assert_eq 2 "$status" "安装器拒绝参数：$args"
done

printf payload > "$repo/source file"
# No final newline: the last record must still be processed.
printf 'source file\t~/.config/dest file\tuser\tfixture' > "$repo/MANIFEST.tsv"
if "$repo/tools/check-sync.sh" > "$tmp/sync.log"; then
  fail '同步检查处理无末尾换行的缺失条目'
fi
grep -q '^MISSING .*dest file$' "$tmp/sync.log" || fail '同步检查报告末行的缺失文件'
run --apply >/dev/null || fail '空格路径和无末尾换行的条目可安装'
cmp -s "$repo/source file" "$HOME/.config/dest file" || fail '空格路径内容一致'
pass '空格路径和无末尾换行的条目可安装'
"$repo/tools/check-sync.sh" > "$tmp/sync.log" || fail '同步检查通过已安装的末行条目'
grep -q '^same .*source file' "$tmp/sync.log" || fail '同步检查报告末行的已安装文件'
pass '同步检查处理无末尾换行的条目'

# 模拟 cmp 无法读取文件，不依赖测试进程的 UID 或宿主机权限。
mkdir -p "$tmp/cmp-error"
printf '#!/usr/bin/env bash\nexit 2\n' > "$tmp/cmp-error/cmp"
chmod +x "$tmp/cmp-error/cmp"
status=0
PATH="$tmp/cmp-error:$PATH" "$repo/tools/check-sync.sh" > "$tmp/cmp-error.log" || status=$?
assert_eq 1 "$status" '必查文件不可读时同步检查失败'
grep -q '^ERROR .*source file' "$tmp/cmp-error.log" || fail '不可读文件应单独报告'
grep -q '有差异 0' "$tmp/cmp-error.log" && grep -q '^无法比对 1' "$tmp/cmp-error.log" || fail '不可读文件不算作内容差异'
printf '\tstate' >> "$repo/MANIFEST.tsv"
PATH="$tmp/cmp-error:$PATH" "$repo/tools/check-sync.sh" > "$tmp/cmp-state.log" || fail '未核验的 state 不阻断同步检查'
grep -q '^UNCHECKED .*source file' "$tmp/cmp-state.log" || fail '未核验的 state 应单独报告'
grep -q '状态漂移 0' "$tmp/cmp-state.log" && grep -q '状态未核验 1' "$tmp/cmp-state.log" || fail '未核验的 state 不算作状态漂移'
printf 'source file\t~/.config/dest file\tuser\tfixture' > "$repo/MANIFEST.tsv"
pass '同步检查区分内容差异与读取失败'

# 未改动文件再次安装时应跳过写入（保留 inode，不触发热重载）
inode_before=$(stat -c '%i' -- "$HOME/.config/dest file")
run --apply > "$tmp/noop.log" || fail '未改动文件重复安装成功'
assert_eq "$inode_before" "$(stat -c '%i' -- "$HOME/.config/dest file")" '未改动文件跳过写入保留原 inode'
grep -q '^same .*source file' "$tmp/noop.log" || fail '未改动文件报告 same'
pass '未改动文件跳过写入且不重触发覆盖'

# 改动文件应通过同目录临时文件原子 rename 替换（新 inode 且无残留临时文件）
printf 'payload-v2' > "$repo/source file"
run --apply > "$tmp/atomic.log" || fail '改动文件原子替换安装成功'
assert_eq 'payload-v2' "$(cat "$HOME/.config/dest file")" '改动文件内容更新成功'
if [[ "$(stat -c '%i' -- "$HOME/.config/dest file")" == "$inode_before" ]]; then
  fail '改动文件应通过原子 rename 替换（inode 变更）'
fi
leftover=$(find "$HOME/.config" -maxdepth 1 -name '.*.install.*' -print)
[[ -z "$leftover" ]] || fail '原子替换后无残留临时文件' "$leftover"
pass '改动文件原子 rename 替换且无残留临时文件'

printf 'payload-v3' > "$repo/source file"
printf '#!/usr/bin/env bash\nexit 9\n' > "$tmp/bin/cp"
chmod +x "$tmp/bin/cp"
status=0
PATH="$tmp/bin:$PATH" run --apply > "$tmp/copy.log" 2>&1 || status=$?
assert_eq 9 "$status" '复制失败保留失败退出码'
! grep -q '^copy ' "$tmp/copy.log" || fail '复制失败不打印成功'
assert_eq 'payload-v2' "$(cat "$HOME/.config/dest file")" '复制失败不破坏原目标文件'
leftover=$(find "$HOME/.config" -maxdepth 1 -name '.*.install.*' -print)
[[ -z "$leftover" ]] || fail '复制失败清理临时文件' "$leftover"
pass '复制失败不打印成功且保留原文件'
printf payload > "$repo/source file"

mkdir -p -- "$HOME/.config/directory-target"
printf 'source file\t~/.config/directory-target\tuser\tfixture\n' > "$repo/MANIFEST.tsv"
if run --apply > "$tmp/directory-target.log" 2>&1; then
  fail '文件目标为目录时安装必须失败'
fi
[[ -d "$HOME/.config/directory-target" && ! -e "$HOME/.config/directory-target/source file" ]] ||
  fail '安装失败时保留目标目录且不写入其中'
pass '文件目标为目录时安装失败且不写入目录'

printf 'source file\t/etc/myconfig quote\troot\tfixture\n' > "$repo/MANIFEST.tsv"
run > "$tmp/root.log"
root_command=$(sed -n '/^sudo install /p' "$tmp/root.log")
cat > "$tmp/bin/sudo" <<'EOF'
#!/usr/bin/env bash
printf '%s\n' "$@" > "$ARGV_LOG"
EOF
chmod +x "$tmp/bin/sudo"
ARGV_LOG="$tmp/argv" PATH="$tmp/bin:$PATH" bash -c "$root_command"
assert_eq "$repo/source file" "$(sed -n '4p' "$tmp/argv")" 'root 打印命令正确引用空格和单引号路径'
assert_eq '/etc/myconfig quote' "$(sed -n '5p' "$tmp/argv")" 'root 打印命令保留目的路径'

chmod +x "$repo/source file"
run > "$tmp/root-executable.log"
grep -q '^sudo install -Dm755 ' "$tmp/root-executable.log" || fail 'root 脚本部署保留可执行权限'
pass 'root 脚本部署保留可执行权限'
chmod -x "$repo/source file"

printf 'missing\t~/.config/missing\tuser\tfixture\n' > "$repo/MANIFEST.tsv"
status=0
run --apply >/dev/null 2>&1 || status=$?
assert_eq 1 "$status" '缺失源文件返回失败'
printf 'source file\t~/.config/wrong-mode\trot\tfixture\n' > "$repo/MANIFEST.tsv"
status=0
run --apply >/dev/null 2>&1 || status=$?
assert_eq 1 "$status" '非法 mode 返回失败'
[[ ! -e "$HOME/.config/wrong-mode" ]] || fail '非法 mode 不写入目标'
pass '非法 mode 不写入目标'

printf 'source file\t~/.local/state/example\tuser\tfixture\tstate\n' > "$repo/MANIFEST.tsv"
run --apply >/dev/null || fail '缺失的 state 文件可初始化'
assert_eq payload "$(cat "$HOME/.local/state/example")" 'state 初始化使用留档'
printf live-state > "$HOME/.local/state/example"
run --apply >/dev/null || fail '已有 state 文件安装成功'
assert_eq live-state "$(cat "$HOME/.local/state/example")" '普通安装保留已有 state'
run --restore-state > "$tmp/state-plan.log" || fail '恢复 state 的 dry-run 成功'
assert_eq live-state "$(cat "$HOME/.local/state/example")" '恢复 state 的 dry-run 不写入'
run --apply --restore-state >/dev/null || fail '明确恢复 state 成功'
assert_eq payload "$(cat "$HOME/.local/state/example")" '明确恢复才覆盖已有 state'
rm -- "$HOME/.local/state/example"
ln -s "$HOME/not-created" "$HOME/.local/state/example"
run --apply >/dev/null || fail '保留悬空 state 链接成功'
[[ -L "$HOME/.local/state/example" && ! -e "$HOME/not-created" ]] || fail '不通过悬空链接写入 state'
pass '普通安装保护已有 state 链接'
"$repo/tools/check-sync.sh" > "$tmp/dangling-sync.log" || fail 'check-sync 将悬空 state 链接视为 drift 不计失败'
grep -q '^drift .*悬空符号链接' "$tmp/dangling-sync.log" || fail 'check-sync 报告悬空 state 链接 drift'
grep -q '状态漂移 1' "$tmp/dangling-sync.log" || fail 'check-sync 汇总统计状态漂移数'
pass 'check-sync 正确处理悬空 state 链接并统计 drift'

# 非法 extra 或第 6 列必须被 install.sh 拒绝
printf 'source file\t~/.config/bad-extra\tuser\tfixture\tsttae\n' > "$repo/MANIFEST.tsv"
status=0
run --apply >/dev/null 2>&1 || status=$?
assert_eq 1 "$status" '拼错 extra 枚举被 install.sh 拒绝'
printf 'source file\t~/.config/six-cols\tuser\tfixture\tstate\textra6\n' > "$repo/MANIFEST.tsv"
status=0
run --apply >/dev/null 2>&1 || status=$?
assert_eq 1 "$status" '第 6 列被 install.sh 拒绝'

# 目录同步：普通目录保留用户额外文件；mirror 目录清理实机残留旧文件
mkdir -p "$repo/userdir" "$repo/mirrordir"
printf 'repo-a\n' > "$repo/userdir/a.txt"
printf 'repo-m\n' > "$repo/mirrordir/m.txt"
printf 'userdir/\t~/.config/userdir/\tuser\tfixture\nmirrordir/\t~/.config/mirrordir/\tuser\tfixture\tmirror\n' > "$repo/MANIFEST.tsv"
run --apply >/dev/null || fail '首次安装目录条目成功'
printf 'custom-user-file\n' > "$HOME/.config/userdir/custom.txt"
printf 'stale-module\n' > "$HOME/.config/mirrordir/stale.txt"
run --apply >/dev/null || fail '再次安装目录条目成功'
[[ -f "$HOME/.config/userdir/custom.txt" ]] || fail '普通目录保留用户新增文件'
[[ ! -e "$HOME/.config/mirrordir/stale.txt" ]] || fail 'mirror 目录清理残留旧文件'
pass '普通目录保留用户文件且 mirror 目录清理残留文件'
"$repo/tools/check-sync.sh" > "$tmp/dir-sync.log" || fail 'check-sync 将普通目录额外文件报告为 extra 而不判失败'
grep -q '^extra .*userdir/' "$tmp/dir-sync.log" || fail 'check-sync 输出 extra 状态'
grep -q '实机额外 1' "$tmp/dir-sync.log" || fail 'check-sync 汇总统计实机额外文件'
pass 'check-sync 正确区分普通目录 extra 文件'

# 危险的 mirror 目标路径（如 ~/.config/ 或 ~/）必须被拒绝
printf 'mirrordir/\t~/.config/\tuser\tfixture\tmirror\n' > "$repo/MANIFEST.tsv"
status=0
run --apply >/dev/null 2>&1 || status=$?
assert_eq 1 "$status" 'install.sh 拒绝危险的 mirror 目标 ~/.config/'
printf 'mirrordir/\t~/\tuser\tfixture\tmirror\n' > "$repo/MANIFEST.tsv"
status=0
run --apply >/dev/null 2>&1 || status=$?
assert_eq 1 "$status" 'install.sh 拒绝危险的 mirror 目标 ~/'

# UI 更新只在临时 HOME 的伪终端中测试，不调用真实 Pi。
require_command script
mkdir -p "$repo/pi/extensions" "$HOME/.pi/agent/extensions"
ui=pi/extensions/nvim-sidebar.ts
live="$HOME/.pi/agent/extensions/nvim-sidebar.ts"
printf '%s\t%s\tuser\tUI\n' "$ui" '~/.pi/agent/extensions/nvim-sidebar.ts' > "$repo/MANIFEST.tsv"
printf 'source file\t~/.unrelated\tuser\tother\n' >> "$repo/MANIFEST.tsv"
printf 'before\n' > "$live"
printf 'after\n' > "$repo/$ui"
run --pi-ui=nvim-sidebar > "$tmp/preview"
grep -q '^+after' "$tmp/preview" || fail 'UI 预览应展示差异'
for arg in --pi --restore-state --pi-ui=codex-sandbox --pi-ui=boxed-editor; do
  if run --pi-ui=nvim-sidebar "$arg" >/dev/null 2>&1; then fail "UI 拒绝混用 $arg"; fi
done
if run --pi-ui=nvim-sidebar --apply <<<nvim-sidebar >/dev/null 2>&1; then fail 'UI 拒绝非终端确认'; fi
ui_prompt() {
  (cd "$repo" && timeout 8 script -qec './install.sh --pi-ui=nvim-sidebar --apply' /dev/null <<<"$1")
}
if ui_prompt no >/dev/null; then fail 'UI 取消应退出'; fi
grep -qx before "$live" || fail '预览和取消保留原文件'
pass 'UI 拒绝混用参数、非终端与错误确认'
ui_prompt nvim-sidebar > "$tmp/approved" || fail 'UI 终端确认更新'
cmp -s "$repo/$ui" "$live" && [[ ! -e "$HOME/.unrelated" ]] || fail '仅同步选中的 UI 文件'
run --pi-ui=nvim-sidebar --apply | grep -q '^same ' || fail 'UI 重复执行幂等'
pass 'UI 单文件更新、隔离及幂等'
printf '\033[2J\n' > "$repo/$ui"
if run --pi-ui=nvim-sidebar >/dev/null 2>&1; then fail 'UI 拒绝终端控制字符'; fi
printf 'valid\n' > "$repo/$ui"
mv "$live" "$live.old"
ln -s "$live.old" "$live"
if run --pi-ui=nvim-sidebar >/dev/null 2>&1; then fail 'UI 拒绝链接'; fi
mv -fT "$live.old" "$live"
printf '%s\t%s\tuser\tUI\n' "$ui" '~/.other' > "$repo/MANIFEST.tsv"
if run --pi-ui=nvim-sidebar >/dev/null 2>&1; then fail 'UI 拒绝错误映射'; fi
pass 'UI 拒绝控制字符、链接及错误映射'

#!/usr/bin/env bash
set -euo pipefail
source "$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)/../lib/base-test.sh"

for cmd in mktemp cmp grep python3; do require_command "$cmd"; done
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
repo="$tmp/repo with spaces"
mkdir -p "$repo"/{autostart,hypr,alacritty/themes,kitty/themes,pi,tool,tools/lib} "$tmp/home dir" "$tmp/work"
cp -- "$ROOT/install.sh" "$repo/install.sh"
cp -- "$ROOT/tools/check-sync.sh" "$repo/tools/check-sync.sh"
cp -- "$ROOT/tools/pi-compaction.py" "$repo/tools/pi-compaction.py"
cp -- "$ROOT/tools/lib/manifest.sh" "$repo/tools/lib/manifest.sh"
cp -- "$ROOT/autostart/com.pylogmon.Manggo.desktop" "$repo/autostart/"
cp -- "$ROOT/hypr/noctalia.lua" "$repo/hypr/"
cp -- "$ROOT/alacritty/alacritty.toml" "$repo/alacritty/"
cp -- "$ROOT/alacritty/themes/noctalia.toml" "$repo/alacritty/themes/"
cp -- "$ROOT/kitty/kitty.conf" "$repo/kitty/"
cp -- "$ROOT/kitty/themes/noctalia.conf" "$repo/kitty/themes/"
cp -- "$ROOT/pi/settings.json" "$repo/pi/"
printf '%s\n' '{"providers":{"magpie":{"models":[{"id":"custom","contextWindow":500000}]}}}' > "$tmp/generated-models.json"
cp -- "$tmp/generated-models.json" "$repo/pi/models.json"
printf '#!/usr/bin/env bash\nexit 0\n' > "$repo/tool/mycfg-post"
printf '#!/usr/bin/env bash\nexit 3\n' > "$repo/tool/mycfg-migrate"
printf '#!/usr/bin/env bash\nexit 0\n' > "$repo/tool/mycfg-pkgs"
chmod +x "$repo/tool/mycfg-post" "$repo/tool/mycfg-migrate" "$repo/tool/mycfg-pkgs"
cat > "$repo/MANIFEST.tsv" <<'EOF'
hypr/noctalia.lua	~/.config/hypr/noctalia.lua	user	generated Hyprland theme	state
autostart/com.pylogmon.Manggo.desktop	~/.config/autostart/com.pylogmon.Manggo.desktop	user	Manggo autostart seed	state
alacritty/alacritty.toml	~/.config/alacritty/alacritty.toml	user	alacritty config
alacritty/themes/noctalia.toml	~/.config/alacritty/themes/noctalia.toml	user	generated alacritty theme	state
kitty/kitty.conf	~/.config/kitty/kitty.conf	user	kitty config
kitty/themes/noctalia.conf	~/.config/kitty/themes/noctalia.conf	user	generated kitty theme	state
EOF
awk -F '\t' '$1 == "pi/models.json" || $1 == "pi/settings.json" { print }' "$ROOT/MANIFEST.tsv" >> "$repo/MANIFEST.tsv"

awk -F '\t' '
  $1 == "hypr/noctalia.lua" { hypr = $5 }
  $1 == "alacritty/themes/noctalia.toml" { alacritty = $5 }
  $1 == "kitty/kitty.conf" && $2 == "~/.config/kitty/kitty.conf" && $3 == "user" && $5 == "" { kitty_config = 1 }
  $1 == "kitty/themes/noctalia.conf" && $2 == "~/.config/kitty/themes/noctalia.conf" { kitty_theme = $5 }
  $2 ~ /^~\/\.config\/foot(\/|$)/ { foot = 1 }
  $1 == "autostart/com.pylogmon.Manggo.desktop" { autostart = $5 }
  $1 == "alacritty/" { directory = 1 }
  END { exit !(hypr == "state" && alacritty == "state" && kitty_config &&
               kitty_theme == "state" && autostart == "state" && !directory && !foot) }
' "$ROOT/MANIFEST.tsv" || fail '真实 MANIFEST 把自启种子和生成主题标为 state，分开部署 Kitty 配置，不部署 Foot'
pass '真实 MANIFEST 把生成主题和自启种子标为 state'

export HOME="$tmp/home dir"
run() { (cd "$tmp/work" && "$repo/install.sh" "$@"); }
autostart="$HOME/.config/autostart/com.pylogmon.Manggo.desktop"
hypr_theme="$HOME/.config/hypr/noctalia.lua"
alacritty_config="$HOME/.config/alacritty/alacritty.toml"
alacritty_theme="$HOME/.config/alacritty/themes/noctalia.toml"
kitty_config="$HOME/.config/kitty/kitty.conf"
kitty_theme="$HOME/.config/kitty/themes/noctalia.conf"
pi_models="$HOME/.pi/agent/models.json"
pi_settings="$HOME/.pi/agent/settings.json"

run > "$tmp/plan.log" || fail '首次计划成功'
[[ -z "$(find "$HOME" -mindepth 1 -print -quit)" ]] || fail '计划模式不写入 HOME'
grep -q '计划  hypr/noctalia.lua' "$tmp/plan.log" || fail '计划包含缺失的 Hyprland 主题'
pass '计划模式不写生成主题或自启种子'

run --apply --pi > "$tmp/pi.log" || fail 'Pi 定向安装成功'
cmp -s "$repo/pi/models.json" "$pi_models" || fail 'Pi 定向安装初始化 Pi 模型目录'
[[ ! -e "$HOME/.local/bin/mycfg-pi-compaction" ]] || fail 'Pi 定向安装不再部署独立压缩命令'
python3 -c 'import json,sys; s=json.load(open(sys.argv[1])); c=s["compaction"]["modelOverrides"]["magpie/custom"]; assert c["reserveTokens"]==200000 and c["keepRecentTokens"]==50000' "$pi_settings" ||
  fail 'Pi 定向安装自动刷新 60% 压缩阈值'
[[ ! -e "$autostart" && ! -e "$kitty_config" ]] || fail 'Pi 定向安装保留其他应用配置'
! grep -q 'MIME defaults\|工作区绑定\|绑定  ' "$tmp/pi.log" || fail 'Pi 定向安装跳过全局安装步骤'
pass 'Pi 定向安装初始化配置、自动刷新压缩阈值并跳过其他应用和安装后步骤'

run --apply > "$tmp/first.log" || fail '首次安装成功'
grep -q '^Exec="/usr/bin/manggo" --mygo-opened-at-login$' "$autostart" ||
  fail '自启种子使用两种打包都有的 /usr/bin/manggo'
pass '自启种子使用 /usr/bin/manggo'
! grep -q '/opt/manggo' "$autostart" || fail '自启种子不再引用 /opt/manggo'
cmp -s "$repo/hypr/noctalia.lua" "$hypr_theme" || fail '首次安装初始化 Hyprland 主题'
cmp -s "$repo/alacritty/themes/noctalia.toml" "$alacritty_theme" || fail '首次安装初始化 alacritty 主题'
cmp -s "$repo/kitty/themes/noctalia.conf" "$kitty_theme" || fail '首次安装初始化 Kitty 主题'
cmp -s "$repo/kitty/kitty.conf" "$kitty_config" || fail '首次安装写入 Kitty 声明式配置'
cmp -s "$repo/alacritty/alacritty.toml" "$alacritty_config" || fail '首次安装写入 alacritty 声明式配置'
pass '首次安装初始化三个生成主题和声明式配置'

printf -- '-- custom theme\n' > "$hypr_theme"
printf '[custom]\nkept = true\n' > "$alacritty_theme"
printf 'background #123456\n' > "$kitty_theme"
printf 'include themes/noctalia.conf\n' > "$kitty_config"
cat > "$autostart" <<'EOF'
[Desktop Entry]
Type=Application
Name=Manggo
Exec="/custom/manggo" --mygo-opened-at-login
Terminal=false
X-GNOME-Autostart-enabled=false
EOF
printf 'user edited alacritty\n' > "$alacritty_config"
cp -- "$tmp/generated-models.json" "$pi_models"
run --apply > "$tmp/second.log" || fail '重复安装成功'
cmp -s <(printf -- '-- custom theme\n') "$hypr_theme" || fail '普通重装保留已有 Hyprland 主题'
cmp -s <(printf '[custom]\nkept = true\n') "$alacritty_theme" || fail '普通重装保留已有 alacritty 主题'
cmp -s <(printf 'background #123456\n') "$kitty_theme" || fail '普通重装保留已有 Kitty 主题'
cmp -s "$repo/kitty/kitty.conf" "$kitty_config" || fail '普通重装仍安装 Kitty 声明式配置'
grep -q 'Exec="/custom/manggo"' "$autostart" && grep -q 'X-GNOME-Autostart-enabled=false' "$autostart" ||
  fail '普通重装保留应用生成的自启路径和关闭选择'
pass '普通重装保留生成主题和应用管理的自启设置'
cmp -s "$repo/alacritty/alacritty.toml" "$alacritty_config" || fail '普通重装仍安装 alacritty 声明式配置'
pass '普通重装仍安装 alacritty 声明式配置'
cmp -s "$tmp/generated-models.json" "$pi_models" || fail '普通重装保留 Magpie 模型目录'
pass '普通重装保留 Magpie 模型目录'

(cd "$tmp/work" && "$repo/tools/check-sync.sh" > "$tmp/sync-drift.log") ||
  fail '生成主题漂移不计同步失败'
grep -q '^drift .*alacritty/themes/noctalia.toml' "$tmp/sync-drift.log" ||
  fail '同步检查把 alacritty 主题漂移标为状态漂移'
grep -q '^drift .*hypr/noctalia.lua' "$tmp/sync-drift.log" || fail '同步检查把 Hyprland 主题漂移标为状态漂移'
grep -q '^drift .*kitty/themes/noctalia.conf' "$tmp/sync-drift.log" || fail '同步检查把 Kitty 主题漂移标为状态漂移'
pass '同步检查区分生成主题漂移与声明式配置'

printf 'user edited again\n' > "$alacritty_config"
status=0
(cd "$tmp/work" && "$repo/tools/check-sync.sh" > "$tmp/sync-diff.log") || status=$?
assert_eq 1 "$status" '声明式 alacritty 配置漂移让同步检查失败'
grep -q '^DIFF .*alacritty/alacritty.toml' "$tmp/sync-diff.log" || fail '同步检查报告 alacritty 配置差异'

run --apply --restore-state > "$tmp/restore.log" || fail '显式恢复状态成功'
cmp -s "$repo/hypr/noctalia.lua" "$hypr_theme" || fail '显式恢复覆盖 Hyprland 主题'
cmp -s "$repo/alacritty/themes/noctalia.toml" "$alacritty_theme" || fail '显式恢复覆盖 alacritty 主题'
cmp -s "$repo/kitty/themes/noctalia.conf" "$kitty_theme" || fail '显式恢复覆盖 Kitty 主题'
cmp -s "$repo/autostart/com.pylogmon.Manggo.desktop" "$autostart" || fail '显式恢复覆盖自启种子'
cmp -s "$repo/alacritty/alacritty.toml" "$alacritty_config" || fail '显式恢复时仍安装声明式配置'
pass '显式恢复状态覆盖生成主题与自启种子'

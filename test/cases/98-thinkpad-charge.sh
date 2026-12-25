#!/usr/bin/env bash
set -euo pipefail
source "$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)/../lib/base-test.sh"

tmp=$(mktemp -d)
trap 'rm -rf -- "$tmp"' EXIT
mkdir -p "$tmp/sys/class/power_supply/BAT0" "$tmp/upower"

sed \
  -e "s|/var/lib/upower/charging-threshold-status|$tmp/upower/status|g" \
  -e "s|/sys/class/power_supply/BAT0|$tmp/sys/class/power_supply/BAT0|g" \
  "$ROOT/system-files/usr/local/sbin/thinkpad-charge-release.sh" > "$tmp/thinkpad-charge-release.sh"
chmod +x "$tmp/thinkpad-charge-release.sh"

assert_exec "$ROOT/system-files/usr/local/sbin/thinkpad-charge-release.sh" '仓库脚本保留可执行权限'

status_file="$tmp/upower/status"
start_file="$tmp/sys/class/power_supply/BAT0/charge_control_start_threshold"
end_file="$tmp/sys/class/power_supply/BAT0/charge_control_end_threshold"

set_thresholds() {
  printf '%s\n' "$1" > "$start_file"
  printf '%s\n' "$2" > "$end_file"
}

# 关闭阈值：UPower 写入 0/100，脚本把 start 改为 95/100 让 ThinkPad EC 重新起充。
printf '0' > "$status_file"
set_thresholds 0 100
bash "$tmp/thinkpad-charge-release.sh"
assert_eq 95 "$(cat "$start_file")" '关闭阈值后将 start 规整为 95'
assert_eq 100 "$(cat "$end_file")" '保持 end=100'

# 已规整时幂等，不再写文件。
set_thresholds 95 100
bash "$tmp/thinkpad-charge-release.sh"
assert_eq 95 "$(cat "$start_file")" '95/100 状态幂等'

# 用户重新打开阈值后状态文件为 1，脚本不得改动 0/100 过渡态。
printf '1' > "$status_file"
set_thresholds 0 100
bash "$tmp/thinkpad-charge-release.sh"
assert_eq 0 "$(cat "$start_file")" '阈值开启时不动 start'

# UPower 写阈值的中间态 start=0,end=80 不动。
printf '0' > "$status_file"
set_thresholds 0 80
bash "$tmp/thinkpad-charge-release.sh"
assert_eq 0 "$(cat "$start_file")" '中间态 0/80 不改动 start'
assert_eq 80 "$(cat "$end_file")" '中间态 0/80 不改动 end'

# 状态文件缺失时不动阈值。
rm -f "$status_file"
set_thresholds 0 100
bash "$tmp/thinkpad-charge-release.sh"
assert_eq 0 "$(cat "$start_file")" '状态文件缺失不改动 start'

# 状态文件 0 但当前阈值非 0/100（例如 45/80）时等待后不动。
printf '0' > "$status_file"
set_thresholds 45 80
bash "$tmp/thinkpad-charge-release.sh"
assert_eq 45 "$(cat "$start_file")" '非 0/100 状态不改动 start'
assert_eq 80 "$(cat "$end_file")" '非 0/100 状态不改动 end'

# .path 与脚本、service、MANIFEST 保持一致。
path_unit="$ROOT/system-files/etc/systemd/system/thinkpad-charge-release.path"
service_unit="$ROOT/system-files/etc/systemd/system/thinkpad-charge-release.service"
grep -q '^PathChanged=/var/lib/upower/charging-threshold-status$' "$path_unit" ||
  fail 'path 单元监视 UPower 状态文件'
pass 'path 单元监视 UPower 状态文件'
grep -q '^Unit=thinkpad-charge-release.service$' "$path_unit" || fail 'path 单元指向 service'
pass 'path 单元指向 service'
grep -q '^ExecStart=/usr/local/sbin/thinkpad-charge-release.sh$' "$service_unit" || fail 'service 单元执行规整脚本'
pass 'service 单元执行规整脚本'
awk -F '\t' '$2 == "/usr/local/sbin/thinkpad-charge-release.sh" && $3 == "root" { found=1 } END { exit !found }' \
  "$ROOT/MANIFEST.tsv" || fail 'MANIFEST 登记规整脚本 root 条目'
pass 'MANIFEST 登记规整脚本 root 条目'

if command -v systemd-analyze >/dev/null 2>&1; then
  if [[ ! -d /run/systemd && ! -w /run ]]; then
    skip 'ThinkPad 阈值释放 systemd 单元语法有效' '沙箱内 /run 只读且缺少 /run/systemd'
  else
    mkdir -p "$tmp/units"
    sed 's|^ExecStart=.*|ExecStart=/bin/true|' "$service_unit" > "$tmp/units/thinkpad-charge-release.service"
    cp "$path_unit" "$tmp/units/"
    systemd-analyze verify "$tmp/units/thinkpad-charge-release.service" "$tmp/units/thinkpad-charge-release.path" ||
      fail 'ThinkPad 阈值释放 systemd 单元语法有效'
    pass 'ThinkPad 阈值释放 systemd 单元语法有效'
  fi
else
  skip 'ThinkPad 阈值释放 systemd 单元语法有效' '缺少命令：systemd-analyze'
fi

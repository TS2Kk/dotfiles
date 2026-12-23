#!/usr/bin/env bash
# ThinkPad EC 在 UPower 关闭充电阈值（写入 0/100）后可能停在“不充电”：
# start=0 不会让 EC 越过已停止状态重新起充。改成 95/100（接近固件默认
# 96/100），既能让 EC 起充，也仍被 Noctalia 识别为非限制的满充状态。
set -u

state_file=/var/lib/upower/charging-threshold-status
sysfs=/sys/class/power_supply/BAT0
start_file=$sysfs/charge_control_start_threshold
end_file=$sysfs/charge_control_end_threshold

# UPower 先写状态文件再写两个 sysfs 阈值；短暂等待 0/100 落盘，
# 若期间用户重新打开阈值（状态文件变 1）立即退出。
for _ in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20; do
  [ -r "$state_file" ] || exit 0
  state=$(cat "$state_file" 2>/dev/null) || exit 0
  [ "$state" = 0 ] || exit 0
  [ -w "$start_file" ] && [ -r "$end_file" ] || exit 0
  start=$(cat "$start_file" 2>/dev/null) || exit 0
  end=$(cat "$end_file" 2>/dev/null) || exit 0
  if [ "$start" = 0 ] && [ "$end" = 100 ] && [ "$(cat "$state_file" 2>/dev/null)" = 0 ]; then
    printf '95\n' > "$start_file" || exit 1
    exit 0
  fi
  sleep 0.05
done
exit 0

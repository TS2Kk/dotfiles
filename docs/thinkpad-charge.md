# ThinkPad 充电阈值关闭后不充电

## 现象与根因

在 Noctalia 控制中心关闭充电阈值后，电池可能仍显示 `Not charging` / `pending-charge`，重新打开阈值又在低于 80% 时起充，再次关闭则继续充电。

- `/etc/udev/hwdb.d/61-battery-local.hwdb` 给 `BAT0` 配置 `CHARGE_LIMIT=45,80`，UPower 把开启阈值写为 `start=45,end=80`。
- UPower 的 `EnableChargeThreshold(false)` 固定写入 `start=0,end=100`（`upower/src/up-device-battery.c`）。
- ThinkPad EC 只有在电量低于 `start threshold` 时才开始充电；`start=0` 会让已停在 80% 的电池无法重新起充（Arch 论坛 X1 Carbon 案例：`start=0,end=100,status=Not charging`，手动写 `start=95` 后变为 `Charging`）。TLP 的 `tlp fullcharge` 也使用固件默认 `96/100`，而不是 `0/100`。

## 本仓库修复

`system-files/usr/local/sbin/thinkpad-charge-release.sh` + `thinkpad-charge-release.service` / `.path`：

1. systemd path 单元监视 `/var/lib/upower/charging-threshold-status`（UPower 每次切换阈值都会写该文件）。
2. 当状态为 `0` 且 sysfs 为 UPower 写入的 `0/100` 时，把 `charge_control_start_threshold` 规整为 `95`，保留 `end=100`。
3. `95/100` 接近 Lenovo 固件默认 `96/100`，ThinkPad EC 会在电量低于 95 时立即起充；同时 Noctalia 5.8.0 的 `hasRestrictiveThreshold()` 将 `95/100` 视为非限制满充状态，控制菜单开关保持可操作。
4. 服务同时设为开机启动，处理上一次状态文件为 `0` 但硬件阈值仍为 `0/100` 的情况。

UPower 的 `ChargeStartThreshold` 配置值仍为 45，重新打开阈值时仍写回 `45/80`。

## 部署

按 `MANIFEST.tsv` 安装三个 root 文件后执行：

```sh
sudo systemctl daemon-reload
sudo systemctl enable --now thinkpad-charge-release.service thinkpad-charge-release.path
```

验证：

```sh
systemctl status thinkpad-charge-release.path
sudo cat /var/lib/upower/charging-threshold-status
cat /sys/class/power_supply/BAT0/charge_control_{start,end}_threshold
```

关闭阈值后应看到状态文件 `0`、sysfs `95/100`，电池开始充电；重新打开阈值后恢复 `45/80`。

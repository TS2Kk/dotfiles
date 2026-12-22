# Manggo：Hyprland 下的中英翻译

本机 `pacman -Q manggo` 记录为 `manggo 1.4.2-1`；`-1` 是 Arch 包的发布号，不是应用自己的版本号。命令为小写的 `manggo`，入口 `/usr/bin/manggo` 指向 `/opt/manggo/manggo`。包由 pacman 记录和升级；这里只作当日记录，普通装机不按固定版本处理。2026-12-22 查询：AUR 为 1.4.2-1，上游更新清单已发布 1.4.3（更新日志显示仅窗口显示顺序与划词取词等修复，无 Hyprland 规则变更），仍以安装时为准。 [AUR manggo](https://aur.archlinux.org/packages/manggo) · [Manggo 更新清单](https://manggo.pylogmon.cn/assets/update-linux-amd64.json)

## 安装与恢复

正常装机路径是包管理器，不再使用仓库里的旧版本地 `PKGBUILD`：

```sh
sudo pacman -S --needed xdg-desktop-portal xdg-desktop-portal-hyprland \
    xdg-desktop-portal-gtk luciole wl-clipboard libnotify gtk4-layer-shell \
    grim slurp
yay -S --needed manggo          # 本机当前为 1.4.2-1，以安装时为准
pacman -Q manggo                # manggo 1.4.2-1；-1 是 Arch 包发布号
manggo --version                # 上游应用版本；不保证带 Arch 的 -1
command -v manggo               # /usr/bin/manggo
```

随后按仓库根目录的装机流程运行 `./install.sh --apply`。MANIFEST 包含 Hyprland 快捷键（`hypr/binds.lua`）、Hyprland Portal 路由（`xdg-desktop-portal/hyprland-portals.conf`）和 Manggo 自启文件。若之前用过本地配方，先按本节装回 AUR 包，再由包管理器统一管理 `/opt/manggo` 文件。

### 旧版本地配方（回退）

[`packages/manggo/PKGBUILD`](../packages/manggo/PKGBUILD) 固定为 1.3.9-0.1，已落后于当前本机的 1.4.2-1，只用于复现旧版或离线回退，不作为正常安装路径。它按上游 1.3.9 的目录把文件装到 `/opt/manggo/`，`/usr/bin/manggo` 是那里的符号链接；配方会下载并校验该版本的发布包。

```sh
(cd packages/manggo && makepkg -si)
# 或已有 manggo-1.3.9-0.1-x86_64.pkg.tar.zst 时：
sudo pacman -U manggo-1.3.9-0.1-x86_64.pkg.tar.zst
```

回退结束后重新安装 AUR 包即可恢复由包管理器管理的 `/opt/manggo/` 布局。

在 Manggo 内设置翻译服务和目标语言。本机使用简体中文为默认目标语言、英语为备用目标语言。应用设置和服务凭据由 Manggo 管理，恢复时在应用内配置。

## 退役 Crow Translate

翻译入口已统一为 Manggo，仓库的快捷键、包清单和自启配置均不再引用 Crow Translate。本机原有的 `~/.config/crow-translate` 已移出配置目录。软件包由用户手动卸载：

```sh
sudo pacman -Rns crow-translate
```

该命令由 pacman 一并处理不再需要的依赖。Manggo 和 Hyprland Portal 配置继续保留。

## 快捷键

`Super` 是 Win 键，在 Hyprland 配置 `hypr/binds.lua` 中写作 `mod`（`SUPER`），README 简写为 `Mod`。

| 按键 | 操作 | 处理方式 |
|---|---|---|
| `Super+A` | 选中文字后翻译 | 读取 Wayland 主选区并交给 `selection-text <text>`（空选区静默跳过，避免虚拟键盘注入触发 Caps Lock 或弹空窗） |
| `Super+S` | 框选屏幕区域后翻译 | 调用 Manggo 原生 `screenshot-translation`（经 `org.freedesktop.portal.Screenshot` 取全屏图，再用 `gtk4-layer-shell` 覆盖层做选区与 OCR） |
| `Super+Shift+A` | 打开输入翻译窗口，输入或粘贴文字 | `input-translation` |

这些键由 `hypr/binds.lua` 注册，通过 `manggo --action <动作>` 调用。Manggo 未运行时会自动启动，已运行时转发给现有实例。应用内无需重复注册热键。

截图与 Manggo 截图翻译相互独立：`Super+Shift+S` 走 Noctalia 5.8 内置区域截图（`[shell.screenshot]` 启用 `confirm_region = true`、`annotate = true`、`skip_annotate_on_copy_save = true`、`save_to_file = false`，默认仅复制到剪贴板，框选确认时按需保存或进入标注）；`Super+S` 走 Manggo 的选区截图翻译。原 `Super+Shift+O`（Tesseract OCR）已移除。

## 登录自启

在 Manggo 内开启开机自启后，应用生成 `~/.config/autostart/com.pylogmon.Manggo.desktop`。Hyprland/uwsm 会话通过 `xdg-desktop-autostart.target` 加载它，systemd 生成 `app-com.pylogmon.Manggo@autostart.service`。

仓库保存的自启种子使用 `/usr/bin/manggo`，1.3.9 的本地配方和 1.4.2-1 的 AUR 包都有这个入口。MANIFEST 把它标记为 `state`：普通安装只在文件缺失时初始化，已有的应用生成文件、`Exec` 路径和 `X-GNOME-Autostart-enabled` 选择都保留。只有 `./install.sh --apply --restore-state` 才用种子覆盖。之后在 Manggo 内开关自启，仍由应用管理该文件。

如需登录后只在托盘运行，在 Manggo 设置中关闭启动时打开设置窗口的选项。

自启配置在下次登录时加载，检查方法：

```sh
cat ~/.config/autostart/com.pylogmon.Manggo.desktop
systemctl --user is-active xdg-desktop-autostart.target
# 下次登录后检查实际的自启服务：
systemctl --user status app-com.pylogmon.Manggo@autostart.service
```

## Hyprland 窗口规则

[`hypr/rules.lua`](../hypr/rules.lua) 只保留两条 Manggo 静态规则：`manggo-float`（class `^(com\.pylogmon\.Manggo|manggo-passive)$`，`float = true`）和 `manggo-rounding`（class `^com\.pylogmon\.Manggo$`，`rounding = 12`）。两条规则都不设 `center`；`default-open-floating` 的 `negative:` class 匹配也排除了 Manggo 的两个 class。

Manggo 1.4.2 起会在 Hyprland Lua 配置管理器（本机 Hyprland 0.57+）下通过 `hyprctl eval` 运行时注册自己的临时规则，并自行定位相关窗口：

| 运行时规则 | 覆盖窗口 | 匹配 class | 关键属性 |
|---|---|---|---|
| `manggo-translation` | 翻译 / 输入翻译窗口 | `com\.pylogmon\.Manggo` | `float = true` |
| `manggo-stream-selector` | 滚动截图来源选择 | `com\.pylogmon\.Manggo` | `float = true` |
| `manggo-scroll-overlay` | 滚动截图覆盖层 | `com\.pylogmon\.Manggo` | `no_focus`、`no_anim`、`no_blur`、`no_shadow`、`no_dim`、`border_size = 0`、`rounding = 0` |
| `manggo-passive` | 划词被动锚点窗口 | `manggo-passive` | `float = true`、`no_initial_focus`、`no_follow_mouse` |

这几个 class 来自对 1.4.2 二进制的核实：`prepareHyprlandFloat` 与 `PrepareHyprlandScrolling` 均硬编码 `com\.pylogmon\.Manggo`，只有 `HyprlandPassiveID` 使用 `manggo-passive`。这些运行时规则在仓库静态规则之后注册，会覆盖同名属性（例如滚动覆盖层的 `rounding = 0` 覆盖 `manggo-rounding`）；应用还会通过 Hyprland IPC 调整翻译窗口、截图工具栏和结果面板的位置。因此不要再给 Manggo 加 `center = true` 之类的强制定位规则，否则会抵消 1.4.2 对 Hyprland 窗口定位的改进。若 `eval` 不可用，应用会尝试 `keyword windowrule` 兼容路径，无需在仓库重复其运行时规则。

## Hyprland Portal 路由

配置文件是 [`xdg-desktop-portal/hyprland-portals.conf`](../xdg-desktop-portal/hyprland-portals.conf)，安装到 `~/.config/xdg-desktop-portal/hyprland-portals.conf`。默认 `default=hyprland;gtk;`。

| 接口 | 后端 | 用途 |
|---|---|---|
| FileChooser | `luciole;gtk;` | 应用通过 Portal 打开或保存文件，Luciole 为主、GTK 后备 |
| Screenshot | `hyprland;` | Manggo 等应用请求桌面截图 |
| ScreenCast | `hyprland;` | 屏幕共享与录屏 |
| GlobalShortcuts | `hyprland;` | 全局快捷键请求 |
| Access | `gtk;` | 桌面访问授权对话框 |
| Notification | `gtk;` | 桌面通知 |

早期 Niri 共存配置曾把 Screenshot 和 Access 交给 GNOME、Screenshot 交给 wlr，出现过 `Unknown method 'InteractiveScreenshot'`、`Failed to show access dialog` 以及 Manggo 提示“桌面拒绝了截图请求，或截图失败”。当前 Hyprland 路由由 `xdg-desktop-portal-hyprland` 提供 Screenshot/ScreenCast/GlobalShortcuts，GTK 提供 Access/Notification，Luciole 提供文件选择；`niri-screenshare`、`xdg-desktop-portal-wlr`、`xdg-desktop-portal-gnome` 和旧的 `niri-portals.conf` 已在 Phase 3 退役。[历史屏幕共享验收（Niri，已归档）](../archive/niri-kanshi/docs/screencast-acceptance.md)

`xdg-desktop-portal-hyprland` 在启动时检查 `grim`：缺失时不会注册 `org.freedesktop.impl.portal.Screenshot`，前端调用只得到 `A backend call failed: Unknown method Screenshot or interface org.freedesktop.impl.portal.Screenshot`，Manggo 显示“桌面拒绝了截图请求，或截图失败”；`slurp` 用于 Portal 交互选区。两者是 Hyprland Screenshot 后端依赖，不属于 Niri 退役包，不能随退役清理卸载。缺失时安装并重启两个服务：

```sh
sudo pacman -S --needed grim slurp
systemctl --user restart xdg-desktop-portal-hyprland.service xdg-desktop-portal.service
gdbus introspect --session --dest org.freedesktop.impl.portal.desktop.hyprland \
    --object-path /org/freedesktop/portal/desktop | grep -F org.freedesktop.impl.portal.Screenshot
mycfg-desktop portal-status
```

`mycfg-desktop portal-status` 通过 D-Bus introspection 核对运行中的后端是否真正导出各接口，并显示 Screenshot 后端的 `grim`/`slurp` 探测结果与 `ready`/`interactive_ready` 状态，避免把静态 `.portal` 声明误报为可用。

Portal 前端在启动时读取路由，下次登录 Hyprland 时生效。要在当前会话加载，先结束进行中的屏幕共享和其他 Portal 请求，再重启前端。

```sh
systemctl --user restart xdg-desktop-portal.service
```

可以从 Manggo 界面发起一次截图来检查 Portal，并用 `mycfg-desktop portal-status` 确认 `screenshot.ready` 为 `true`。`Super+S` 使用上文的本地截图翻译链路，`Super+Shift+S` 使用 Noctalia 5.8 内置区域截图（`screenshot-region`，`confirm_region = true`、`annotate = true`、`skip_annotate_on_copy_save = true`、`save_to_file = false`，默认仅复制到剪贴板，按需保存或进入标注）。查看 Portal 错误日志：

```sh
journalctl --user -b -u xdg-desktop-portal.service \
    -u xdg-desktop-portal-hyprland.service -u xdg-desktop-portal-gtk.service
```

翻译结果取决于应用内配置的翻译服务。

# dotfiles

这台 ThinkPad T14 Gen4 (AMD) 上 Arch + Hyprland 0.57 (Lua) + Noctalia 的配置留档。Niri / kanshi 已在 Phase 3 退役，历史配置与验收记录见 [`archive/niri-kanshi/`](archive/niri-kanshi/)。

## 预览

![预览图片.jpg](./预览图片.jpg)

仓库布局：

| 路径 | 内容 |
|---|---|
| 顶层目录（`hypr/`、`alacritty/`、`noctalia/`…） | 镜像 `~/.config/` 下的同名子目录 |
| `home/` | 家目录点文件（`.zshrc`、`.gitconfig`、`.gdbinit`…） |
| `system-files/` | `/etc` 与 `/usr/local` 下手工改过的文件 |
| `archive/` | 已退役方案，只作历史留档，不要部署 |
| `tools/check-sync.sh` | 比对仓库与实机，只读 |
| `packages/` | 重装时要装的包清单（official / foreign） |
| `migrations/` | 一次性状态修复脚本 |
| `test/` | 本地测试集 |
| `MANIFEST.tsv` | 仓库路径 ↔ 安装路径映射，安装与校验脚本都读它 |

## 当前环境

- 合成器 **Hyprland 0.57 (Lua)**（默认 `scrolling` 滚动式列布局，可按工作区热切 `scrolling`/`dwindle`/`master`/`monocle`；Phase 3 起不再保留 Niri / kanshi 共存）；桌面 Shell **Noctalia v5.8**（`extra/noctalia`，二进制 `noctalia`）
- 登录器 **greetd + noctalia-greeter**（`/etc/greetd/config.toml`），配合 `uwsm` 管理会话
- 显示：内屏 `eDP-1` 2240x1400@60.002、缩放 1.25、启用 VRR。外接 HKC G27H2Max 2560x1440@200、缩放 1。由原生 Lua 模块 [`hypr/monitors.lua`](hypr/monitors.lua) 唯一管理热插拔防抖与档位切换（kanshi 已退役）。
- 默认终端 Kitty，使用 CaskaydiaCove Nerd Font Mono 11 pt、Noctalia 配色、78% 背景不透明度和合成器毛玻璃模糊。Shell 使用 zsh + oh-my-zsh（`/usr/share/oh-my-zsh`）+ powerlevel10k。
- 输入法 fcitx5，当前默认 `pinyin`；Hyprland 使用原生 XWayland
- 代理统一 `127.0.0.1:7897`（Clash Verge）；防火墙 firewalld（`nftables.service` 未启用）

## 键位速查

Hyprland（`Super` 即 `Mod`，定义在 [`hypr/binds.lua`](hypr/binds.lua)）：

**应用、面板与工具**

| 键 | 作用 |
|---|---|
| `Mod+E` / `Mod+T` | 打开 Luciole 文件管理器 / Kitty 终端 |
| `Mod+D` / `Mod+V` | Noctalia 启动器 / 剪贴板面板 |
| `Alt+Tab` / `Alt+Shift+Tab` | Noctalia 窗口切换器（按住 `Alt` 连按 `Tab` 正/反向切换，松开即跳转） |
| `Mod+Alt+L` | 锁屏 |
| `Mod+G` / `Mod+Shift+G` | 切换 Gemini Mini Chat / Gemini Desktop 主窗口 |
| `Mod+A` / `Mod+S` / `Mod+Shift+A` | Manggo 划词翻译 / 截图翻译 / 输入翻译（自动启动，无需在应用内注册热键） |
| `Mod+Shift+S` | Noctalia 5.8 内置区域截图（`screenshot-region`，框选后进入确认栏：直接复制或 `Ctrl+S` 保存跳过标注，确认进入标注则打开标注器；默认仅进剪贴板不自动落盘） |
| `Print` / `Ctrl+Print` / `Alt+Print` | Noctalia 5.8 内置截图：选区 / 整屏 / 窗口 |

**窗口、多显示器与工作区**

| 键 | 作用 |
|---|---|
| `Mod+Q` | 关闭当前窗口 |
| `Mod+H/J/K/L` 或 `Mod+方向键` | 切换焦点：左/下/上/右（`scrolling` 平铺左右按列聚焦；浮窗方向未命中时优先循环同态浮窗，单浮窗再切平铺） |
| `Mod+Shift+V` | 在平铺与浮窗之间切换焦点（同工作区） |
| `Mod+Ctrl+H/J/K/L` 或 `Mod+Ctrl+方向键` | 移动窗口（`scrolling` 平铺左右换列；浮窗贴工作区边缘） |
| `Mod+Shift+H/J/K/L` 或 `Mod+Shift+方向键` | 切换焦点到左/下/上/右显示器 |
| `Mod+Shift+Ctrl+H/J/K/L` 或 `Mod+Shift+Ctrl+方向键` | 将当前窗口移至左/下/上/右显示器 |
| `Mod+1..9` / `Mod+Ctrl+1..9` | 切换到工作区 1–9 / 将窗口静默移至工作区 1–9（`follow = false`，不跟随） |
| `Mod+U` / `Mod+I` 或 `Mod+Page_Up` / `Mod+Page_Down` | 切换到上/下一个工作区（加 `Ctrl` 将窗口静默移至上/下一个工作区，`follow = false`） |
| `Mod+Alt+U` / `Mod+Alt+I` | 将当前焦点窗口移至上/下一个工作区并跟随焦点（`movetoworkspace`，`follow = true`） |
| ``Mod+` `` / ``Mod+Shift+` `` | 显示/隐藏全局便签（`special:scratch`）/ 将窗口静默移入便签（`follow = false`，不弹出） |

**布局、尺寸、浮动与分组**

| 键 | 作用 |
|---|---|
| `Mod+Alt+X` | 按当前工作区循环切换布局（`scrolling` → `dwindle` → `master` → `monocle`） |
| `Mod+,` / `Mod+.` | 将窗口并入当前列 / 弹出当前列（`scrolling` 布局） |
| `Mod+[` / `Mod+]` | 智能并入或弹出左/右相邻列（`scrolling` 布局） |
| `Mod+R` / `Mod+Shift+R` | 切换下/上一个列宽预设（`scrolling`）；`Mod+R` 在 `dwindle` 切分割、`master` 交换主窗 |
| `Mod+F` / `Mod+Shift+F` / `Mod+Ctrl+F` | 最大化 / 全屏 / 扩展列宽至可用空间（`scrolling`）。允许应用激活窗口，忽略应用发起的最大化请求（含标题栏按钮），保留 F11 和视频全屏。 |
| `Mod+C` / `Mod+Ctrl+C` | 居中当前浮窗或 `scrolling` 活动列 / 适配可见列（`scrolling`） |
| `Mod+-` / `Mod+=`（加 `Shift` 调高度） | 增量缩小/放大宽度（浮窗及其他布局 ±40px，`scrolling` 平铺 ±10% 列宽）或高度（±40px），支持长按连发 |
| `Mod+X` / `Mod+Shift+X` | 切换浮动 / 热切换新窗口默认浮动（居中）或平铺（含通知） |
| `Mod+W` | 切换窗口分组（标签页组） |
| `Mod+Tab` / `Mod+Shift+Tab` | 组内切换下一个 / 上一个标签页 |

**鼠标与触控板手势**

| 键 / 手势 | 作用 |
|---|---|
| `Mod+左键拖动` / `Mod+右键拖动` | 拖动移动窗口 / 拖动调整窗口大小 |
| `Mod+滚轮上下`（加 `Ctrl` 移窗） | 切换上/下一个工作区 / 将当前窗口静默移至上/下一个工作区（`follow = false`） |
| `Mod+鼠标侧滚轮左右` 或 `Mod+Shift+滚轮上下` | 切换当前桌面窗口（浮窗循环切窗并置顶，平铺按列/方向切焦点） |
| `Mod+Ctrl+鼠标侧滚轮左右` | 左右移动窗口或交换列（`scrolling` 布局为换列） |
| `三指左右滑动`（触控板） | 切换上/下一个工作区（离散触发、非 1:1，需达到滑动阈值防误触） |
| `四指左右滑动`（触控板） | 切换当前工作区窗口（离散触发、非 1:1；浮窗循环切窗并置顶，平铺按列/方向切焦点） |
| `三指上滑` / `三指下滑`（触控板） | 打开 Noctalia 窗口切换器 / 切换全局便签（`special:scratch`，离散触发） |

**显示、媒体与会话**

| 键 | 作用 |
|---|---|
| `Mod+P` / `Mod+Shift+P` | 循环切换当前拓扑可用显示档位 / 熄屏 |
| `Mod+Shift+E` / `Ctrl+Alt+Delete` | 退出会话（优先 `uwsm stop`，回退 `hyprctl dispatch exit`） |
| `XF86AudioRaiseVolume` / `LowerVolume` / `Mute` / `MicMute` | 音量 ±2%（上限 150%，连发）/ 扬声器静音 / 麦克风静音（锁屏可用） |
| `XF86MonBrightnessUp` / `Down` | 亮度升高 / 降低（`noctalia msg brightness-up/down`，不再用 brightnessctl；锁屏可用、连发） |
| `Ctrl+Alt+Left/Right` 或 `XF86AudioPrev/Next/Play/Pause/Stop` | 媒体上/下一曲及播放/暂停/停止控制（`XF86*` 锁屏可用） |

截图统一走 Noctalia 5.8 内置：`Mod+Shift+S` 与 `Print` 调 `noctalia msg screenshot-region` 做区域截图（`[shell.screenshot]` 配置 `confirm_region = true`、`annotate = true`、`skip_annotate_on_copy_save = true`、`save_to_file = false`：框选后可微调并选择直接复制到剪贴板、按 `Ctrl+S` 存盘到 `~/Pictures/Screenshots` 或进入标注，直接复制/保存时跳过标注且默认不自动落盘），`Ctrl+Print` / `Alt+Print` 分别调 `screenshot-fullscreen` / `screenshot-window`；`noctalia msg screenshot-annotate` 仍可作为显式实时标注命令使用但不再绑定。旧的 `screenshot-annotate` / `satty` 链路已随 Niri 退役归档；`grim` 与 `slurp` 保留为 `xdg-desktop-portal-hyprland` Screenshot 后端依赖（`grim` 必需，`slurp` 用于交互选区），不再用于 Noctalia 快捷键截图。

Hyprland 的 Portal 路由定义在 [`xdg-desktop-portal/hyprland-portals.conf`](xdg-desktop-portal/hyprland-portals.conf)：文件选择走 `luciole;gtk;`，访问授权与通知走 `gtk;`，截图 / 录屏 / 全局快捷键全部走原生 `hyprland;`。旧的 `niri-portals.conf` 与 `niri-screenshare` 生成的通用 `portals.conf` 已退役，由迁移按哈希清理。 [Manggo 安装与故障处理](docs/manggo.md) · [历史屏幕共享验收（Niri，已归档）](archive/niri-kanshi/docs/screencast-acceptance.md)

tmux：前缀 `Ctrl+x`（连按两次透传字面 `Ctrl+x`；已移除副前缀 `Ctrl+b` 以避免与 Pi 冲突）。开启 `extended-keys`，配合 Kitty 以 CSI u 发送组合键实现无前缀高频快捷键：`Ctrl+1~9` 直切窗口、`Ctrl+Tab` / `Ctrl+Shift+Tab` 切换上/下窗口、`Alt+t` 新建窗口、`Alt+w` 关闭当前 pane、`Alt+h/j/k/l` 切换 pane、`Alt+-` / `Alt+\` 上下/左右分屏。默认开鼠标，选中即通过 OSC 52 复制到系统剪贴板。

nvim：

`<leader>` 是空格。以下快捷键在普通模式使用：编辑后先按 `Esc`，再依次按空格和后续键（默认两键间隔不超过一秒，无需按住空格）。

| 类别 | 键 |
|---|---|
| 基础 | `t` 开关目录树，`<leader>e` 打开或聚焦目录树，`1`-`9` 切 buffer，`gt`/`gT` 下一个/上一个，`w`/`q` 保存/退出，`<C-_>` 注释，`<Esc>` 清搜索高亮 |
| 窗口 | `<C-h/j/k/l>` 移到左/下/上/右窗口；`<leader>ww` 循环切换，`<leader>ws`/`<leader>wv` 横分/竖分，`<leader>wc` 关闭，`<leader>wo` 只留当前窗口，`<leader>w=` 等宽等高 |
| 模糊搜索 | `<leader>ff` 文件名，`<leader>fs` 全局搜内容，`<leader>fb` buffer，`<leader>fh` 最近文件，`<leader>fg` git 改动 |
| LSP | `gd` 定义，`gr` 引用，`K` 悬停，`<leader>rn` 重命名，`<leader>ca` code action，`<leader>af` 格式化，`[g`/`]g` 诊断 |
| Git | `gn`/`gp` 上下 hunk，`<leader>gb` blame，`<leader>gp` 预览，`<leader>gr` 重置 |

Orca 内的 `Ctrl+W` 会关闭应用标签页，窗口操作使用上面的 `<leader>w…`；例如 `Esc` → 空格 → `e` 可从文件回目录树，树已关闭时也会打开。

补全 nvim-cmp + pyright；保存时 conform.nvim 调 black + isort；诊断只显示 ERROR。Markdown / rst / diff 不做全局行尾空白清理，保留有语义的空格。

## 终端与文件浏览

- `Super+T` 打开 Kitty。关闭退出确认与提示音（`enable_audio_bell no`），并将 `Ctrl+1~9` 与 `Ctrl+Tab` / `Ctrl+Shift+Tab` 以 CSI u 发给 tmux；用 `Ctrl` + 左键单击纯文本 URL 或 OSC 8 超链接，交给系统默认处理器。字体、透明度、模糊和鼠标设置在 `kitty/kitty.conf`，配色由 Noctalia 管理。 [终端切换与回退](docs/kitty-terminal.md)
- 交互式 Zsh 有 `eza` 时，`ls` 显示表头、颜色和 Nerd Font 图标，目录优先。`la` 含隐藏项，`ll` 还显示 `.` 和 `..`。`command ls` 可以直接使用 GNU `ls`。
- `Ctrl+T` 用 `fzf` 搜文件和目录。文件右侧预览前 200 行，使用 `bat` 高亮，目录则显示内容列表。已打开的 tmux 窗格用 `source ~/.zshrc` 加载更新。
- Oh My Pi 的 `omp` 补全优先用软件包提供的版本。
- `git diff` 在交互终端用 Delta 显示行号，终端宽度达到 120 列时左右对照。Git 会查找 `PATH` 和 `~/.local/bin/delta`，找不到时输出原始差异。
- `Super+E` 用 `luciole` 打开文件管理器窗口，可从侧栏查看、挂载和弹出可移动设备，也支持鼠标拖拽。需要在终端浏览时可以运行 `yazi`，`s` 搜文件名，`Shift+S` 搜文件内容。
- 应用通过 Portal 请求打开或保存文件时由 Luciole 提供对话框（`FileChooser=luciole;gtk;`，GTK 作为后备）。`environment.d/gtk-portal.conf` 让 GTK3（含 Chrome、Firefox、Electron）与 GTK4 应用都改走 Portal，重新登录后生效。 [Hyprland Portal 路由](docs/manggo.md#hyprland-portal-路由)

## 装机

```shell
# 1. 取仓库
git clone https://github.com/TS2Kk/dotfiles && cd dotfiles

# 2. 装包（以 packages/official.txt 与 packages/foreign.txt 为单一来源）
./tool/mycfg-pkgs install   # 只打印补齐命令，不执行；按提示用 pacman/yay 安装
# 非官方前置：AUR 的 oh-my-zsh-git（提供 /usr/share/oh-my-zsh）等按清单安装
# powerlevel10k / zsh-autosuggestions / zsh-syntax-highlighting 放在 ~/.oh-my-zsh/custom/（git clone）

# 3. 安装配置
./install.sh            # 只打印计划
./install.sh --apply    # 真正写入（root 条目仍只打印 sudo 命令）

# 4. 收尾
./tool/mycfg-post           # 只打印后续步骤和计划，不改运行态
./tool/mycfg-post --apply   # 在用户图形会话中执行：修复权限与 tmux 链接、关闭 GTK 最近文件记录；Noctalia IPC 可用时定向合并顶栏入口、防休眠快捷项并移除 niri 主题模板，先备份。systemctl 命令仍需自己跑
```

`install.sh --apply` 结尾只以计划模式运行收尾，不会自动做 Noctalia IPC 合并；要落地必须在安装后单独运行 `./tool/mycfg-post --apply`。

若 `~/.tmux.conf` 或 `~/.tmux.conf.local` 已有其他配置，收尾脚本会保留原文件，执行其余收尾步骤，并提示 tmux 链接待处理。需要切换到仓库的 tmux 配置时，可以先备份并移走冲突的入口，再运行 `./tool/mycfg-post --apply`。

`install.sh` 不会碰 `archive/`。装完想确认有没有漏同步：

```shell
./tools/check-sync.sh          # 全量
./tools/check-sync.sh hypr     # 只看匹配项
```

`install.sh --apply` 成功后会在 `${XDG_STATE_HOME:-$HOME/.local/state}/my_config/repo` 写入一行 `repo=本次 checkout 的绝对路径`（同目录临时文件原子替换）。已安装的 `mycfg-desktop` 和 Noctalia 面板据此定位仓库，不再默认假设 `~/Projects/dotfiles`。换 checkout 后重新运行新路径的 `./install.sh --apply` 即可重绑，维护页的「工作区」显示实际写入目标和来源；记录指向已移走的目录时会明确报错，不会改写到别的检出。`MYCONFIG_REPO` 仍可单次显式覆盖，旧安装没有记录时继续回退到 `~/Projects/dotfiles`。

安装默认保留 MANIFEST 中标记为 `state` 的已有文件（Noctalia settings、fcitx5 profile，以及 Noctalia 生成的 Hyprland / Alacritty / Kitty 主题），缺失时才初始化。只有明确恢复留档状态时才用 `./install.sh --apply --restore-state`；该选项会覆盖现有状态。

`environment.d/` 里的变量要重新登录才对 Hyprland/uwsm 启动的应用生效。

`install.sh` 的计划和 `--apply` 都会处理默认应用：只给 `mimeapps.list` 里还没有的网页协议（`http`/`https`/`text/html`）、目录和 `mailto` 键补默认，已有用户选择和其他 MIME 组不动。网页统一用已记录在 `packages/foreign.txt` 的 Chrome，目录用 Luciole；本机已有的 `userapp-*` Thunderbird 邮件选择保留，空环境用 `org.mozilla.Thunderbird.desktop`。没有 `xdg-mime` 时该步会提示，不影响其余安装。

greetd 的两个文件（`/etc/greetd/config.toml`、`/etc/pam.d/greetd`）装完都不需要重启 greetd：前者在 greetd 下次启动时读，后者每次认证都重读一遍。**不要在图形会话里跑 `systemctl restart greetd`** —— greeter 会去抢 `vt = 1`，把当前 Hyprland/uwsm 会话挤成 inactive：桌面消失、进程还在，重新登录会被已有会话挡住或直接失败。真要立刻生效，等登出到登录界面之后再重启。万一已经踩了：`loginctl list-sessions` 找到自己那个 seat0 会话，切到另一块 VT 跑 `loginctl activate <会话号>`；同一块 VT 被 greeter 占着就先 `sudo systemctl stop greetd`。

## 迁移

`tool/mycfg-migrate list` 列出待办（无待办时退出码为 3），`tool/mycfg-migrate run` 只打印计划，
确认后用 `tool/mycfg-migrate run --apply` 严格按顺序执行。安装不会自动执行迁移。
成功的迁移在 `${XDG_STATE_HOME:-$HOME/.local/state}/my_config/migrations` 下记录 marker；
可用 `MYCONFIG_STATE_DIR` 覆盖整个目录。失败不记 marker，并停止后续迁移。
配置退役后需要清理旧路径、或有一次性状态修复时写一条迁移，遵守 [迁移约定](migrations/README.md)。

## Pi Agent

### 终端启动

`./install.sh --apply --pi` 会将 `pi/launcher` 安装为 `~/.local/bin/pi`，要求系统 Pi 位于 `/usr/bin/pi`。已有终端若仍命中旧路径，运行 `rehash`（Zsh）或 `hash -r`（Bash），再用 `command -v pi` 确认。

终端启动时，Pi 和子进程使用私有临时目录，只有 `jiti` 子目录链接到 `${XDG_CACHE_HOME:-$HOME/.cache}/pi/jiti`。首次启动或扩展更新后会生成缓存。缓存目录权限不合要求或链接冲突时会警告并禁用当次 Jiti 文件缓存。`PI_OFFLINE=1` 关闭启动版本检查、包更新检查和官方模型目录刷新，也会限制缺失工具和包的自动下载。模型对话仍可联网。手动 `pi update`、`pi install` 以及非终端调用直接使用系统 CLI。需要原始启动行为时可运行 `/usr/bin/pi`。

### 单独更新 Pi 界面扩展

在可信的本地 checkout 中，用个人终端执行 `./install.sh --pi-ui=nvim-sidebar --apply`。脚本先显示实机与仓库的差异，输入 `nvim-sidebar` 确认，其他输入取消。去掉 `--apply` 可只预览。也支持 `boxed-editor`、`hermes-header` 和 `turn-metrics`，每次选一个。更新前仍需审查和测试，界面扩展也能执行代码。

此模式要求清单映射与既有普通文件匹配，拒绝符号链接，使用确认时的快照原子替换为 0644 并逐字节校验。它不运行全量安装、压缩同步或收尾任务。更新后重启 Pi。终端确认用于防误操作，不能验证操作者身份，也不会赋予 Agent 额外权限。

### 同步全部 Pi 文件

只同步 Pi 时运行 `./install.sh --apply --pi`，完成后重启 Pi。已有运行设置和模型目录会保留，`--restore-state` 会重置这些文件。安装和 Magpie 交互会话启动时会同步压缩预算，将 `magpie/codex/gpt-6.3-astra` 的旧 272,000 窗口迁移到 872,000（其他窗口保持原值，基于本机已开启的上游容量），并关闭 `rainyun/*` 的 `supportsOpenAIGrammarTools` 以避免 Rainyun 上游拒绝 `custom_tool_call`。Magpie 重新生成目录后再次同步也会重新应用这些修正。

### 上下文设置

在 Pi 中输入 `/ctx` 打开与 `/guardian` 同样的底部面板。首屏可选择压缩模型，查看当前有效窗口、用量和压缩点，设置自动压缩和费用提示。进入「压缩预算」可修改当前模型的触发百分比与近期保留量。Magpie 模型恢复默认时重新应用分档策略，其他模型按 Pi 报告的上下文窗口计算预算，恢复默认时移除该模型的覆盖并继承全局预算，无需 `models.json`。用 ↑↓ 或 j/k 移动，Enter 确认，Esc 逐级返回。菜单显示的全局开关可能被项目设置覆盖。修改预算或模型目录后重启 Pi。侧边栏显示触发比例和距阈值的剩余量，压缩后等下一轮回复再计量。压缩记录列出当前分支最近五次摘要请求的用量和估算费用。

| 上下文窗口 | 超过窗口比例时压缩 | 近期原文目标 |
|---|---:|---:|
| 小于 256,000 | 60% | 20,000 |
| 256,000 至 499,999 | 60% | 40,000 |
| 500,000 至 999,999 | 55% | 60,000 |
| 1,000,000 及以上 | 45% | 100,000 |

保留量最多为触发点的一半。运行 `python3 tools/pi-compaction.py` 可只读预览，添加 `--apply` 保存。脚本按完整模型 ID 更新 `compaction.modelOverrides`，仅管理与 `mycfgCompactionGenerated` 一致的条目，已有手动覆盖继续生效。Magpie 目录变化后可切换到 Magpie 模型，在 `/ctx` 手动同步。

压缩模型可跟随主会话（原生或结构化），也可选择 Pi 注册表中的任意可用对话模型。按 `/` 搜索完整模型 ID，★ 标记轮换范围内的模型。选定固定模型后按其支持的档位优先使用 low，保留 Pi 的切分和文件追踪，失败时回退原生压缩。保存前需确认所有会话将向该模型发送待压缩历史、工具输出和旧摘要。主会话模型仍由 `/model` 管理。选择后下次压缩生效。长期记忆由 `/memory` 单独管理。

新会话快捷键是 `Alt+Shift+N`。普通选模和轮换会记住全局默认模型，轮换范围可用 `/scoped-models` 管理；启用轮换范围时，新会话会在范围内选取默认模型。

## 测试

运行 `./test/run` 执行 `test/cases/` 下的本地用例；`./test/run --host` 额外检查实机漂移。
可以用 `./test/run --filter manifest` 筛选文件名。失败时看输出中的日志路径，
每个用例的完整 stdout/stderr 都保留在打印的日志目录中。

## 软件包

`packages/official.txt` 是官方仓库的显式安装，`packages/foreign.txt` 是 AUR 或手工编译的，
只记包名不记版本。三档用法：

```bash
./tool/mycfg-pkgs check            # 缺哪些、哪些显式安装的包没记录
./tool/mycfg-pkgs write --apply    # 按当前机器重写清单（默认只预览 diff）
./tool/mycfg-pkgs install          # 打印补齐命令，不执行
```

已作为依赖安装的包也算已安装。未记录只统计两份清单都没列出的显式安装包。

换机器或重装时，先按说明用包管理器安装 Manggo（本机当前为 1.4.2-1，以安装时为准，不固定版本），再运行 `tool/mycfg-pkgs install` 并执行它打印的装包命令。最后运行 `./install.sh`，脚本结尾会提示缺包数量。 [Manggo 安装说明](docs/manggo.md)

这台机器的 `eza` 和 `delta` 位于 `/usr/bin/eza` 与 `/usr/bin/delta`，由官方仓库的 `eza` 和 `git-delta` 提供并由 pacman 管理更新；重装时按 `packages/official.txt` 安装即可。

用户级打包与 AUR 配置：`pacman/makepkg.conf` 关闭默认 `debug` 打包，`yay/config.json` 开启构建后自动清理缓存（`cleanAfter: true`，保留默认 `removemake`），只记录非默认覆盖项以避免本机路径或 yay 版本号漂移。

## 外接显示器（Hyprland 原生 Lua）

| profile | 触发 | 结果 |
|---|---|---|
| `docked-dp1` | 内屏和 DP-1 已连接（默认） | 仅启用 `DP-1`，位置 `0x0` |
| `docked-dp1-dual` | 内屏和 DP-1 已连接（`Mod+P` 切换） | `DP-1` 在左 `0x0`，`eDP-1` 在右 `2560x0`，内屏启用 VRR |
| `docked-dp2` | 内屏和 DP-2 已连接（默认） | `DP-2` 在左 `0x0`，`eDP-1` 在右 `2560x0`，内屏启用 VRR |
| `docked-dp2-external` | 内屏和 DP-2 已连接（`Mod+P` 切换） | 仅启用 `DP-2`，位置 `0x0` |
| `mobile` | 仅内屏已连接 | 启用 `eDP-1`，位置 `0x0`，启用 VRR |

[`hypr/monitors.lua`](hypr/monitors.lua) 监听 `hyprland.start`、`monitor.added`（300ms 防抖）和 `monitor.removed`（1500ms 防抖，防止 DPMS 唤醒时 DisplayPort HPD 瞬断导致输出反复开关）事件自动应用默认档位，按 `Mod+P` 或在 Desktop 面板点击档位按钮（`mycfg-desktop display-switch <profile>` / `display-cycle`）即时切换。kanshi 已退役，`hypr/monitors.lua` 是唯一显示档位管理逻辑。

## Noctalia v5

- 启动：Hyprland `hyprland.start` 自动执行 `noctalia`（见 [`hypr/hyprland.lua`](hypr/hyprland.lua)）；IPC 一律 `noctalia msg ...`（旧的 `qs -c noctalia-shell ipc call ...` 已失效）
- 壁纸与 overview 背景由 Noctalia 绘制，不再依赖 `swaybg` 或 Niri 启动项。
- `~/.config/noctalia/config.toml`：声明式配置——backdrop、启动器/剪贴板面板里把 Tab 映射到 Up/Down、空闲时锁屏/熄屏但不自动挂起的长期默认
- `~/.local/state/noctalia/settings.toml`：运行时状态，**优先级高于 config.toml**。GUI 里改任何设置（换壁纸、调动画、开关组件）都会整份重写它，所以它一直在漂。仓库里的这份是**新装种子**：只在文件缺失时初始化，空闲默认锁屏/熄屏、不自动挂起；已有运行态不会被整份覆盖。改完设置同步进仓库：

  ```shell
  cp ~/.local/state/noctalia/settings.toml noctalia/settings.toml
  ```

- 升级已有机器时，先 `./install.sh --apply` 复制清单文件；它结尾只以计划模式运行 `tool/mycfg-post`，不会合并 Noctalia 运行态。之后单独运行 `./tool/mycfg-post --apply`，才会在 Noctalia IPC 可用时调用 `tool/mycfg-noctalia-entry apply`，定向合并顶栏「桌面管理」入口、退役的防休眠快捷项，并从 `theme.templates.builtin_ids` 移除 `niri`，先写入备份再逐项校验，其他顶栏部件、顺序、布局、模板和快捷方式不动。没有 IPC 时安装仍成功，并打印登录后要跑的命令；不会写整份旧 state。备份默认在 `${XDG_STATE_HOME:-$HOME/.local/state}/my_config/noctalia-entry/`。

- overview 背景要 `backdrop.enabled=true`（config 和 state 两处都要）；Hyprland 的层规则由 [`hypr/rules.lua`](hypr/rules.lua) 提供。
- 声明式的值"不生效"时，先 grep state 那份
- 顶栏左端的 Arch 图标（命名组件 `desktop`，面板内为英文 Desktop）打开独立浮动面板，提供精简的三页视图：Display（Hyprland 实时输出与一键切档）、Integration（只读 Hyprland Portal 状态、主题设置与默认应用）和 Maintenance（工作区与同步/包/迁移检查）。也可运行 `mycfg-desktop open`。控制中心保留 Noctalia 原生防休眠。 [部署与终端命令](docs/desktop-panel.md)
- 空闲到点却没锁屏/熄屏时先看 `~/.cache/noctalia/noctalia.log`：出现 `idle behavior ... suppressed (screensaver inhibit locks=1)` 说明有程序持有 logind idle inhibitor，Noctalia 会跳过该行为，inhibitor 解除后从头重计（设置里「空闲」页的实时状态显示「已抑制空闲：外部来源」）。Chrome 播放音视频属于预期；OMP（oh-my-pi）的 `power.sleepPrevention` 默认 `idle`，agent 回合期间同样持有，`systemd-inhibit --list` 里是 `omp ... idle omp agent session block`。本机已设为 `off`（`omp config set power.sleepPrevention off`，写在 `~/.omp/agent/config.yml`，不由仓库部署，重装后手动再执行）。想立即熄屏按 `Mod+Shift+P`。

## 输入法

fcitx5。`fcitx5/profile` 的留档默认输入法是 `pinyin`，该文件按运行状态管理，普通安装保留实机已有选择；不再收录 `conf/cached_layouts` 缓存。切换键 `Ctrl+Shift`（另保留 `Hangul`），并保留主人常用的 `Alt+Shift`（`ActivateKeys`/`DeactivateKeys`）用于激活/停用中文输入；`Alt+Shift` 与 Hyprland 的 `Alt+Shift+Tab` 反向切窗存在重叠，但为保证日常输入暂保持该绑定。拼写插件 `spell` 已在 `fcitx5/config` 的 `DisabledAddons` 中禁用，避免 Enchant 加载未安装的 nuspell / hspell / libvoikko / aspell 后端时刷告警；拼音与云拼音不受影响，英文候选建议关闭。
云拼音已开启，配置为 `fcitx5/conf/pinyin.conf` 中的 `CloudPinyinEnabled=True`；拼音、繁简转换和标点配置按实机留档。
环境变量在 `/etc/environment`：`QT_IM_MODULE` / `SDL_IM_MODULE` / `GLFW_IM_MODULE` / `XMODIFIERS`；`GTK_IM_MODULE` 是注释掉的——GTK 应用走原生 text-input，不需要它。

## GTK / Electron 暗色

`gtk-3.0/settings.ini` 与 `gtk-4.0/settings.ini` 用 `Adwaita` + `prefer-dark`，`environment.d/gtk-dark.conf` 再给 `GTK_THEME=Adwaita:dark`。

不要写成 `Adwaita-dark`：Electron 会把它当亮色主题，Obsidian / Sidra 就会变白（本机也没装 `gnome-themes-extra`，这个名字没有对应主题目录）。gsettings 里是 `gtk-theme='Adwaita'`、`color-scheme='prefer-dark'`。

## system-files（/etc 与 /usr/local）

只收手工改过、重装系统不会自动生成的东西：

- `/etc/greetd/config.toml` — greeter 命令与会话用户（`vt=1`、`noctalia-greeter-session`）
- `/etc/environment` — 输入法环境变量
- `/etc/keyd/default.conf` — evdev 层 Caps Lock 映射（轻点 Esc / 按住 Ctrl，需 `sudo systemctl enable --now keyd`）
- `/etc/pacman.conf` — multilib、blackarch（清华镜像 + `Required DatabaseOptional TrustedOnly`）、archlinuxcn、arch4edu（后两者继承全局签名策略）
- `/etc/pam.d/greetd` — 末尾追加的 `pam_gnupg` 段（登录时把密码预置给 session 阶段，供 gpg-agent 自动解锁）
- `/etc/systemd/system/clash-verge-service.service`、`/etc/systemd/system/kvm-nat-bypass-routes.service` + `/usr/local/sbin/kvm-nat-bypass-routes.sh`（后者用 `ip rule` 8800/8900 让 `192.168.122.0/24` 的 VM 流量绕开 mihomo TUN）
- `/etc/udev/rules.d/50-nuphy.rules`、`50-vgn-mouse.rules`、`90-micmute-led.rules`

**故意没收**：`/etc/fstab`、`/etc/kernel/cmdline`、`/etc/mkinitcpio.d/linux.preset`、`/etc/mkinitcpio.conf`、`/etc/locale.conf`、`/etc/vconsole.conf` —— 装系统时生成，而且夹带 UUID / PARTUUID 这类本机指纹，备份它们对恢复没有价值（换盘就变），需要时重装时重写即可。`/etc/nftables.conf` 也没收：本机 `nftables.service` 是 disabled + inactive，实际生效的是 firewalld。

## 麦克风静音 LED

ThinkPad Fn+麦克风键默认的 `audio-micmute` trigger 状态不同步，这里用脚本盯 PipeWire 事件手动控 LED：`micmute-led/micmute-led-sync.sh`（装到 `~/.local/bin/`）+ user 服务 + udev 规则。

前提：用户在 `input` 组。踩过的两个坑：

- udev 的 `GROUP=` / `MODE=` 只对 `/dev/` 节点生效，`/sys` 下的 sysfs 属性（LED 的 brightness）必须用 `RUN+=/usr/bin/chmod` + `RUN+=/usr/bin/chgrp`
- systemd 的 `StartLimitIntervalSec` 必须写在 `[Unit]` 段，写在 `[Service]` 会被忽略

## Java / X11 应用

Hyprland 通过 `uwsm` 管理图形会话并直接使用原生 XWayland（`xorg-xwayland`；[`hypr/hyprland.lua`](hypr/hyprland.lua) 中 `xwayland.enabled = true`、`force_zero_scaling = true`），不再需要 `xwayland-satellite`。Hyprland 为会话启动的应用提供 `DISPLAY`（通常为 `:0`，可在会话终端用 `printenv DISPLAY` 核对），HMCL 的包装器 `~/.local/bin/hmcl-bin` 和桌面入口继承该值，并以 `-Dprism.order=sw` 启动 Java。

`environment.d/java-awt.conf` 和 `hmcl-bin` 包装器都为 Java 设置 `_JAVA_AWT_WM_NONREPARENTING=1`，避免 Swing 窗口在非 reparenting 合成器下空白。`environment.d/` 的变量重新登录后生效。

Niri/kanshi 时代固定 X11 编号的旧配置已由历史迁移清理；退役的 Niri 配置见 [`archive/niri-kanshi/`](archive/niri-kanshi/)，不影响 `/home/srk/Projects/niri` 的源码与 Rust 构建依赖。

## CTF 样本沙箱（ctfdbg / ctfrun）

跑来路不明的二进制（题目附件、别人的 exp、AWD 里对手放的样本）等于把家目录、密钥、网络身份一起交出去。这两个是 firejail 包装器，默认只让样本看到它所在的当前目录。

```shell
cd ~/samples/bin/<题目>       # 必须先在样本目录里，别在 ~ 下跑
ctfdbg demo                   # 沙箱里用 pwndbg 调试（裸文件名自动补 ./）
ctfdbg demo -ex 'b *main'     # 后面的参数原样传给 gdb
ctfrun ./chall                # 直接跑样本
ctfrun python3 exp.py         # 跑 exp
ctfrun bash                   # 进沙箱内部看：mount / capsh --print / ls -a ~
ctfrun -n ./chall             # 放开网络（用你的 IP 出去）
```

同一用户在同一实际目录（按 `pwd -P` 解析软链接）、同一联网模式下，`ctfrun` 和 `ctfdbg` 会自动复用同一个具名沙箱；不同目录或不同联网模式使用独立沙箱。跨终端附加时，直接使用 exp 打印的沙箱内 PID：

```shell
# 终端 1：进入题目目录，启动 exp，保持目标进程存活（可在 process() 后 pause()）
ctfrun python3 ./exp_32_m.py

# 终端 2：进入同一题目目录，PID 以 exp 实际输出为准
ctfdbg -q -p 9
```

需要联网时两个命令都加 `-n`；默认断网命令不会加入联网沙箱。最后一个进程退出后沙箱结束，下次自动新建。升级前已运行的旧沙箱需要退出后重开。共享沙箱解决 PID 可见性，附加仍需满足系统 ptrace 权限。

默认断网下仍保留 `LibcSearcher` 需要的 `libc.rip:443`：`ctfrun` 在 `/run/user/$UID` 建一个 Unix socket 宿主 helper，只放行 `CONNECT libc.rip:443` 并转发到本机 `127.0.0.1:7897` 代理；沙箱内通过临时 `PYTHONPATH` 的 `sitecustomize.py` 把 Python 对代理端口的连接接到该 Unix socket。不监听沙箱内 TCP，也不改变样本退出码；其它域名和直连一律失败，宿主代理未启动时退回完全断网（`LibcSearcher` 会报错）。

| 参数 | 作用 | 代价 / 注意 |
|---|---|---|
| `--whitelist=$(pwd)` | 家目录换成空 tmpfs，只挂当前目录 | 看不到 `~/.ssh`、`~/.hermes`、`~/Documents` |
| `--net=none`（默认） | 只留 loopback；Python 经宿主代理仅放行 `libc.rip:443`（LibcSearcher 可用），需要完整联网时加 `-n` | 其它目标仍断网 |
| `--private-tmp` / `--private-dev` | 私有 `/tmp`、精简 `/dev` | 样本写的临时文件退出即消失 |
| `--nodbus` | 不给 session dbus | 剪贴板 / 通知 / secret service 都用不了 |
| `--nosound` `--no3d` | 无音频 / 3D 设备 | — |
| `--caps.drop=all` / `--nonewprivs` / `--seccomp` | 丢能力、禁提权、拦危险 syscall | 极少数样本会被拦，属正常 |
| `--rlimit-nproc=2000` | 进程数上限 | 防 fork 炸弹拖死机器 |
| `--allow-debuggers` | 放行 ptrace | 必须开，否则 gdb 用不了 |

zsh 补全在 `local/completions/_ctfrun`（两个脚本共用，靠 `#compdef ctfrun ctfdbg`）。按脚本自己的解析顺序给候选：命令之前只补 `-n/--net/--no-net/-h/--help`，第一个词补当前目录里可执行的文件 + PATH 里的外部命令（`ctfrun python3 exp.py`），再往后原样透传只补文件名——`ctfrun ./chall -n` 里那个 `-n` 是给样本的，所以不会当自己的选项补出来。

系统目录（`/usr` `/lib` `/etc`）仍可见但只读——动态链接的程序必须读到 libc / ld.so 才能跑，把它们也藏起来程序根本起不来。

安全性边界：和 docker 同一批内核机制（namespace + seccomp + caps），**挡不住内核 0day**；当前目录可写，别把唯一原件放进去跑；联网档下样本以你的网络身份对外发流量；默认断网档下样本仍可经宿主代理访问 `libc.rip`（仅此一个目标）。

## Pi Telegram（已封存）

Pi Telegram 远程入口（`pi-telegram/`、`local/bin/pi-telegram-daemon` 与 `systemd/user/pi-telegram.service*`）已停用并封存至 [`archive/pi-telegram/`](archive/pi-telegram/)，不再随 `MANIFEST.tsv` 部署；本机残留托管文件可由迁移 `migrations/20261225160000-retire-pi-telegram.sh` 按哈希安全清理。

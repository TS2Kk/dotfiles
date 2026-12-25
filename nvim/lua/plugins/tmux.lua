return {
  -- Seamless nvim <-> tmux navigation and integration
  {
    "aserowy/tmux.nvim",
    event = "VeryLazy",
    opts = {
      -- Ctrl-hjkl 在 nvim 窗口和 tmux pane 之间无缝切换
      navigation = {
        enable_default_keybindings = true,
      },
      -- 禁用默认 Alt-hjkl 缩放（由 tmux 占用）；窗口缩放使用 keymaps.lua 中的 Ctrl-方向键
      resize = {
        enable_default_keybindings = false,
      },
      -- 剪贴板同步
      copy_sync = {
        enable = true,
      },
    },
  },
}

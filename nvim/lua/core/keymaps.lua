local map = vim.keymap.set
local function opts(desc)
  return { noremap = true, silent = true, desc = desc }
end

-- Window navigation
map("n", "<C-h>", "<C-w>h", opts("Go to left window"))
map("n", "<C-j>", "<C-w>j", opts("Go to lower window"))
map("n", "<C-k>", "<C-w>k", opts("Go to upper window"))
map("n", "<C-l>", "<C-w>l", opts("Go to right window"))

-- Window commands without Ctrl-W (Orca 把 <C-w> 当成"关闭标签页", 传不到 nvim)
local function wincmd(keys)
  return function() vim.cmd.wincmd(keys) end
end
map("n", "<leader>ww", wincmd("w"), opts("Cycle windows")) -- 循环切换窗口
map("n", "<leader>ws", wincmd("s"), opts("Split below")) -- 横向分屏
map("n", "<leader>wv", wincmd("v"), opts("Split right")) -- 纵向分屏
map("n", "<leader>wc", wincmd("c"), opts("Close window")) -- 关闭当前窗口
map("n", "<leader>wo", wincmd("o"), opts("Keep only current window")) -- 只保留当前窗口
map("n", "<leader>w=", wincmd("="), opts("Equalize window sizes")) -- 等宽等高

-- Window resize
map("n", "<C-Up>", ":resize -2<CR>", opts("Decrease window height"))
map("n", "<C-Down>", ":resize +2<CR>", opts("Increase window height"))
map("n", "<C-Left>", ":vertical resize -2<CR>", opts("Decrease window width"))
map("n", "<C-Right>", ":vertical resize +2<CR>", opts("Increase window width"))

-- Visual indent
map("v", "<", "<gv", opts("Indent left"))
map("v", ">", ">gv", opts("Indent right"))

-- Move lines in visual mode
map("v", "J", ":m '>+1<CR>gv=gv", opts("Move selection down"))
map("v", "K", ":m '<-2<CR>gv=gv", opts("Move selection up"))

-- Buffer navigation (1-9 jump)
for i = 1, 9 do
  map("n", tostring(i), ":BufferLineGoToBuffer " .. i .. "<CR>", opts("Go to buffer " .. i))
end
map("n", "gt", ":BufferLineCycleNext<CR>", opts("Next buffer"))
map("n", "gT", ":BufferLineCyclePrev<CR>", opts("Previous buffer"))
map("n", "<leader>bd", function()
  require("snacks").bufdelete()
end, opts("Delete buffer"))

-- Quick save / quit
map("n", "w", ":w<CR>", opts("Save file"))
map("n", "q", ":q<CR>", opts("Quit window"))

-- Comment (Ctrl+/)
map("n", "<C-_>", "gcc", { remap = true, silent = true, desc = "Toggle line comment" })
map("v", "<C-_>", "gc", { remap = true, silent = true, desc = "Toggle selection comment" })

-- Nvim-tree: t 切换打开/关闭；<Space>e 只聚焦/打开树，不关闭（不经过 Ctrl-W）
map("n", "t", ":NvimTreeToggle<CR>", opts("Toggle file explorer"))
map("n", "<leader>e", ":NvimTreeFocus<CR>", opts("Focus file explorer"))

-- fzf-lua
map("n", "<leader>ff", ":FzfLua files<CR>", opts("Find files"))
map("n", "<leader>fs", ":FzfLua live_grep<CR>", opts("Live grep"))
map("n", "<leader>fb", ":FzfLua buffers<CR>", opts("Find buffers"))
map("n", "<leader>fh", ":FzfLua oldfiles<CR>", opts("Recent files"))
map("n", "<leader>fg", ":FzfLua git_status<CR>", opts("Git status"))
map("n", "<leader>fc", ":FzfLua git_commits<CR>", opts("Git commits"))
map("n", "<leader>ft", ":TodoFzfLua<CR>", opts("Find TODOs"))

-- Format (conform.nvim)
map("n", "<leader>af", function() require("conform").format({ async = true }) end, opts("Format buffer"))

-- Gitsigns
map("n", "gn", ":Gitsigns next_hunk<CR>", opts("Next git hunk"))
map("n", "gp", ":Gitsigns prev_hunk<CR>", opts("Previous git hunk"))
map("n", "<leader>gb", ":Gitsigns blame_line<CR>", opts("Blame line"))
map("n", "<leader>gB", ":Gitsigns toggle_current_line_blame<CR>", opts("Toggle inline blame"))
map("n", "<leader>gp", ":Gitsigns preview_hunk<CR>", opts("Preview git hunk"))
map("n", "<leader>gr", ":Gitsigns reset_hunk<CR>", opts("Reset git hunk"))

-- Kitty forwards clipboard images as CSI-u Ctrl+Shift+V; Markdown overrides locally.
map({ "n", "i" }, "<C-S-v>", function() end, opts("Ignore image paste outside Markdown"))

-- Markdown preview
map("n", "<leader>mp", ":MarkdownPreview<CR>", opts("Markdown browser preview"))

-- UI / Notifications
map("n", "<leader>un", function()
  require("snacks").notifier.hide()
end, opts("Dismiss notifications"))
map("n", "<leader>uh", function()
  require("snacks").notifier.show_history()
end, opts("Notification history"))

-- Clear search highlight
map("n", "<Esc>", ":nohlsearch<CR>", opts("Clear search highlight"))

-- Snippet jump (Ctrl+l / Ctrl+h)
map({ "i", "s" }, "<C-l>", function()
  local luasnip = require("luasnip")
  if luasnip.expand_or_jumpable() then
    luasnip.expand_or_jump()
  end
end, { silent = true, desc = "Snippet expand or jump forward" })
map({ "i", "s" }, "<C-h>", function()
  local luasnip = require("luasnip")
  if luasnip.jumpable(-1) then
    luasnip.jump(-1)
  end
end, { silent = true, desc = "Snippet jump backward" })

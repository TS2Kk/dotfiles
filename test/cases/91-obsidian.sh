#!/usr/bin/env bash
set -euo pipefail
source "$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)/../lib/base-test.sh"
require_command nvim
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
mkdir -p "$tmp/vault/.obsidian" "$tmp/vault/notes" "$tmp/vault/docs"
export VAULT="$tmp/vault" NVIM_LOG_FILE="$tmp/nvim.log" DOTFILES="$ROOT"
# Use a private clipboard fixture, including embedded NUL and CRLF bytes.
cat > "$tmp/wl-paste" <<'SH'
#!/bin/sh
case "$2" in
  --list-types) echo "${TEST_MIME:-image/png}" ;;
  --type) if [ "$3" = text/plain ]; then printf 'plain'; else printf '\211PNG\r\n\032\n\000data'; fi ;;
  *) exit 1 ;;
esac
SH
chmod +x "$tmp/wl-paste"
cat > "$tmp/check.lua" <<'LUA'
local root = vim.env.VAULT
local module = dofile(vim.env.DOTFILES .. '/nvim/lua/core/obsidian.lua')
local function config(folder, format, md)
  local cfg = { attachmentFolderPath = folder, newLinkFormat = format, useMarkdownLinks = md }
  vim.fn.writefile({ vim.json.encode(cfg) }, root .. '/.obsidian/app.json')
end
local file = root .. '/notes/current.md'
vim.cmd.edit(file)
module.attach(0)
local paste = assert(vim.fn.maparg('<leader>mv', 'n', false, true).callback)
local warning
vim.notify = function(msg) warning = msg end
os.date = function() return 'Pasted image 20260101000000' end
local function run()
  vim.api.nvim_set_current_line('')
  warning = nil
  paste()
  return vim.api.nvim_get_current_line()
end
config('附件', 'absolute', false)
local name = 'Pasted image 20260101000000.png'
assert(run() == '![[附件/' .. name .. ']]', warning)
assert(run() == '![[附件/Pasted image 20260101000000 1.png]]', warning)
local path = root .. '/附件/' .. name
vim.fn.setreg('"', 'local text')
vim.api.nvim_set_current_line('')
vim.api.nvim_feedkeys('p', 'mx', false)
assert(vim.api.nvim_get_current_line() == 'local text')
vim.g.clipboard = { name = 'test', copy = { ['+'] = function() end, ['*'] = function() end },
  paste = { ['+'] = function() return { { 'unexpected' }, 'v' } end, ['*'] = function() return {} end } }
vim.opt.clipboard = 'unnamedplus'
for _, key in ipairs({ 'p', '"+p', '<C-S-v>' }) do
  vim.api.nvim_set_current_line('')
  vim.api.nvim_feedkeys(vim.keycode(key), 'mx', false)
  assert(vim.api.nvim_get_current_line():match('^!%[%[附件/Pasted image .+%.png%]%]$'), key)
end
vim.opt.clipboard = ''
vim.fn.setreg('a', 'named')
vim.api.nvim_set_current_line('')
vim.api.nvim_feedkeys('"ap', 'mx', false)
assert(vim.api.nvim_get_current_line() == 'named')
assert(module.resolve(file, name) == path and module.resolve(file, '附件/' .. name) == path)
local fd = assert(io.open(path, 'rb'))
assert(fd:read('*a') == '\137PNG\r\n\26\n\0data'); fd:close()
config('Other assets', 'relative', true)
assert(run() == '![](../Other%20assets/Pasted%20image%2020260101000000.png)', warning)
assert(module.resolve(file, '../Other assets/' .. name) == root .. '/Other assets/' .. name)
config('./media', 'shortest', false)
assert(run() == '![[notes/media/' .. name .. ']]', warning)
assert(module.resolve(file, name) == root .. '/notes/media/' .. name)
config('../outside', 'absolute', false)
assert(run() == '' and warning and not vim.uv.fs_stat(root .. '/../outside'))
assert(vim.uv.fs_symlink(root .. '/..', root .. '/escape'))
config('escape/subdir', 'absolute', false)
assert(run() == '' and warning and not vim.uv.fs_stat(root .. '/../subdir'))
vim.env.TEST_MIME = 'text/plain'
assert(run() == 'plain', warning)
vim.api.nvim_set_current_line('')
vim.fn.setreg('"', 'text')
vim.api.nvim_feedkeys('2p', 'mx', false)
assert(vim.api.nvim_get_current_line() == 'texttext')
config('附件', 'absolute', false)
vim.fn.writefile({ '# Test', '## Heading' }, root .. '/docs/中文 Name.md')
local ctx = { bufnr = 0, cursor_before_line = '[[', cursor_after_line = ']]' }
local items
module.source:complete({ context = ctx }, function(result) items = result end)
assert(#items == 1 and items[1].insertText == 'docs/中文 Name')
local jump = assert(vim.fn.maparg('<leader>mo', 'n', false, true).callback)
for _, text in ipairs({ '[[docs/中文 Name#Heading|alias]]', '[alias](docs/中文%20Name.md#Heading)' }) do
  vim.api.nvim_set_current_line(text)
  jump()
  assert(vim.api.nvim_buf_get_name(0) == root .. '/docs/中文 Name.md' and vim.fn.line('.') == 2, warning)
  vim.cmd('buffer #')
end
assert(module.resolve(vim.fs.dirname(root) .. '/other.md', name) == nil)
LUA
PATH="$tmp:$PATH" LC_ALL=C.UTF-8 nvim --headless -u NONE -i NONE -l "$tmp/check.lua" || fail 'Obsidian 附件、配置识别和双链'
pass 'Obsidian 附件、配置识别和双链'

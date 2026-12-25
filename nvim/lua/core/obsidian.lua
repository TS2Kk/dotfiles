-- Vault-relative paths are independent of Neovim's working directory.
local M = {}
local api, uv = vim.api, vim.uv

local function vault(file)
  if file == "" then return end
  return vim.fs.root(file, ".obsidian")
end

local function settings(root)
  local path = root .. "/.obsidian/app.json"
  if not uv.fs_stat(path) then return {} end
  local cfg = vim.json.decode(table.concat(vim.fn.readfile(path), "\n"))
  assert(type(cfg) == "table", "Invalid Obsidian app.json")
  return cfg
end

local function attachment_dir(root, file, cfg, create)
  local folder = cfg.attachmentFolderPath or "/"
  if folder == "/" or folder == "" then return root end
  local dir = root
  if folder == "." or vim.startswith(folder, "./") then
    dir, folder = vim.fs.dirname(file), folder:sub(3)
    local real = assert(uv.fs_realpath(dir), "Note directory does not exist")
    local base = assert(uv.fs_realpath(root))
    assert(real == base or vim.startswith(real, base .. "/"), "Note directory outside vault")
  end
  assert(not vim.startswith(folder, "/"), "Expected a vault-relative attachment folder")
  for part in folder:gmatch("[^/]+") do
    assert(part ~= ".." and part ~= ".obsidian" and part ~= ".git", "Unsafe attachment folder")
    dir = dir .. "/" .. part
    local stat = uv.fs_lstat(dir)
    if not stat and create then
      assert(uv.fs_mkdir(dir, 493))
    elseif stat then
      assert(stat.type == "directory", "Invalid attachment folder or symlink")
    end
  end
  return dir
end

local function files(root, notes)
  local paths = {}
  for name, kind in vim.fs.dir(root, { depth = math.huge, skip = function(path)
    return not vim.startswith(vim.fs.basename(path), ".")
  end }) do
    if kind == "file" and not vim.startswith(vim.fs.basename(name), ".")
      and (not notes or name:sub(-3) == ".md") then
      paths[#paths + 1] = name
    end
  end
  return paths
end

local function relative(from, to)
  local prefix = ""
  while not vim.startswith(to, from .. "/") do
    if from == "/" then return prefix .. to:sub(2) end
    from, prefix = vim.fs.dirname(from), prefix .. "../"
  end
  return prefix .. to:sub(#from + 2)
end

local function link_path(root, file, path, cfg, unique)
  if cfg.newLinkFormat == "relative" then return relative(vim.fs.dirname(file), root .. "/" .. path) end
  if (cfg.newLinkFormat or "shortest") == "shortest" and unique then return vim.fs.basename(path) end
  return path
end

function M.resolve(file, src)
  if src:match("^[/~]") or src:find("://", 1, true) then return end
  local root = vault(file)
  if not root then return end
  local function readable(path)
    local real = uv.fs_realpath(path)
    if real and vim.startswith(real, uv.fs_realpath(root) .. "/") and vim.fn.filereadable(real) == 1 then return real end
  end
  local nearby = readable(vim.fs.dirname(file) .. "/" .. src)
  local absolute = readable(root .. "/" .. src)
  if absolute and not nearby then return absolute end
  local ok, cfg = pcall(settings, root)
  if not ok then return nearby or absolute end
  if absolute and cfg.newLinkFormat == "absolute" and src:find("/", 1, true) then return absolute end
  if nearby or absolute then return nearby or absolute end
  if not src:find("/", 1, true) then
    local valid, dir = pcall(attachment_dir, root, file, cfg, false)
    if valid then return readable(dir .. "/" .. src) end
  end
end

local function clipboard_with_timeout(timeout_ms, ...)
  local result = vim.system({ "wl-paste", "--no-newline", ... }):wait(timeout_ms)
  assert(result.code == 0 and result.stdout, "Cannot read Wayland clipboard")
  return result.stdout
end

local function clipboard(...)
  return clipboard_with_timeout(2500, ...)
end

local function clipboard_types()
  local types = {}
  for mime in clipboard_with_timeout(250, "--list-types"):gmatch("[^\r\n]+") do types[mime] = true end
  return types
end

local function markdown_link(target)
  return "![](" .. target:gsub("[%% #%?()%[%]<>+]", function(c) return ("%%%02X"):format(c:byte()) end) .. ")"
end

local function paste()
  assert(vim.bo.filetype == "markdown", "Clipboard images are only supported in Markdown")
  local file = api.nvim_buf_get_name(0)
  assert(file ~= "", "Save the Markdown file before pasting images")
  file = vim.fs.normalize(vim.fs.abspath(file))
  assert(vim.bo.modifiable and not vim.bo.readonly, "Note is read-only")
  local types = clipboard_types()
  local ext
  for _, format in ipairs({ "png", "jpeg", "webp", "gif" }) do
    if types["image/" .. format] then ext = format; break end
  end
  if not ext then
    local mime = types["text/plain;charset=utf-8"] and "text/plain;charset=utf-8" or "text/plain"
    assert(types[mime], "Clipboard has no supported image or text")
    api.nvim_paste(clipboard("--type", mime), true, -1)
    return
  end
  local data = clipboard("--type", "image/" .. ext)
  assert(#data > 0, "Empty clipboard image")
  local root = vault(file)
  local cfg, dir
  if root then
    cfg = settings(root)
    dir = attachment_dir(root, file, cfg, true)
  else
    dir = vim.fs.dirname(file)
    local stat = dir and uv.fs_stat(dir)
    assert(stat and stat.type == "directory", "Markdown directory does not exist")
  end
  local stem = os.date("Pasted image %Y%m%d%H%M%S")
  local name, path, fd, err, code
  for i = 0, 999 do
    name = stem .. (i == 0 and "" or " " .. i) .. "." .. ext
    path = dir .. "/" .. name
    fd, err, code = uv.fs_open(path, "wx", 420)
    if fd or code ~= "EEXIST" then break end
  end
  assert(fd, err)
  local written, reason = uv.fs_write(fd, data, 0)
  local closed = uv.fs_close(fd)
  if not closed or written ~= #data then
    uv.fs_unlink(path)
    error(reason or "Incomplete image write")
  end
  local ok, failure = pcall(function()
    local link
    if root then
      local unique = true
      if (cfg.newLinkFormat or "shortest") == "shortest" then
        for _, other in ipairs(files(root)) do
          if vim.fs.basename(other) == name and root .. "/" .. other ~= path then unique = false; break end
        end
      end
      local target = link_path(root, file, path:sub(#root + 2), cfg, unique)
      link = cfg.useMarkdownLinks and markdown_link(target) or "![[" .. target .. "]]"
    else
      link = markdown_link(name)
    end
    assert(api.nvim_paste(link, false, -1), "Paste cancelled")
  end)
  if not ok then uv.fs_unlink(path); error(failure) end
end

local function jump()
  local file = api.nvim_buf_get_name(0)
  local root = assert(vault(file))
  local col = api.nvim_win_get_cursor(0)[2] + 1
  local line, link = api.nvim_get_current_line()
  for start, text, stop in line:gmatch("()%[%[([^%]]+)%]%]()") do
    if start <= col and col < stop then link = text:match("^[^|]*"); break end
  end
  local markdown = not link
  if markdown then
    for start, text, stop in line:gmatch("()%[[^%]]*%]%(([^)]+)%)()") do
      if start <= col and col < stop then link = text; break end
    end
  end
  assert(link and not link:match("^%a[%w+.-]*:"), "Place the cursor on a local note or image link")
  local path, heading = link:match("^([^#]*)#?(.*)$")
  if markdown then
    path = vim.uri_decode(path)
    heading = vim.uri_decode(heading)
  end
  local dest = file
  if path ~= "" then
    local target = path:gsub("%.md$", "") .. ".md"
    dest = M.resolve(file, target)
    if not dest and Snacks.image.supports_file(path) then dest = M.resolve(file, path) end
    if not dest then
      for _, name in ipairs(files(root, true)) do
        if vim.endswith("/" .. name, "/" .. target) then
          assert(not dest, "Ambiguous note name, use its vault path")
          dest = root .. "/" .. name
        end
      end
    end
    assert(dest, "Link target not found")
    vim.cmd.edit({ args = { dest }, mods = { hide = true } })
  end
  if heading ~= "" then
    for row, line in ipairs(api.nvim_buf_get_lines(0, 0, -1, false)) do
      if line:match("^#+%s+(.+)$") == heading then api.nvim_win_set_cursor(0, { row, 0 }); return end
    end
    error("Heading not found")
  end
end

function M.attach(buf)
  if vim.bo[buf].filetype ~= "markdown" or api.nvim_buf_get_name(buf) == "" then return end
  local root = vault(api.nvim_buf_get_name(buf))
  local function map(mode, key, fn, desc)
    vim.keymap.set(mode, key, function()
      local ok, err = pcall(fn)
      if not ok then vim.notify(tostring(err), vim.log.levels.WARN) end
    end, { buffer = buf, desc = desc })
  end
  -- Kitty forwards only image pastes. Keep native p for text, counts and named registers.
  map({ "n", "i" }, "<C-S-v>", paste, "Paste clipboard image from Kitty")
  map("n", "<Plug>(VaultPasteImage)", paste, "Paste clipboard image")
  vim.keymap.set("n", "p", function()
    if vim.v.register ~= '+' and not (vim.v.register == '"' and vim.tbl_contains(vim.opt.clipboard:get(), 'unnamedplus')) then
      return "p"
    end
    local ok, types = pcall(clipboard_types)
    if ok then
      for mime in pairs(types) do
        if mime:match("^image/") then return "<Plug>(VaultPasteImage)" end
      end
    end
    return "p"
  end, { buffer = buf, expr = true, desc = "Put text or paste clipboard image" })
  map("n", "<leader>mv", paste, "Paste clipboard image or text")
  map("i", "<C-g>v", paste, "Paste clipboard image or text")
  if root then map("n", "<leader>mo", jump, "Open wiki link") end
end

M.source = {}
function M.source:is_available()
  return vim.bo.filetype == "markdown" and vault(api.nvim_buf_get_name(0)) ~= nil
end
function M.source:get_trigger_characters() return { "[" } end
function M.source:get_keyword_pattern() return [=[\[\[\zs[^][#|]*]=] end
function M.source:complete(params, callback)
  local ctx = params.context
  if not ctx.cursor_before_line:match("%[%[[^%[%]#|]*$") then return callback({}) end
  local file = api.nvim_buf_get_name(ctx.bufnr)
  local root = vault(file)
  if not root then return callback({}) end
  local ok, cfg = pcall(settings, root)
  if not ok then return callback({}) end
  local notes, counts, items = files(root, true), {}, {}
  for _, name in ipairs(notes) do
    local base = vim.fs.basename(name)
    counts[base] = (counts[base] or 0) + 1
  end
  local after = ctx.cursor_after_line
  local suffix = after:match("^%]%]") or after:match("^[#|]")
  suffix = suffix and "" or (after:sub(1, 1) == "]" and "]" or "]]")
  for _, name in ipairs(notes) do
    local target = link_path(root, file, name, cfg, counts[vim.fs.basename(name)] == 1):sub(1, -4)
    items[#items + 1] = { label = target, insertText = target .. suffix, kind = vim.lsp.protocol.CompletionItemKind.File }
  end
  callback(items)
end

return M

return {
  -- Smooth Neovide-style cursor smear animation (works across Kitty/tmux/Orca)
  {
    "sphamba/smear-cursor.nvim",
    event = "VeryLazy",
    opts = {
      stiffness = 0.8,
      trailing_stiffness = 0.55,
      stiffness_insert_mode = 0.7,
      trailing_stiffness_insert_mode = 0.7,
      damping = 0.85,
      damping_insert_mode = 0.9,
      distance_stop_animating = 0.5,
      smear_between_buffers = true,
      smear_between_neighbor_lines = true,
      scroll_buffer_space = true,
      smear_insert_mode = true,
      -- Crisp diagonal rendering & transparent terminal background support
      legacy_computing_symbols_support = true,
      transparent_bg_fallback_color = "#0d1117",
      cursor_color = "#79c0ff", -- Crisp GitHub Dark ice-steel blue
    },
  },

  -- Modern UI toolkit: dashboard, indent scope, smooth scroll, notifier, input, bufdelete
  {
    "folke/snacks.nvim",
    priority = 1000,
    lazy = false,
    init = function()
      -- tmux may drop the underline color carrying Kitty's placement ID.
      -- Snacks sets filetype=image just before allocating the full-size preview.
      -- Isolate its image ID from both existing and future Markdown placements.
      vim.api.nvim_create_autocmd("FileType", {
        pattern = "image",
        callback = function()
          if not vim.env.TMUX then return end
          local images = Snacks.image.image
          images.clear()
          vim.schedule(images.clear)
        end,
      })
      vim.api.nvim_create_autocmd("FileType", {
        pattern = "markdown",
        callback = function(ev)
          local buf = ev.buf
          require("core.obsidian").attach(buf)
          Snacks.image.terminal.detect(function()
            if not vim.api.nvim_buf_is_loaded(buf) or vim.bo[buf].filetype ~= "markdown"
              or vim.b[buf].snacks_image_attached or not Snacks.image.terminal.env().placeholders then
              return
            end
            vim.b[buf].snacks_image_attached = true
            -- Keep one listener per buffer. Snacks has no inline detach API.
            local inline = Snacks.image.inline.new(buf)
            local update = inline.update
            local enabled = true
            function inline:update()
              if not enabled or not vim.api.nvim_buf_is_loaded(buf) then return end
              -- Keep the previous image while the link is incomplete in Insert/Replace mode.
              if vim.api.nvim_get_current_buf() == buf and vim.fn.mode():match("^[iR]") then return end
              update(self)
            end
            -- Ctrl-C skips InsertLeave, but still emits ModeChanged.
            vim.api.nvim_create_autocmd("ModeChanged", {
              buffer = buf,
              callback = function()
                if vim.v.event.old_mode:match("^[iR]") and not vim.v.event.new_mode:match("^[iR]") then
                  vim.schedule(function() inline:update() end)
                end
              end,
            })
            vim.keymap.set("n", "<leader>mi", function()
              enabled = not enabled
              if enabled then
                inline:update()
              else
                Snacks.image.placement.clean(buf)
                inline.imgs, inline.idx = {}, {}
              end
              vim.notify("Markdown images " .. (enabled and "on" or "off"))
            end, { buffer = buf, desc = "Toggle Markdown images" })
          end)
        end,
      })
    end,
    opts = {
      bigfile = { enabled = true },
      bufdelete = { enabled = true },
      dashboard = {
        enabled = true,
        preset = {
          header = table.concat({
            "                                                     ",
            "  ███╗   ██╗███████╗ ██████╗ ██╗   ██╗██╗███╗   ███╗",
            "  ████╗  ██║██╔════╝██╔═══██╗██║   ██║██║████╗ ████║",
            "  ██╔██╗ ██║█████╗  ██║   ██║██║   ██║██║██╔████╔██║",
            "  ██║╚██╗██║██╔══╝  ██║   ██║╚██╗ ██╔╝██║██║╚██╔╝██║",
            "  ██║ ╚████║███████╗╚██████╔╝ ╚████╔╝ ██║██║ ╚═╝ ██║",
            "  ╚═╝  ╚═══╝╚══════╝ ╚═════╝   ╚═══╝  ╚═╝╚═╝     ╚═╝",
            "                                                     ",
          }, "\n"),
          keys = {
            { icon = " ", key = "f", desc = "Find File", action = ":FzfLua files" },
            { icon = " ", key = "r", desc = "Recent Files", action = ":FzfLua oldfiles" },
            { icon = " ", key = "g", desc = "Live Grep", action = ":FzfLua live_grep" },
            { icon = "󰓩 ", key = "b", desc = "Buffers", action = ":FzfLua buffers" },
            { icon = " ", key = "n", desc = "New File", action = ":ene | startinsert" },
            { icon = " ", key = "c", desc = "Config", action = ":e ~/.config/nvim/init.lua" },
            { icon = "󰒲 ", key = "l", desc = "Lazy", action = ":Lazy" },
            { icon = " ", key = "q", desc = "Quit", action = ":qa" },
          },
        },
        sections = {
          { section = "header" },
          { section = "keys", gap = 1, padding = 1 },
          { section = "startup" },
        },
      },
      image = {
        enabled = true,
        -- Obsidian links are relative to the vault, even in nested notes.
        resolve = require("core.obsidian").resolve,
        -- Attach only to Markdown via the FileType callback above.
        doc = {
          enabled = false,
          max_width = 80,
          max_height = 30,
          auto_resize = true,
          on_update_pre = function(placement)
            -- Virtual lines share the text area with signs, numbers and indentation.
            local width = 80
            for _, win in ipairs(placement:wins()) do
              local info = vim.fn.getwininfo(win)[1]
              width = math.min(width, info.width - info.textoff - placement.opts.pos[2])
            end
            placement.opts.max_width = math.max(1, width)
          end,
          -- Put images below their editable links. Snacks expects a predicate here.
          conceal = function() return false end,
        },
        math = { enabled = false },
      },
      indent = {
        enabled = true,
        indent = { char = "│" },
        scope = {
          enabled = true,
          char = "│",
          underline = false,
        },
        animate = {
          enabled = true,
          duration = { step = 15, total = 250 },
        },
      },
      input = { enabled = true },
      notifier = {
        enabled = true,
        timeout = 3000,
        style = "compact",
      },
      scroll = {
        enabled = true,
        animate = {
          duration = { step = 12, total = 180 },
          easing = "linear",
        },
      },
    },
  },

  -- Floating cmdline, messages & LSP progress
  {
    "folke/noice.nvim",
    event = "VeryLazy",
    dependencies = {
      "MunifTanjim/nui.nvim",
    },
    opts = {
      notify = { enabled = false }, -- Handled by snacks.notifier
      popupmenu = {
        enabled = true,
        backend = "cmp",
      },
      lsp = {
        -- Disable automatic signature help popup (large docstrings block editor; manual <C-k> still works)
        signature = {
          enabled = false,
        },
        override = {
          ["vim.lsp.util.convert_input_to_markdown_lines"] = true,
          ["vim.lsp.util.stylize_markdown"] = true,
          ["cmp.entry.get_documentation"] = true,
        },
      },
      presets = {
        bottom_search = false,
        command_palette = true,
        long_message_to_split = true,
        inc_rename = false,
        lsp_doc_border = true,
      },
      routes = {
        -- Skip noisy "written" / search count messages in floating popup
        {
          filter = {
            event = "msg_show",
            any = {
              { find = "%d+L, %d+B" },
              { find = "; after #%d+" },
              { find = "; before #%d+" },
              { find = "%d fewer lines" },
              { find = "%d more lines" },
            },
          },
          view = "mini",
        },
      },
    },
  },

  -- Keymap popup helper
  {
    "folke/which-key.nvim",
    event = "VeryLazy",
    opts = {
      preset = "helix",
      delay = 350,
      win = {
        border = "rounded",
      },
      spec = {
        { "<leader>a", group = "Actions / Format" },
        { "<leader>b", group = "Buffers" },
        { "<leader>c", group = "Code" },
        { "<leader>f", group = "Find (fzf)" },
        { "<leader>g", group = "Git" },
        { "<leader>m", group = "Markdown" },
        { "<leader>r", group = "Refactor" },
        { "<leader>u", group = "UI / Notifications" },
        { "<leader>w", group = "Windows" },
      },
    },
  },

  -- Statusline
  {
    "nvim-lualine/lualine.nvim",
    dependencies = { "nvim-tree/nvim-web-devicons" },
    opts = function()
      local function lsp_clients()
        local clients = vim.lsp.get_clients({ bufnr = 0 })
        if #clients == 0 then
          return ""
        end
        local names = {}
        for _, client in ipairs(clients) do
          table.insert(names, client.name)
        end
        return " " .. table.concat(names, ", ")
      end

      return {
        options = {
          theme = "auto",
          globalstatus = true,
          section_separators = { left = "", right = "" },
          component_separators = { left = "│", right = "│" },
          disabled_filetypes = {
            statusline = { "snacks_dashboard" },
          },
        },
        sections = {
          lualine_a = {
            { "mode", icon = "" },
          },
          lualine_b = {
            { "branch", icon = "" },
            {
              "diff",
              symbols = { added = " ", modified = " ", removed = " " },
            },
            {
              "diagnostics",
              symbols = { error = " ", warn = " ", info = " ", hint = " " },
            },
          },
          lualine_c = {
            { "filetype", icon_only = true, separator = "", padding = { left = 1, right = 0 } },
            {
              "filename",
              path = 1,
              symbols = { modified = " ●", readonly = " ", unnamed = "[No Name]" },
            },
          },
          lualine_x = {
            {
              function()
                return require("noice").api.status.mode.get()
              end,
              cond = function()
                return package.loaded["noice"] and require("noice").api.status.mode.has()
              end,
            },
            { lsp_clients },
            { "encoding" },
            { "fileformat" },
          },
          lualine_y = { "progress" },
          lualine_z = { "location" },
        },
      }
    end,
  },

  -- Buffer tabs
  {
    "akinsho/bufferline.nvim",
    version = "*",
    event = "VeryLazy",
    dependencies = { "nvim-tree/nvim-web-devicons" },
    opts = {
      highlights = {
        fill = { bg = "NONE" },
        background = { bg = "NONE" },
        tab = { bg = "NONE" },
        close_button = { bg = "NONE" },
        separator = { fg = "#21262d", bg = "NONE" },
        buffer_selected = { fg = "#f0f6fc", bg = "#161b22", bold = true, italic = false },
        indicator_selected = { fg = "#58a6ff", bg = "#161b22" },
        modified_selected = { fg = "#58a6ff", bg = "#161b22" },
        close_button_selected = { fg = "#8b949e", bg = "#161b22" },
      },
      options = {
        mode = "buffers",
        numbers = "ordinal",
        diagnostics = "nvim_lsp",
        separator_style = "thin",
        show_close_icon = false,
        show_buffer_close_icons = true,
        indicator = {
          icon = "▎",
          style = "icon",
        },
        offsets = {
          {
            filetype = "NvimTree",
            text = "󰙅  File Explorer",
            highlight = "Directory",
            text_align = "left",
            separator = true,
          },
        },
      },
    },
  },

  -- File icons
  { "nvim-tree/nvim-web-devicons", lazy = true },
}

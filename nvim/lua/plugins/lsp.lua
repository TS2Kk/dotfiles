return {
  -- LSP installer
  {
    "mason-org/mason.nvim",
    opts = {
      ui = {
        border = "rounded",
        icons = {
          package_installed = "✓",
          package_pending = "➜",
          package_uninstalled = "✗",
        },
      },
    },
  },

  -- Bridge mason <-> lspconfig
  {
    "mason-org/mason-lspconfig.nvim",
    dependencies = { "mason-org/mason.nvim" },
    opts = {
      ensure_installed = {
        -- clangd 故意不装：mason 的 release 二进制 RUNPATH 末尾有空项会搜 cwd，
        -- 在放 libc.so.6 的 pwn 目录里必崩。C/C++ 用系统的 /usr/bin/clangd。
        "lua_ls", "pyright", "html", "cssls",
        "bashls", "jsonls", "ts_ls", "gopls",
      },
      automatic_enable = {
        exclude = { "rust_analyzer" },  -- rustaceanvim handles this
      },
    },
  },

  -- LSP core (nvim 0.12+ uses vim.lsp.config / vim.lsp.enable)
  {
    "neovim/nvim-lspconfig",
    dependencies = {
      "mason-org/mason.nvim",
      "mason-org/mason-lspconfig.nvim",
    },
    config = function()
      -- Global LSP keymaps on attach
      vim.api.nvim_create_autocmd("LspAttach", {
        group = vim.api.nvim_create_augroup("UserLspConfig", { clear = true }),
        callback = function(ev)
          local bmap = function(mode, lhs, rhs, desc)
            vim.keymap.set(mode, lhs, rhs, { buf = ev.buf, silent = true, desc = desc })
          end
          bmap("n", "gd", vim.lsp.buf.definition, "Go to definition")
          bmap("n", "gr", vim.lsp.buf.references, "References")
          bmap("n", "gy", vim.lsp.buf.type_definition, "Type definition")
          bmap("n", "gi", vim.lsp.buf.implementation, "Implementation")
          bmap("n", "K", vim.lsp.buf.hover, "Hover documentation")
          bmap("n", "<leader>rn", vim.lsp.buf.rename, "Rename symbol")
          bmap("n", "<leader>ca", vim.lsp.buf.code_action, "Code action")
          bmap("n", "<leader>cl", vim.lsp.codelens.run, "Code lens")
          bmap("i", "<C-k>", vim.lsp.buf.signature_help, "Signature help")
          local open_diag_float = function(_, bufnr)
            vim.diagnostic.open_float({ bufnr = bufnr, scope = "cursor", focus = false })
          end
          bmap("n", "[g", function()
            vim.diagnostic.jump({ count = -1, on_jump = open_diag_float })
          end, "Prev diagnostic")
          bmap("n", "]g", function()
            vim.diagnostic.jump({ count = 1, on_jump = open_diag_float })
          end, "Next diagnostic")
          bmap("n", "<leader>aq", vim.diagnostic.setloclist, "Diagnostics to loclist")
        end,
      })

      -- Per-server configs (vim.lsp.config is native in nvim 0.12)
      -- 用系统 /usr/bin/clangd：mason 下载的 22.1.6 release 二进制带 RUNPATH
      -- "$ORIGIN/../lib:"（末尾空项 = 搜索当前目录），在含 libc.so.6 的 pwn 目录里
      -- 会加载旧 libc 直接崩（GLIBC_ABI_DT_RELR not found）。
      vim.lsp.config("clangd", {
        cmd = { "/usr/bin/clangd", "--background-index", "--clang-tidy" },
      })

      vim.lsp.config("lua_ls", {
        settings = {
          Lua = {
            diagnostics = { globals = { "vim" } },
            workspace = { checkThirdParty = false },
            telemetry = { enable = false },
          },
        },
      })

      vim.lsp.config("pyright", {
        settings = {
          python = {
            analysis = {
              typeCheckingMode = "off",
              autoSearchPaths = true,
              useLibraryCodeForTypes = true,
              diagnosticSeverityOverrides = {
                reportUnusedImport = "none",
                reportUnusedVariable = "none",
                reportUnusedClass = "none",
                reportUnusedFunction = "none",
                reportMissingModuleSource = "none",
                reportMissingImports = "none",
                reportUndefinedVariable = "warning",
                reportGeneralClassIssues = "none",
                reportOptionalMemberAccess = "none",
                reportOptionalSubscript = "none",
                reportOptionalCall = "none",
                reportOptionalIterable = "none",
                reportOptionalContextManager = "none",
                reportOptionalOperand = "none",
              },
            },
          },
        },
      })

      vim.lsp.config("jsonls", {
        settings = { json = { validate = { enable = true } } },
      })

      vim.lsp.config("gopls", {
        settings = {
          gopls = {
            analyses = { unusedparams = true },
            staticcheck = true,
          },
        },
      })

      -- clangd 不在 mason 里，mason-lspconfig 的 automatic_enable 只对已安装的
      -- mason 包调 vim.lsp.enable，所以这里必须自己 enable（filetypes/root_markers
      -- 来自 nvim-lspconfig 自带的 lsp/clangd.lua）。
      vim.lsp.enable("clangd")
    end,
  },

  -- Enhanced Rust support (replaces rust-analyzer from mason)
  {
    "mrcjkb/rustaceanvim",
    version = "^6",
    lazy = false,
    config = function()
      vim.g.rustaceanvim = {
        server = {
          default_settings = {
            ["rust-analyzer"] = {
              checkOnSave = { command = "clippy" },
            },
          },
        },
      }
    end,
  },

  -- Lightweight interactive winbar breadcrumbs (replaces heavy lspsaga)
  {
    "Bekaboo/dropbar.nvim",
    event = { "BufReadPost", "BufNewFile" },
    opts = {
      bar = {
        enable = function(buf, win, _)
          if
            not vim.api.nvim_buf_is_valid(buf)
            or not vim.api.nvim_win_is_valid(win)
            or vim.fn.win_gettype(win) ~= ""
            or vim.wo[win].winbar ~= ""
            or vim.bo[buf].ft == "help"
            or vim.bo[buf].ft == "NvimTree"
            or vim.bo[buf].ft == "snacks_dashboard"
          then
            return false
          end
          return vim.bo[buf].bt == ""
        end,
      },
    },
    keys = {
      {
        "<leader>;",
        function()
          require("dropbar.api").pick()
        end,
        desc = "Pick symbol in winbar",
      },
    },
  },
}

-- Hyprland 0.57+ Lua main configuration (Phase 3: Niri/kanshi retired)
-- Modular layout: monitors.lua / rules.lua / binds.lua + Noctalia-generated noctalia.lua

local config_dir = (os.getenv("XDG_CONFIG_HOME") or (os.getenv("HOME") .. "/.config")) .. "/hypr"
if not package.path:find(config_dir, 1, true) then
    package.path = config_dir .. "/?.lua;" .. package.path
end

-- Environment variables come from ~/.config/environment.d/ (single source of truth under uwsm).

-- Core appearance, layout, input & XWayland
hl.config({
    general = {
        gaps_in = 5,
        gaps_out = 10,
        border_size = 4,
        layout = "scrolling",
        col = {
            active_border = "rgb(2063db)",
            inactive_border = "rgb(30363d)",
        },
    },

    decoration = {
        rounding = 8,
        blur = {
            enabled = true,
            size = 6,
            passes = 3,
            ignore_opacity = true,
            new_optimizations = true,
            xray = false,
            noise = 0.02,
            contrast = 0.95,
            brightness = 0.9,
            vibrancy = 0.2,
            vibrancy_darkness = 0.0,
        },
        shadow = {
            enabled = true,
            range = 22,
            render_power = 3,
            offset = { 0, 4 },
            color = "rgba(00000080)",
        },
        wobble = {
            enabled = false,
        },
    },

    animations = {
        enabled = true,
    },

    scrolling = {
        fullscreen_on_one_column = false,
        column_width = 0.5,
        explicit_column_widths = "0.333, 0.5, 0.667, 1.0",
        focus_fit_method = 1,
        follow_focus = 1,
        follow_min_visible = 0.4,
        direction = "right",
    },

    dwindle = {
        force_split = 0,
        preserve_split = true,
    },

    master = {
        mfact = 0.55,
        new_status = "slave",
        orientation = "left",
        focus_master_on_close = true,
    },

    input = {
        numlock_by_default = true,
        -- 2 = pointer focus independent of keyboard focus: hover to scroll, click to focus
        follow_mouse = 2,
        -- 0 = prevent hover from stealing keyboard focus across tiled/floating windows
        float_switch_override_focus = 0,
        -- Global pointer defaults match external mouse (compx-vgn-dragonfly-f2-ultra+): -0.8 adaptive
        sensitivity = -0.8,
        accel_profile = "adaptive",
        touchpad = {
            tap_to_click = true,
            natural_scroll = true,
        },
    },

    xwayland = {
        enabled = true,
        force_zero_scaling = true,
    },

    render = {
        -- Do not auto-switch color management to HDR
        cm_auto_hdr = 0,
    },

    misc = {
        disable_hyprland_logo = true,
        disable_splash_rendering = true,
        force_default_wallpaper = 0,
        background_color = "rgb(0d1117)",
        focus_on_activate = true,
        allow_session_lock_restore = true,
        key_press_enables_dpms = true,
        mouse_move_enables_dpms = true,
        mouse_move_focuses_monitor = false,
    },

    binds = {
        drag_threshold = 10,
        -- Monitor switching is explicit (Mod+Shift+...); direction keys stay on current monitor.
        window_direction_monitor_fallback = false,
    },
})

-- Per-device sensitivity overrides
hl.device({
    name = "elan0676:00-04f3:3195-touchpad",
    sensitivity = 0.5,
})

hl.device({
    name = "tpps/2-elan-trackpoint",
    sensitivity = 0.6,
})

-- Snappy ease-out animations
hl.curve("easeOutQuint", {
    type = "bezier",
    points = { { 0.23, 1.0 }, { 0.32, 1.0 } },
})
hl.curve("easeOutQuad", {
    type = "bezier",
    points = { { 0.5, 1.0 }, { 0.89, 1.0 } },
})

hl.animation({
    leaf = "windowsIn",
    enabled = true,
    speed = 1.8,
    bezier = "easeOutQuint",
    style = "popin 88%",
})
hl.animation({
    leaf = "windowsOut",
    enabled = true,
    speed = 1.5,
    bezier = "easeOutQuad",
    style = "popin 88%",
})
hl.animation({
    leaf = "windowsMove",
    enabled = true,
    speed = 2.5,
    bezier = "easeOutQuint",
})
hl.animation({
    leaf = "workspaces",
    enabled = true,
    speed = 2.5,
    bezier = "easeOutQuint",
    style = "slide",
})
hl.animation({
    leaf = "fade",
    enabled = true,
    speed = 2.0,
    bezier = "easeOutQuad",
})

-- Load modular configs
local monitors = require("monitors")
monitors.setup()

local rules = require("rules")
require("binds").setup(monitors, rules)

-- Noctalia auto-generated color theme (~/.config/hypr/noctalia.lua)
-- Keeping literal `require("noctalia")` prevents noctalia apply.sh from appending duplicates.
local ok, noctalia_theme = pcall(function() return require("noctalia") end)
if ok and type(noctalia_theme) == "table" and noctalia_theme.apply_theme then
    noctalia_theme.apply_theme()
end

-- Autostart desktop shell
hl.on("hyprland.start", function()
    hl.exec_cmd("noctalia")
end)

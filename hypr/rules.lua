-- Layer rules (Noctalia real-time frosted glass) & Window rules

local M = {}

-- Noctalia top bar: real-time blur without xray artifacts
hl.layer_rule({
    name = "noctalia-bar-blur",
    match = {
        namespace = "^noctalia-bar(-|$)",
    },
    blur = true,
    xray = false,
})

-- Noctalia floating panels / notifications / OSD / dock / launcher / clipboard / switcher:
-- Native ignore_alpha filters outer drop shadow (~0.13-0.19) without custom compositor patches.
hl.layer_rule({
    name = "noctalia-surfaces-blur",
    match = {
        namespace = "^noctalia-(notification|osd|panel|attached-panel|dock|launcher|clipboard|window-switcher|overview-launcher)$",
    },
    blur = true,
    blur_popups = true,
    xray = false,
    ignore_alpha = 0.22,
})

-- Default: open new windows floating and centered (matching Niri's open-floating default).
-- Declared first among window rules so app-specific rules below take precedence; excludes
-- fcitx5 candidate popups and Gemini mini overlays via Hyprland RE2 `negative:` match syntax
-- so cursor-anchored / bottom-right positioning is never overridden by `center`.
local default_float_rule = hl.window_rule({
    name = "default-open-floating",
    enabled = true,
    match = {
        class = "negative:^fcitx$",
        title = "negative:^(Fcitx5 Input Window|Google Gemini|Stream to Cursor)$",
    },
    float = true,
    center = true,
})

-- Picture-in-Picture (Firefox & Chrome): float and pin across workspaces
hl.window_rule({
    name = "firefox-pip",
    match = {
        class = "firefox$",
        title = "^Picture-in-Picture$",
    },
    float = true,
    pin = true,
})

hl.window_rule({
    name = "chrome-pip",
    match = {
        class = "^google-chrome$",
        title = "^(Picture in picture|画中画)$",
    },
    float = true,
    pin = true,
})

-- fcitx5 X11 candidate popup: floating, never steal focus, clean chrome
hl.window_rule({
    name = "fcitx5-x11-popup",
    match = {
        class = "^fcitx$",
        title = "^Fcitx5 Input Window$",
    },
    float = true,
    no_initial_focus = true,
    border_size = 0,
    no_shadow = true,
})

-- Luciole Portal file chooser: always open as floating dialog
hl.window_rule({
    name = "luciole-chooser-float",
    match = {
        class = "^dev\\.noctalia\\.luciole-chooser$",
    },
    float = true,
})

-- Tiled terminals: frosted blur with xray for zero animation flicker & lower power
hl.window_rule({
    name = "terminal-blur-xray",
    match = {
        class = "^(kitty|Alacritty)$",
    },
    no_blur = false,
    xray = true,
})

-- Ignore client-initiated maximize requests from terminals (Hyprland stock suppress-maximize-events pattern):
-- prevents Kitty's cached window-state="maximized" from trapping launches in a maximize loop
-- while preserving remember_window_size and manual Super+F maximize.
hl.window_rule({
    name = "terminal-suppress-maximize",
    match = {
        class = "^(kitty|Alacritty)$",
    },
    suppress_event = "maximize",
})

-- Floating windows: sample real-time windows behind them instead of xray wallpaper
hl.window_rule({
    name = "floating-realtime-blur",
    match = {
        float = true,
    },
    xray = false,
})

-- Manggo translator
hl.window_rule({
    name = "manggo-rounding",
    match = {
        class = "^com\\.pylogmon\\.Manggo$",
    },
    rounding = 12,
})

hl.window_rule({
    name = "manggo-translation-float",
    match = {
        class = "^com\\.pylogmon\\.Manggo$",
        title = "^(翻译|Translation)$",
    },
    float = true,
})

-- Gemini Desktop Mini Chat & Speak-to-Window capsule: borderless transparent floating overlay at bottom-right
hl.window_rule({
    name = "gemini-mini-overlay",
    match = {
        class = "^(com\\.google\\.Gemini|Gemini)$",
        title = "^(Google Gemini|Stream to Cursor)$",
    },
    float = true,
    move = "monitor_w-window_w-24 monitor_h-window_h-24",
    border_size = 0,
    no_shadow = true,
    no_blur = true,
})

-- Orca: force opaque to avoid blue border/focus bleed-through
hl.window_rule({
    name = "orca-opaque",
    match = {
        class = "^(orca-ide|stably-orca|orca|Orca)$",
    },
    opaque = true,
})

-- Password managers: block out from screen sharing
hl.window_rule({
    name = "secrets-no-screen-share",
    match = {
        class = "^(org\\.keepassxc\\.KeePassXC|org\\.gnome\\.World\\.Secrets)$",
    },
    no_screen_share = true,
})

function M.is_default_float()
    if default_float_rule and type(default_float_rule.is_enabled) == "function" then
        return default_float_rule:is_enabled() == true
    end
    return false
end

function M.toggle_default_float()
    if not default_float_rule or type(default_float_rule.set_enabled) ~= "function" then
        return false
    end
    local next_state = not M.is_default_float()
    default_float_rule:set_enabled(next_state)
    local msg = next_state and "New Windows: Floating (Centered)" or "New Windows: Tiled"
    hl.exec_cmd("noctalia msg notification-show 'Window Mode' '" .. msg .. "'")
    return next_state
end

return M

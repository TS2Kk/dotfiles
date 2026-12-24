-- Layer rules (Noctalia real-time frosted glass) & Window rules

local M = {}

-- Noctalia top bar: real-time blur without xray artifacts
hl.layer_rule({
    name = "noctalia-bar-blur",
    match = {
        namespace = "^noctalia-bar(-.+)?$",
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
-- fcitx5 candidate popups, Gemini mini overlays, and Manggo windows via Hyprland RE2
-- `negative:` match syntax so cursor-anchored / compositor-positioned windows are never
-- overridden by `center`.
local default_float_rule = hl.window_rule({
    name = "default-open-floating",
    enabled = true,
    match = {
        class = "negative:^(fcitx|com\\.pylogmon\\.Manggo|manggo-passive)$",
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

-- Keep activation separate from maximization. Super+F still works, and
-- client fullscreen requests (F11, video) remain available.
hl.window_rule({
    name = "suppress-maximize-events",
    match = { class = ".*" },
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
-- Manggo 1.4.2+ registers its own Hyprland Lua window rules at runtime (`hyprctl eval`) for
-- the translation window, screenshot toolbar/result panels, scrolling overlays, stream
-- selector and passive anchor, and positions them itself. Keep only a static float/rounding
-- fallback with no `center` so our default rule cannot fight Manggo's own placement. The
-- runtime scrolling-overlay rule (registered later) overrides rounding to 0 as needed.
hl.window_rule({
    name = "manggo-float",
    match = {
        class = "^(com\\.pylogmon\\.Manggo|manggo-passive)$",
    },
    float = true,
})

hl.window_rule({
    name = "manggo-rounding",
    match = {
        class = "^com\\.pylogmon\\.Manggo$",
    },
    rounding = 12,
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

-- Monitor dimensions are physical pixels. Window geometry and reserved edges
-- are already logical. Only repair overflow, preserving user-sized windows.
local skip_class = {
    fcitx = true, ["com.pylogmon.Manggo"] = true, ["manggo-passive"] = true,
    ["dev.noctalia.luciole-chooser"] = true,
}
local skip_title = {
    ["Fcitx5 Input Window"] = true, ["Google Gemini"] = true, ["Stream to Cursor"] = true,
    ["Picture-in-Picture"] = true, ["Picture in picture"] = true, ["画中画"] = true,
}

local function fit_floating(win)
    if not win.mapped or not win.floating or win.hidden or win.pinned or win.accepts_input == false
        or (win.fullscreen or 0) ~= 0 or skip_class[win.class] or skip_title[win.title] then
        return
    end
    local mon = win.monitor
    if not mon or mon.scale <= 0 then return end
    local r = mon.reserved
    local left, top = mon.x + r.left, mon.y + r.top
    local width = math.floor(mon.width / mon.scale) - r.left - r.right
    local height = math.floor(mon.height / mon.scale) - r.top - r.bottom
    local pos, size = win.at, win.size
    local border = hl.get_config("general.border_size")
    if width <= 2 * border or height <= 2 * border or size.x <= 0 or size.y <= 0 then return end

    local function fit_axis(start, span, at, length)
        if length > span - 2 * border then
            length = math.min(span - 2 * border, math.floor(span * 0.92))
        elseif at >= start + border and at + length <= start + span - border then
            return at, length
        end
        return start + math.floor((span - length) / 2), length
    end
    local x, w = fit_axis(left, width, pos.x, size.x)
    local y, h = fit_axis(top, height, pos.y, size.y)
    -- The logged-in native WeChat client can restore a 420x408 chat window.
    -- Match only that observed geometry; leave other user sizes and dialogs alone.
    if win.class == "wechat" and not win.xwayland and (win.title == "微信" or win.title == "WeChat")
        and size.x == 420 and size.y == 408 and width * 0.65 > size.x and height * 0.78 > size.y then
        w, h = math.floor(width * 0.65), math.floor(height * 0.78)
        x, y = left + math.floor((width - w) / 2), top + math.floor((height - h) / 2)
    end
    if w ~= size.x or h ~= size.y then
        hl.dispatch(hl.dsp.window.resize({ window = win, x = w, y = h, relative = false }))
    end
    if x ~= pos.x or y ~= pos.y then
        hl.dispatch(hl.dsp.window.move({ window = win, x = x, y = y, relative = false }))
    end
end

-- Wait for initial client geometry or monitor migration. Resolve live windows
-- by stable ID so a closed window can never redirect a resize to the focus.
local pending, open_timer, layout_timer = {}, nil, nil
hl.on("window.open", function(win)
    pending[win.stable_id] = true
    if open_timer then return end
    open_timer = hl.timer(function()
        local batch = pending
        pending, open_timer = {}, nil
        for _, current in ipairs(hl.get_windows()) do
            if batch[current.stable_id] then fit_floating(current) end
        end
    end, { timeout = 200, type = "oneshot" })
end)

local function fit_after_layout()
    if layout_timer then layout_timer:set_enabled(false) end
    layout_timer = hl.timer(function()
        layout_timer = nil
        for _, win in ipairs(hl.get_windows()) do fit_floating(win) end
    end, { timeout = 500, type = "oneshot" })
end
hl.on("monitor.layout_changed", fit_after_layout)
hl.on("config.reloaded", function()
    if #hl.get_windows() > 0 then fit_after_layout() end
end)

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

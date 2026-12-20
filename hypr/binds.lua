-- Hyprland 0.57 native keybindings (migrated from archived Niri config + layout-switch & scratchpad)

local M = {}

local LAYOUT_ORDER = { "scrolling", "dwindle", "master", "monocle" }
local workspace_layouts = {}

-- Touchpad swipe thresholds (calibrated for elan0676 touchpad, sensitivity = 0.5)
local GESTURE_WINDOW_THRESHOLD = 100
local GESTURE_WORKSPACE_THRESHOLD = 140
local GESTURE_VERTICAL_THRESHOLD = 75

local function make_discrete_swipe(axis, threshold, on_neg, on_pos)
    local total = 0
    return {
        start = function()
            total = 0
        end,
        update = function(ev)
            if ev and ev.delta and type(ev.delta[axis]) == "number" then
                total = total + ev.delta[axis]
            end
        end,
        finish = function(ev)
            local delta = total
            total = 0
            if (ev and ev.cancelled) or math.abs(delta) < threshold then
                return
            end
            if delta < 0 then
                if on_neg then
                    on_neg()
                end
            elseif delta > 0 then
                if on_pos then
                    on_pos()
                end
            end
        end,
    }
end

local function active_workspace()
    return (hl.get_active_special_workspace and hl.get_active_special_workspace()) or hl.get_active_workspace()
end

local function workspace_key(ws)
    if not ws then
        return nil
    end
    if ws.addressable_name and ws.addressable_name ~= "" then
        return ws.addressable_name
    end
    return ws.special and ws.name or (ws.id ~= nil and tostring(ws.id) or ws.name)
end

local function layout_for(ws)
    if ws and ws.tiled_layout and ws.tiled_layout ~= "" then
        return ws.tiled_layout
    end
    local key = workspace_key(ws)
    if key and workspace_layouts[key] then
        return workspace_layouts[key]
    end
    return "scrolling"
end

local function active_layout()
    return layout_for(active_workspace())
end

local function layout_bind(map)
    return function()
        local layout = active_layout()
        local action = map[layout] or map.default
        if type(action) == "function" then
            action()
        elseif action then
            hl.dispatch(action)
        end
    end
end

local function cycle_workspace_layout()
    local ws = active_workspace()
    if not ws then
        return
    end
    local current = layout_for(ws)
    local next_idx = 1
    for i, name in ipairs(LAYOUT_ORDER) do
        if name == current then
            next_idx = (i % #LAYOUT_ORDER) + 1
            break
        end
    end
    local target = LAYOUT_ORDER[next_idx]
    local rule_workspace = workspace_key(ws)
    if not rule_workspace then
        return
    end
    workspace_layouts[rule_workspace] = target
    hl.workspace_rule({
        workspace = rule_workspace,
        layout = target,
    })
    hl.exec_cmd("noctalia msg notification-show 'Workspace Layout' 'Workspace " .. rule_workspace .. " -> " .. target .. "'")
end

function M.setup(monitors, rules)
    local mod = "SUPER"

    -- Core applications & Noctalia panels
    hl.bind(mod .. " + E", hl.dsp.exec_cmd("luciole"), { description = "Open File Manager: Luciole" })
    hl.bind(mod .. " + T", hl.dsp.exec_cmd("kitty"), { description = "Open Terminal: Kitty" })
    hl.bind(mod .. " + D", hl.dsp.exec_cmd("noctalia msg panel-toggle launcher"), { description = "Application Launcher" })
    hl.bind(mod .. " + V", hl.dsp.exec_cmd("noctalia msg panel-toggle clipboard"), { description = "Clipboard" })
    hl.bind(mod .. " + ALT + L", hl.dsp.exec_cmd("noctalia msg session lock"), { description = "Lock Screen" })
    hl.bind("ALT + Tab", hl.dsp.exec_cmd("noctalia msg window-switcher hold"), { description = "Window Switcher (Alt+Tab)" })
    hl.bind("ALT + SHIFT + Tab", hl.dsp.exec_cmd("noctalia msg window-switcher hold reverse"), { description = "Window Switcher Reverse" })

    -- Screenshots (Noctalia 5.8 built-in region capture; annotation is optional afterward)
    hl.bind(mod .. " + SHIFT + S", hl.dsp.exec_cmd("noctalia msg screenshot-region"), { description = "Screenshot Region (Noctalia)" })
    hl.bind("Print", hl.dsp.exec_cmd("noctalia msg screenshot-region"), { description = "Screenshot Region" })
    hl.bind("CTRL + Print", hl.dsp.exec_cmd("noctalia msg screenshot-fullscreen"), { description = "Screenshot Screen" })
    hl.bind("ALT + Print", hl.dsp.exec_cmd("noctalia msg screenshot-window"), { description = "Screenshot Window" })

    -- Manggo translation (keep safe primary-selection wrapper)
    local manggo_selection_cmd = [=[sh -c 'if selected=$(/usr/bin/timeout 1s /usr/bin/wl-paste --primary --type text --no-newline 2>/dev/null); then case "$selected" in *[![:space:]]*) exec /usr/bin/manggo --action selection-text "$selected" ;; esac; fi']=]
    hl.bind(mod .. " + A", hl.dsp.exec_cmd(manggo_selection_cmd), { description = "Translate Selection" })
    hl.bind(mod .. " + S", hl.dsp.exec_cmd("manggo --action screenshot-translation"), { description = "Translate Screen Area" })
    hl.bind(mod .. " + SHIFT + A", hl.dsp.exec_cmd("manggo --action input-translation"), { description = "Open Translator" })

    -- Gemini Desktop
    hl.bind(mod .. " + G", hl.dsp.exec_cmd("gemini-desktop --toggle-minichat"), { description = "Toggle Gemini Mini Chat" })
    hl.bind(mod .. " + SHIFT + G", hl.dsp.exec_cmd("gemini-desktop --toggle"), { description = "Toggle Gemini" })

    -- Display profile cycle & DPMS screen off
    hl.bind(mod .. " + P", function()
        monitors.cycle()
    end, { description = "Cycle Display Profile" })
    hl.bind(mod .. " + SHIFT + P", hl.dsp.exec_cmd("noctalia msg dpms-off"), { description = "Power Off Monitors" })

    -- Volume (active when locked, repeatable)
    hl.bind("XF86AudioRaiseVolume", hl.dsp.exec_cmd("wpctl set-volume -l 1.5 @DEFAULT_AUDIO_SINK@ 0.02+"), { locked = true, repeating = true })
    hl.bind("XF86AudioLowerVolume", hl.dsp.exec_cmd("wpctl set-volume @DEFAULT_AUDIO_SINK@ 0.02-"), { locked = true, repeating = true })
    hl.bind("XF86AudioMute", hl.dsp.exec_cmd("wpctl set-mute @DEFAULT_AUDIO_SINK@ toggle"), { locked = true })
    hl.bind("XF86AudioMicMute", hl.dsp.exec_cmd("wpctl set-mute @DEFAULT_AUDIO_SOURCE@ toggle"), { locked = true })

    -- Brightness (active when locked, repeatable)
    hl.bind("XF86MonBrightnessUp", hl.dsp.exec_cmd("noctalia msg brightness-up"), { locked = true, repeating = true })
    hl.bind("XF86MonBrightnessDown", hl.dsp.exec_cmd("noctalia msg brightness-down"), { locked = true, repeating = true })

    -- Media controls
    hl.bind("CTRL + ALT + Right", hl.dsp.exec_cmd("noctalia msg media next"), { description = "Media Next" })
    hl.bind("CTRL + ALT + Left", hl.dsp.exec_cmd("noctalia msg media previous"), { description = "Media Previous" })
    hl.bind("XF86AudioPlay", hl.dsp.exec_cmd("noctalia msg media toggle"), { locked = true })
    hl.bind("XF86AudioPause", hl.dsp.exec_cmd("noctalia msg media pause"), { locked = true })
    hl.bind("XF86AudioNext", hl.dsp.exec_cmd("noctalia msg media next"), { locked = true })
    hl.bind("XF86AudioPrev", hl.dsp.exec_cmd("noctalia msg media previous"), { locked = true })
    hl.bind("XF86AudioStop", hl.dsp.exec_cmd("noctalia msg media stop"), { locked = true })

    -- Close window
    hl.bind(mod .. " + Q", hl.dsp.window.close(), { description = "Close Window" })

    -- Directional focus / move helpers (layout-aware, tiled/floating aware)
    local function current_after(address)
        local win = hl.get_active_window()
        if win and win.address ~= address then
            return win
        end
        return nil
    end

    local function raise_if_floating(win)
        if win and win.floating then
            hl.dispatch(hl.dsp.window.bring_to_top())
        end
    end

    -- Cycle focus to the opposite window state (tiled <-> floating) on the
    -- current workspace; returns nil when there is no candidate.
    local function cycle_state(win, forward)
        local before = win.address
        hl.dispatch(hl.dsp.window.cycle_next({
            next = forward,
            floating = not win.floating,
            tiled = win.floating,
        }))
        local after = current_after(before)
        if after then
            raise_if_floating(after)
        end
        return after
    end

    local function focus_direction(dir)
        local win = hl.get_active_window()
        if not win then
            return
        end

        local horizontal = dir == "l" or dir == "r"
        local scrolling_tiled = active_layout() == "scrolling" and not win.floating and horizontal

        if scrolling_tiled then
            -- Keep scrolling column navigation (and viewport fit) for tiled windows.
            hl.dispatch(hl.dsp.layout(dir == "l" and "focus l" or "focus r"))
            if current_after(win.address) then
                return
            end
        else
            hl.dispatch(hl.dsp.focus({ direction = dir }))
            local after = current_after(win.address)
            if after then
                raise_if_floating(after)
                return
            end
        end

        -- FSMODE_FULLSCREEN = 2: direction keys must not escape fullscreen.
        if win.fullscreen == 2 then
            return
        end

        local forward = dir == "r" or dir == "d"

        -- Centered/overlapping floating windows can miss geometry focus;
        -- try cycling same-state floating windows first before crossing to tiled.
        if win.floating then
            hl.dispatch(hl.dsp.window.cycle_next({
                next = forward,
                floating = true,
                tiled = false,
            }))
            local after = current_after(win.address)
            if after then
                raise_if_floating(after)
                return
            end
        end

        -- Global direction focus ignores tiled/floating cross-state cases
        -- (and scrolling layoutmsg only sees tiled columns): fall back to a
        -- same-workspace state switch.
        cycle_state(win, forward)
    end

    local function move_direction(dir)
        local win = hl.get_active_window()
        if not win then
            return
        end

        local horizontal = dir == "l" or dir == "r"
        if active_layout() == "scrolling" and horizontal and not win.floating then
            hl.dispatch(hl.dsp.layout(dir == "l" and "swapcol l" or "swapcol r"))
        else
            -- Floating windows snap to the work-area edge (native movewindow).
            hl.dispatch(hl.dsp.window.move({ direction = dir }))
        end
    end

    local function focus_bind(dir)
        return function()
            focus_direction(dir)
        end
    end

    local function move_bind(dir)
        return function()
            move_direction(dir)
        end
    end

    -- Directional focus (layout-aware)
    hl.bind(mod .. " + Left", focus_bind("l"))
    hl.bind(mod .. " + Right", focus_bind("r"))
    hl.bind(mod .. " + Down", focus_bind("d"))
    hl.bind(mod .. " + Up", focus_bind("u"))
    hl.bind(mod .. " + H", focus_bind("l"))
    hl.bind(mod .. " + L", focus_bind("r"))
    hl.bind(mod .. " + J", focus_bind("d"))
    hl.bind(mod .. " + K", focus_bind("u"))

    -- Move window / swap column (layout-aware)
    hl.bind(mod .. " + CTRL + Left", move_bind("l"))
    hl.bind(mod .. " + CTRL + Right", move_bind("r"))
    hl.bind(mod .. " + CTRL + Down", move_bind("d"))
    hl.bind(mod .. " + CTRL + Up", move_bind("u"))
    hl.bind(mod .. " + CTRL + H", move_bind("l"))
    hl.bind(mod .. " + CTRL + L", move_bind("r"))
    hl.bind(mod .. " + CTRL + J", move_bind("d"))
    hl.bind(mod .. " + CTRL + K", move_bind("u"))

    -- Focus monitor
    hl.bind(mod .. " + SHIFT + Left", hl.dsp.focus({ monitor = "l" }))
    hl.bind(mod .. " + SHIFT + Down", hl.dsp.focus({ monitor = "d" }))
    hl.bind(mod .. " + SHIFT + Up", hl.dsp.focus({ monitor = "u" }))
    hl.bind(mod .. " + SHIFT + Right", hl.dsp.focus({ monitor = "r" }))
    hl.bind(mod .. " + SHIFT + H", hl.dsp.focus({ monitor = "l" }))
    hl.bind(mod .. " + SHIFT + J", hl.dsp.focus({ monitor = "d" }))
    hl.bind(mod .. " + SHIFT + K", hl.dsp.focus({ monitor = "u" }))
    hl.bind(mod .. " + SHIFT + L", hl.dsp.focus({ monitor = "r" }))

    -- Move window to monitor
    hl.bind(mod .. " + SHIFT + CTRL + Left", hl.dsp.window.move({ monitor = "l" }))
    hl.bind(mod .. " + SHIFT + CTRL + Down", hl.dsp.window.move({ monitor = "d" }))
    hl.bind(mod .. " + SHIFT + CTRL + Up", hl.dsp.window.move({ monitor = "u" }))
    hl.bind(mod .. " + SHIFT + CTRL + Right", hl.dsp.window.move({ monitor = "r" }))
    hl.bind(mod .. " + SHIFT + CTRL + H", hl.dsp.window.move({ monitor = "l" }))
    hl.bind(mod .. " + SHIFT + CTRL + J", hl.dsp.window.move({ monitor = "d" }))
    hl.bind(mod .. " + SHIFT + CTRL + K", hl.dsp.window.move({ monitor = "u" }))
    hl.bind(mod .. " + SHIFT + CTRL + L", hl.dsp.window.move({ monitor = "r" }))

    -- Workspaces 1..9 (Mod+Ctrl moves silently; follow defaults true in Hyprland 0.57)
    for i = 1, 9 do
        hl.bind(mod .. " + " .. tostring(i), hl.dsp.focus({ workspace = i }))
        hl.bind(mod .. " + CTRL + " .. tostring(i), hl.dsp.window.move({ workspace = i, follow = false }))
    end

    -- Relative workspace navigation
    hl.bind(mod .. " + Page_Down", hl.dsp.focus({ workspace = "r+1" }))
    hl.bind(mod .. " + Page_Up", hl.dsp.focus({ workspace = "r-1" }))
    hl.bind(mod .. " + U", hl.dsp.focus({ workspace = "r-1" }))
    hl.bind(mod .. " + I", hl.dsp.focus({ workspace = "r+1" }))
    hl.bind(mod .. " + CTRL + Page_Down", hl.dsp.window.move({ workspace = "r+1", follow = false }))
    hl.bind(mod .. " + CTRL + Page_Up", hl.dsp.window.move({ workspace = "r-1", follow = false }))
    hl.bind(mod .. " + CTRL + U", hl.dsp.window.move({ workspace = "r-1", follow = false }))
    hl.bind(mod .. " + CTRL + I", hl.dsp.window.move({ workspace = "r+1", follow = false }))
    -- Move focused window to the previous/next workspace and follow it (Hyprland 0.57 movetoworkspace)
    hl.bind(mod .. " + ALT + U", hl.dsp.window.move({ workspace = "r-1", follow = true }), { description = "Move Window to Previous Workspace" })
    hl.bind(mod .. " + ALT + I", hl.dsp.window.move({ workspace = "r+1", follow = true }), { description = "Move Window to Next Workspace" })

    -- Floating- and layout-aware horizontal window focus (for wheel / side-wheel switching)
    local function cycle_focus(forward)
        local win = hl.get_active_window()
        if not win then
            return
        end
        hl.dispatch(hl.dsp.window.cycle_next({ next = forward }))
        raise_if_floating(current_after(win.address))
    end

    local function focus_window_left()
        local win = hl.get_active_window()
        if win and win.floating then
            cycle_focus(false)
        else
            focus_direction("l")
        end
    end

    local function focus_window_right()
        local win = hl.get_active_window()
        if win and win.floating then
            cycle_focus(true)
        else
            focus_direction("r")
        end
    end

    -- Mouse wheel workspace & window/column scrolling
    hl.bind(mod .. " + mouse_down", hl.dsp.focus({ workspace = "r+1" }))
    hl.bind(mod .. " + mouse_up", hl.dsp.focus({ workspace = "r-1" }))
    hl.bind(mod .. " + CTRL + mouse_down", hl.dsp.window.move({ workspace = "r+1", follow = false }))
    hl.bind(mod .. " + CTRL + mouse_up", hl.dsp.window.move({ workspace = "r-1", follow = false }))
    hl.bind(mod .. " + mouse_left", focus_window_left, { description = "Focus Previous Window / Column" })
    hl.bind(mod .. " + mouse_right", focus_window_right, { description = "Focus Next Window / Column" })
    hl.bind(mod .. " + SHIFT + mouse_up", focus_window_left)
    hl.bind(mod .. " + SHIFT + mouse_down", focus_window_right)
    hl.bind(mod .. " + CTRL + mouse_left", move_bind("l"))
    hl.bind(mod .. " + CTRL + mouse_right", move_bind("r"))

    -- Scrolling column manipulation & layout-specific presets
    hl.bind(mod .. " + bracketleft", layout_bind({ scrolling = hl.dsp.layout("consume_or_expel prev") }), { description = "Consume or Expel Left" })
    hl.bind(mod .. " + bracketright", layout_bind({ scrolling = hl.dsp.layout("consume_or_expel next") }), { description = "Consume or Expel Right" })
    hl.bind(mod .. " + comma", layout_bind({ scrolling = hl.dsp.layout("consume") }), { description = "Consume Window into Column" })
    hl.bind(mod .. " + period", layout_bind({ scrolling = hl.dsp.layout("expel") }), { description = "Expel Window from Column" })

    hl.bind(mod .. " + R", layout_bind({
        scrolling = hl.dsp.layout("colresize +conf"),
        dwindle = hl.dsp.layout("togglesplit"),
        master = hl.dsp.layout("swapwithmaster"),
    }), { description = "Next Column Width / Layout Action" })
    hl.bind(mod .. " + SHIFT + R", layout_bind({
        scrolling = hl.dsp.layout("colresize -conf"),
    }), { description = "Prev Column Width" })

    hl.bind(mod .. " + F", hl.dsp.window.fullscreen({ mode = "maximized", action = "toggle" }), { description = "Toggle Maximize" })
    hl.bind(mod .. " + SHIFT + F", hl.dsp.window.fullscreen({ mode = "fullscreen", action = "toggle" }), { description = "Toggle Fullscreen" })
    hl.bind(mod .. " + CTRL + F", layout_bind({ scrolling = hl.dsp.layout("fit expand") }), { description = "Expand Column to Available Width" })

    -- Center floating window (work area) or center active column in scrolling layout
    hl.bind(mod .. " + C", function()
        local win = hl.get_active_window()
        if win and win.floating then
            hl.dispatch(hl.dsp.window.center())
        elseif active_layout() == "scrolling" then
            hl.dispatch(hl.dsp.layout("center"))
        end
    end, { description = "Center Floating Window / Scrolling Column" })
    hl.bind(mod .. " + CTRL + C", layout_bind({ scrolling = hl.dsp.layout("fit visible") }), { description = "Fit Visible Columns" })

    -- Incremental resize (floating/layout-aware)
    local function resize_width(delta_px, col_arg)
        return function()
            local win = hl.get_active_window()
            if not win then
                return
            end
            if win.floating then
                hl.dispatch(hl.dsp.window.resize({ x = delta_px, y = 0, relative = true }))
            elseif active_layout() == "scrolling" then
                hl.dispatch(hl.dsp.layout("colresize " .. col_arg))
            else
                hl.dispatch(hl.dsp.window.resize({ x = delta_px, y = 0, relative = true }))
            end
        end
    end

    hl.bind(mod .. " + minus", resize_width(-40, "-0.1"), { repeating = true })
    hl.bind(mod .. " + equal", resize_width(40, "+0.1"), { repeating = true })
    hl.bind(mod .. " + SHIFT + minus", hl.dsp.window.resize({ x = 0, y = -40, relative = true }), { repeating = true })
    hl.bind(mod .. " + SHIFT + equal", hl.dsp.window.resize({ x = 0, y = 40, relative = true }), { repeating = true })

    -- Floating + default-open-floating toggle
    hl.bind(mod .. " + X", hl.dsp.window.float({ action = "toggle" }), { description = "Toggle Floating" })
    hl.bind(mod .. " + SHIFT + X", function()
        if rules and rules.toggle_default_float then
            rules.toggle_default_float()
        end
    end, { description = "Toggle New Windows Default Floating / Tiled" })
    hl.bind(mod .. " + SHIFT + V", function()
        local win = hl.get_active_window()
        if win then
            cycle_state(win, true)
        end
    end, { description = "Switch Focus Between Floating and Tiled" })

    -- Tabbed window groups
    hl.bind(mod .. " + W", hl.dsp.group.toggle(), { description = "Toggle Window Group (Tabbed)" })
    hl.bind(mod .. " + Tab", hl.dsp.group.next(), { description = "Next Window in Group" })
    hl.bind(mod .. " + SHIFT + Tab", hl.dsp.group.prev(), { description = "Previous Window in Group" })

    -- Mouse drag & resize
    hl.bind(mod .. " + mouse:272", hl.dsp.window.drag(), { mouse = true })
    hl.bind(mod .. " + mouse:273", hl.dsp.window.resize(), { mouse = true })

    -- Touchpad gestures (Hyprland 0.57 native hl.gesture, discrete thresholded callbacks)
    hl.gesture({
        fingers = 3,
        direction = "horizontal",
        action = make_discrete_swipe(
            "x",
            GESTURE_WORKSPACE_THRESHOLD,
            function()
                hl.dispatch(hl.dsp.focus({ workspace = "r+1" }))
            end,
            function()
                hl.dispatch(hl.dsp.focus({ workspace = "r-1" }))
            end
        ),
    })
    hl.gesture({
        fingers = 4,
        direction = "horizontal",
        action = make_discrete_swipe(
            "x",
            GESTURE_WINDOW_THRESHOLD,
            focus_window_right,
            focus_window_left
        ),
    })
    hl.gesture({
        fingers = 3,
        direction = "up",
        action = make_discrete_swipe(
            "y",
            GESTURE_VERTICAL_THRESHOLD,
            function()
                hl.exec_cmd("noctalia msg window-switcher")
            end,
            nil
        ),
    })
    hl.gesture({
        fingers = 3,
        direction = "down",
        action = make_discrete_swipe(
            "y",
            GESTURE_VERTICAL_THRESHOLD,
            nil,
            function()
                hl.dispatch(hl.dsp.workspace.toggle_special("scratch"))
            end
        ),
    })

    -- Hot-switch active workspace layout (scrolling -> dwindle -> master -> monocle)
    hl.bind(mod .. " + ALT + X", cycle_workspace_layout, { description = "Cycle Active Workspace Layout" })

    -- Global Scratchpad (Special Workspace)
    hl.bind(mod .. " + grave", hl.dsp.workspace.toggle_special("scratch"), { description = "Toggle Scratchpad" })
    hl.bind(mod .. " + SHIFT + grave", hl.dsp.window.move({ workspace = "special:scratch", follow = false }), { description = "Move Window to Scratchpad" })

    -- Session exit (uwsm-safe with hyprctl fallback)
    hl.bind(mod .. " + SHIFT + E", hl.dsp.exec_cmd("sh -c 'uwsm stop || hyprctl dispatch exit'"), { description = "Exit Hyprland Session" })
    hl.bind("CTRL + ALT + Delete", hl.dsp.exec_cmd("sh -c 'uwsm stop || hyprctl dispatch exit'"), { description = "Exit Hyprland Session" })
end

return M

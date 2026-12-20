-- Native Hyprland 0.57 Lua display profile manager (kanshi retired in Phase 3)
-- eDP-1 uses scale 1.25; every profile and scale below is the single source of truth.
--   mobile:             eDP-1 @ 0x0 (VRR)
--   docked-dp1:         DP-1 @ 0x0, eDP-1 disabled (default when DP-1 connected)
--   docked-dp1-dual:    DP-1 @ 0x0, eDP-1 @ 2560x0 (VRR)
--   docked-dp2:         DP-2 @ 0x0, eDP-1 @ 2560x0 (VRR) (default when DP-2 connected)
--   docked-dp2-external: DP-2 @ 0x0, eDP-1 disabled

local M = {}

local EDP_BASE = {
    output = "eDP-1",
    mode = "2240x1400@60.002",
    scale = 1.25,
    vrr = 1,
}

local DP1_BASE = {
    output = "DP-1",
    mode = "2560x1440@200.000",
    position = "0x0",
    scale = 1,
    vrr = 0,
}

local DP2_BASE = {
    output = "DP-2",
    mode = "2560x1440@200.000",
    position = "0x0",
    scale = 1,
    vrr = 0,
}

local PROFILES = {
    mobile = {
        label = "Built-in eDP-1 (mobile)",
        focus = "eDP-1",
        outputs = {
            { output = EDP_BASE.output, disabled = false, mode = EDP_BASE.mode, position = "0x0", scale = EDP_BASE.scale, vrr = EDP_BASE.vrr },
        },
    },
    ["docked-dp1"] = {
        label = "External DP-1 (docked-dp1)",
        focus = "DP-1",
        outputs = {
            { output = DP1_BASE.output, disabled = false, mode = DP1_BASE.mode, position = DP1_BASE.position, scale = DP1_BASE.scale, vrr = DP1_BASE.vrr },
            { output = EDP_BASE.output, disabled = true },
        },
    },
    ["docked-dp1-dual"] = {
        label = "Dual DP-1 + eDP-1 (docked-dp1-dual)",
        focus = "DP-1",
        outputs = {
            { output = DP1_BASE.output, disabled = false, mode = DP1_BASE.mode, position = DP1_BASE.position, scale = DP1_BASE.scale, vrr = DP1_BASE.vrr },
            { output = EDP_BASE.output, disabled = false, mode = EDP_BASE.mode, position = "2560x0", scale = EDP_BASE.scale, vrr = EDP_BASE.vrr },
        },
    },
    ["docked-dp2"] = {
        label = "Dual DP-2 + eDP-1 (docked-dp2)",
        focus = "DP-2",
        outputs = {
            { output = DP2_BASE.output, disabled = false, mode = DP2_BASE.mode, position = DP2_BASE.position, scale = DP2_BASE.scale, vrr = DP2_BASE.vrr },
            { output = EDP_BASE.output, disabled = false, mode = EDP_BASE.mode, position = "2560x0", scale = EDP_BASE.scale, vrr = EDP_BASE.vrr },
        },
    },
    ["docked-dp2-external"] = {
        label = "External DP-2 (docked-dp2-external)",
        focus = "DP-2",
        outputs = {
            { output = DP2_BASE.output, disabled = false, mode = DP2_BASE.mode, position = DP2_BASE.position, scale = DP2_BASE.scale, vrr = DP2_BASE.vrr },
            { output = EDP_BASE.output, disabled = true },
        },
    },
}

local TOPOLOGY_PROFILES = {
    dp1 = { "docked-dp1", "docked-dp1-dual" },
    dp2 = { "docked-dp2", "docked-dp2-external" },
    mobile = { "mobile" },
}

local LID_CLOSE_PROFILE = {
    ["docked-dp1-dual"] = "docked-dp1",
    ["docked-dp2"] = "docked-dp2-external",
}

local LID_OPEN_RESTORE_TOPOLOGY = {
    ["docked-dp1-dual"] = "dp1",
    ["docked-dp2"] = "dp2",
}

local applying = false
local last_topology = nil
local current_profile = nil
local pre_lid_dual_profile = nil
local pending_timer = nil
local boot_ws_normalized = false
local boot_grace_active = false
local boot_grace_timer = nil

local function cancel_pending_reconcile()
    if pending_timer ~= nil then
        pcall(function()
            pending_timer:set_enabled(false)
        end)
        pending_timer = nil
    end
end

local function cancel_boot_grace()
    boot_grace_active = false
    if boot_grace_timer ~= nil then
        pcall(function()
            boot_grace_timer:set_enabled(false)
        end)
        boot_grace_timer = nil
    end
end

local function get_monitor_list()
    local ok, list = pcall(hl.get_monitors, { all = true })
    if not ok or type(list) ~= "table" then
        ok, list = pcall(hl.get_monitors)
    end
    if ok and type(list) == "table" then
        return list
    end
    return {}
end

local function detect_topology_from_list(list, exclude_name)
    local present = {}
    local count = 0
    for _, mon in ipairs(list) do
        if mon and mon.name and mon.name ~= exclude_name then
            if not present[mon.name] then
                count = count + 1
            end
            present[mon.name] = true
        end
    end
    if present["DP-1"] then
        return "dp1", count
    elseif present["DP-2"] then
        return "dp2", count
    end
    return "mobile", count
end

local function detect_topology(exclude_name)
    return detect_topology_from_list(get_monitor_list(), exclude_name)
end

-- Mirror local/lib/mycfg-desktop/display.py:detect_active so hyprctl reload
-- preserves non-default active profiles instead of snapping back to candidates[1].
local function detect_active_profile(list)
    local by_name = {}
    for _, mon in ipairs(list) do
        if mon and mon.name then
            by_name[mon.name] = mon
        end
    end

    local function is_enabled(name)
        local mon = by_name[name]
        return mon ~= nil and mon.enabled ~= false
    end

    if by_name["DP-1"] then
        if not is_enabled("DP-1") then
            return nil
        end
        return is_enabled("eDP-1") and "docked-dp1-dual" or "docked-dp1"
    end
    if by_name["DP-2"] then
        if not is_enabled("DP-2") then
            return nil
        end
        return is_enabled("eDP-1") and "docked-dp2" or "docked-dp2-external"
    end
    if is_enabled("eDP-1") then
        return "mobile"
    end
    return nil
end

local function client_window_count()
    local ok, wins = pcall(hl.get_windows)
    if not ok or type(wins) ~= "table" then
        return nil
    end
    return #wins
end

local function normalize_boot_workspace(profile_name, topology)
    if boot_ws_normalized then
        return
    end
    local win_count = client_window_count()
    if win_count == nil or win_count > 0 then
        boot_ws_normalized = true
        cancel_boot_grace()
        return
    end
    local spec = PROFILES[profile_name]
    local target_name = spec and spec.focus
    if not target_name then
        return
    end
    local ok_mon, target_mon = pcall(hl.get_monitor, target_name)
    if not ok_mon or target_mon == nil then
        return
    end
    local active_ws = target_mon.active_workspace
    if active_ws and (active_ws.id == 1 or active_ws.addressable_name == "1") then
        if topology ~= "mobile" then
            boot_ws_normalized = true
            cancel_boot_grace()
        end
        return
    end
    if active_ws and (active_ws.special or active_ws.is_empty == false) then
        boot_ws_normalized = true
        cancel_boot_grace()
        return
    end

    -- On dual profiles, move/swap workspace 1 onto the primary monitor first so
    -- focus ends on primary workspace 1 rather than pulling focus back to eDP-1.
    if LID_CLOSE_PROFILE[profile_name] ~= nil then
        local ok_ws1, ws1 = pcall(hl.get_workspace, "1")
        if ok_ws1 and ws1 and ws1.monitor and ws1.monitor.name and ws1.monitor.name ~= target_name then
            local src_mon = ws1.monitor
            local src_active = src_mon.active_workspace
            if src_active and (src_active.id == 1 or src_active.addressable_name == "1") then
                pcall(function()
                    hl.dispatch(hl.dsp.workspace.swap_monitors({
                        monitor1 = target_name,
                        monitor2 = src_mon.name,
                    }))
                end)
            else
                pcall(function()
                    hl.dispatch(hl.dsp.workspace.move({
                        workspace = "1",
                        monitor = target_name,
                    }))
                end)
            end
        end
    end

    pcall(function()
        hl.dispatch(hl.dsp.focus({ monitor = target_name }))
        hl.dispatch(hl.dsp.focus({ workspace = 1 }))
    end)

    if topology ~= "mobile" then
        boot_ws_normalized = true
        cancel_boot_grace()
    end
end

local function apply_profile(name, notify)
    local spec = PROFILES[name]
    if not spec then
        return false
    end
    applying = true
    local ok, err = pcall(function()
        for _, out in ipairs(spec.outputs) do
            hl.monitor(out)
        end
    end)
    applying = false
    if not ok then
        return false, err
    end
    current_profile = name
    if spec.focus then
        local ok_mon, mon = pcall(hl.get_monitor, spec.focus)
        if ok_mon and mon ~= nil then
            pcall(function()
                hl.dispatch(hl.dsp.focus({ monitor = spec.focus }))
            end)
        end
    end
    if notify then
        hl.exec_cmd("noctalia msg notification-show 'Display Profile' '" .. spec.label .. "'")
    end
    return true
end

local function reconcile(force, exclude_name, preserve_active)
    if applying then
        return nil, nil
    end
    local list = get_monitor_list()
    local topology, count = detect_topology_from_list(list, exclude_name)
    if count == 0 then
        return nil, topology
    end
    if not force and topology == last_topology and current_profile ~= nil then
        return nil, topology
    end
    if topology ~= last_topology then
        pre_lid_dual_profile = nil
    end
    last_topology = topology
    local candidates = TOPOLOGY_PROFILES[topology] or TOPOLOGY_PROFILES.mobile
    local target = candidates[1]
    if preserve_active then
        local detected = detect_active_profile(list)
        if detected then
            for _, candidate in ipairs(candidates) do
                if candidate == detected then
                    target = detected
                    break
                end
            end
        end
    end
    if apply_profile(target, false) then
        return target, topology
    end
    return nil, topology
end

local function schedule_reconcile(delay_ms, fallback_exclude_name)
    cancel_pending_reconcile()
    if type(hl.timer) ~= "function" then
        local profile, topology = reconcile(false, fallback_exclude_name, false)
        if profile and boot_grace_active and not boot_ws_normalized then
            normalize_boot_workspace(profile, topology)
        end
        return
    end
    local timer_handle = nil
    timer_handle = hl.timer(function()
        if pending_timer == timer_handle then
            pending_timer = nil
        end
        -- After the debounce, live monitor state is settled; a stale exclude name could disable a reconnected monitor.
        local profile, topology = reconcile(false, nil, false)
        if profile and boot_grace_active and not boot_ws_normalized then
            normalize_boot_workspace(profile, topology)
        end
    end, {
        timeout = delay_ms,
        type = "oneshot",
    })
    pending_timer = timer_handle
end

local function on_lid_close()
    if applying then
        return
    end
    local list = get_monitor_list()
    local topology, count = detect_topology_from_list(list, nil)
    -- Only switch when docked with an external display; standalone lid close is left to logind.
    if topology == "mobile" or count <= 1 then
        return
    end
    local active = current_profile or detect_active_profile(list)
    local closed_target = LID_CLOSE_PROFILE[active]
    if not closed_target then
        pre_lid_dual_profile = nil
        return
    end
    pre_lid_dual_profile = active
    cancel_pending_reconcile()
    last_topology = topology
    apply_profile(closed_target, false)
end

local function on_lid_open()
    if applying or not pre_lid_dual_profile then
        return
    end
    local saved = pre_lid_dual_profile
    pre_lid_dual_profile = nil
    local topology = detect_topology(nil)
    if topology ~= LID_OPEN_RESTORE_TOPOLOGY[saved] then
        return
    end
    cancel_pending_reconcile()
    last_topology = topology
    apply_profile(saved, false)
end

function M.apply(name)
    if applying then
        return false, "already applying"
    end
    if type(name) ~= "string" or not PROFILES[name] then
        return false, "unknown profile: " .. tostring(name)
    end
    cancel_pending_reconcile()
    local topology, count = detect_topology(nil)
    local candidates = TOPOLOGY_PROFILES[topology] or TOPOLOGY_PROFILES.mobile
    if count > 0 then
        local allowed = false
        for _, candidate in ipairs(candidates) do
            if candidate == name then
                allowed = true
                break
            end
        end
        if not allowed then
            return false, "profile " .. name .. " does not match connected outputs"
        end
    end
    pre_lid_dual_profile = nil
    last_topology = topology
    return apply_profile(name, true)
end

function M.cycle()
    if applying then
        return
    end
    cancel_pending_reconcile()
    local topology = detect_topology(nil)
    last_topology = topology
    local candidates = TOPOLOGY_PROFILES[topology] or TOPOLOGY_PROFILES.mobile
    if #candidates <= 1 then
        local only = candidates[1]
        if current_profile ~= only then
            pre_lid_dual_profile = nil
            apply_profile(only, true)
        else
            hl.exec_cmd("noctalia msg notification-show 'Display Profile' '" .. PROFILES[only].label .. " (only profile)'")
        end
        return
    end
    local next_idx = 1
    for i, name in ipairs(candidates) do
        if name == current_profile then
            next_idx = (i % #candidates) + 1
            break
        end
    end
    pre_lid_dual_profile = nil
    apply_profile(candidates[next_idx], true)
end

function M.setup()
    -- Fallback rule for any unknown external monitor (HDMI / projector / dock)
    hl.monitor({
        output = "",
        mode = "preferred",
        position = "auto",
        scale = "auto",
    })

    -- Initial apply: on hyprctl reload, preserve the active profile matching live outputs.
    cancel_pending_reconcile()
    cancel_boot_grace()
    reconcile(true, nil, true)

    -- Lid switch: switch dual profiles to external-only on close and restore on open.
    hl.bind("switch:on:Lid Switch", on_lid_close, { locked = true, description = "Switch to External Only on Lid Close" })
    hl.bind("switch:off:Lid Switch", on_lid_open, { locked = true, description = "Restore Dual Display on Lid Open" })

    hl.on("hyprland.start", function()
        cancel_pending_reconcile()
        cancel_boot_grace()
        boot_ws_normalized = false
        boot_grace_active = true
        local profile, topology = reconcile(true, nil, false)
        if profile then
            normalize_boot_workspace(profile, topology)
        end
        if not boot_ws_normalized then
            if type(hl.timer) == "function" then
                local grace_handle = nil
                grace_handle = hl.timer(function()
                    if boot_grace_timer == grace_handle then
                        boot_grace_timer = nil
                    end
                    boot_grace_active = false
                    boot_ws_normalized = true
                end, {
                    timeout = 5000,
                    type = "oneshot",
                })
                boot_grace_timer = grace_handle
            else
                boot_grace_active = false
                boot_ws_normalized = true
            end
        end
    end)

    hl.on("monitor.added", function(mon)
        if applying then
            return
        end
        -- Debounce 300ms and cancel any pending monitor.removed timer:
        -- if DP-1 returned during DPMS wake, topology == last_topology so reconcile is a no-op
        -- and eDP-1 is never flashed on/off.
        schedule_reconcile(300, nil)
    end)

    hl.on("monitor.removed", function(mon)
        if applying then
            return
        end
        local removed = mon and mon.name or nil
        -- Debounce 1500ms so brief DPMS-wake DisplayPort HPD drops never synchronously
        -- toggle eDP-1 on and off (prevents wl_registry global wl_output race crashes).
        schedule_reconcile(1500, removed)
    end)
end

return M

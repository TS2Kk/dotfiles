local logo = "/usr/share/pixmaps/archlinux-logo.png"
local tooltip = "Desktop · Display profile: "
barWidget.setImage(logo, false, 16, 16)
barWidget.setText("")
barWidget.setTooltip(tooltip .. "unknown")
noctalia.setUpdateInterval(15000)

local profiles = {
    mobile = "Built-in eDP-1",
    ["docked-dp1"] = "External DP-1",
    ["docked-dp2"] = "Dual DP-2",
    ["docked-dp1-dual"] = "Dual DP-1",
    ["docked-dp2-external"] = "External DP-2",
}
local currentProfile = nil
local running = false

local function detectProfile(monitors)
    if type(monitors) ~= "table" then return nil end
    local byName = {}
    for _, mon in ipairs(monitors) do
        if type(mon) == "table" and type(mon.name) == "string" then
            byName[mon.name] = mon
        end
    end
    local function enabled(name)
        local mon = byName[name]
        return mon ~= nil and mon.disabled ~= true
    end
    if byName["DP-1"] then
        if not enabled("DP-1") then return nil end
        return enabled("eDP-1") and "docked-dp1-dual" or "docked-dp1"
    elseif byName["DP-2"] then
        if not enabled("DP-2") then return nil end
        return enabled("eDP-1") and "docked-dp2" or "docked-dp2-external"
    elseif enabled("eDP-1") then
        return "mobile"
    end
    return nil
end

function update()
    if running then return end
    running = noctalia.runAsync({ "hyprctl", "monitors", "all", "-j" }, function(result)
        running = false
        local profile = nil
        if result.exitCode == 0 and not result.timedOut and type(result.stdout) == "string" then
            local parsed = noctalia.json.decode(result.stdout)
            profile = detectProfile(parsed)
        end
        if profile == currentProfile then return end
        currentProfile = profile
        barWidget.setTooltip(tooltip .. (profiles[profile] or profile or "unknown"))
    end, 1500)
end

function onClick()
    noctalia.togglePanel("mycfg/desktop:panel")
end

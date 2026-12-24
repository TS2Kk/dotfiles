#!/usr/bin/env bash
set -euo pipefail
cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.."
lua - <<'LUA'
local events, timers, windows, changes = {}, {}, {}, 0
local function noop() end
local function identity(args) return args end
hl = {
    layer_rule = noop, window_rule = noop,
    on = function(name, cb) events[name] = cb end,
    timer = function(cb, opts)
        assert(opts.type == 'oneshot')
        local timer = { enabled = true, set_enabled = function(self, v) self.enabled = v end }
        table.insert(timers, function() if timer.enabled then cb() end end)
        return timer
    end,
    get_config = function(key) assert(key == 'general.border_size'); return 4 end,
    get_windows = function() return windows end,
    dsp = { window = {
        resize = function(args) args.resize = true; return args end,
        move = identity,
    } },
    dispatch = function(args)
        assert(args.relative == false)
        changes = changes + 1
        local v = args.resize and args.window.size or args.window.at
        v.x, v.y = args.x, args.y
    end,
}
local function flush()
    local batch = timers
    timers = {}
    for _, cb in ipairs(batch) do cb() end
end
local m = { width=2240, height=1400, scale=1.25, x=0, y=0, transform=0,
    reserved={left=0, top=34, right=0, bottom=0} }
local function client(id)
    return {stable_id=id, mapped=true, floating=true, fullscreen=0, monitor=m,
        class='google-chrome', title='', at={x=180,y=0}, size={x=1432,y=1120}}
end
local chrome = client('one')
windows = {chrome}
dofile('hypr/rules.lua')
if events['config.reloaded'] then events['config.reloaded']() end
flush()
assert(chrome.size.x == 1432 and chrome.size.y == 999 and chrome.at.y == 77, 'Chrome overflows mobile work area')
local chat = client('chat')
chat.class, chat.title, chat.xwayland = 'wechat', '微信', false
chat.size, chat.at = {x=420,y=408}, {x=686,y=373}
windows = {chat}
events['window.open'](chat)
flush()
assert(chat.size.x == 1164 and chat.size.y == 847 and chat.at.x == 314 and chat.at.y == 153)
chat.size, chat.at = {x=420,y=408}, {x=686,y=373}
chat.title = 'Login'
events['window.open'](chat)
flush()
assert(chat.size.x == 420 and chat.size.y == 408)
chat.title, chat.size.x = 'WeChat', 800
events['window.open'](chat)
flush()
assert(chat.size.x == 800 and chat.size.y == 408)
windows = {chrome}
local other = client('two')
windows[2] = other
chrome.at.y = 0
events['window.open'](other)
flush()
assert(other.at.y == 77 and chrome.at.y == 0, 'opening a window affected another client')
other.at.x, other.at.y = 20, 50
m.x, m.y = 2560, -120
m.reserved.left, m.reserved.bottom = 20, 32
events['monitor.layout_changed']()
flush()
assert(other.at.x == 2750 and other.at.y == -59, 'offset work area')
other.at.x = 2585
local before = changes
events['monitor.layout_changed']()
flush()
assert(changes == before, 'valid manual placement changed')
for k,v in pairs({pinned=true, hidden=true, mapped=false, fullscreen=1, floating=false,
    class='com.pylogmon.Manggo', title='Google Gemini', accepts_input=false}) do
    local excluded = client(k)
    excluded[k] = v
    windows = {excluded}
    events['window.open'](excluded)
    flush()
    assert(changes == before, k)
end
windows = {}
events['window.open'](other)
flush()
assert(changes == before)
local wide, second = client('wide'), client('second')
wide.size.x = 2300
m.reserved.right = 72
windows = {wide, second}
events['window.open'](wide)
events['window.open'](second)
assert(#timers == 1)
flush()
assert(wide.size.x == 1564 and second.size.y == 969)
wide.at.x = 0
events['monitor.layout_changed']()
events['monitor.layout_changed']()
flush()
assert(wide.at.x == 2648)
print('ok - floating window placement')
LUA

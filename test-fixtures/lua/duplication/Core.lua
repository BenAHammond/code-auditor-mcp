-- Events, slash commands and SavedVariables setup.
local addonName, ns = ...

ns.name = addonName

local CHAT_PREFIX = "|cff33ff99Mobster|r "

function ns.print(...)
    print(CHAT_PREFIX .. strjoin(" ", tostringall(...)))
end

-- Event dispatch: modules call ns.on(event, fn); fn receives (event, ...).
local frame = CreateFrame("Frame")
local handlers = {}

function ns.on(event, fn)
    local list = handlers[event]
    if not list then
        list = {}
        handlers[event] = list
        frame:RegisterEvent(event)
    end
    list[#list + 1] = fn
end

frame:SetScript("OnEvent", function(_, event, ...)
    local list = handlers[event]
    for i = 1, #list do
        list[i](event, ...)
    end
end)

-- Modules add callbacks here; they run once SavedVariables are ready.
local loadCallbacks = {}

function ns.onLoad(fn)
    loadCallbacks[#loadCallbacks + 1] = fn
end

ns.on("ADDON_LOADED", function(_, loaded)
    if loaded ~= addonName then return end
    MobsterDB = MobsterDB or {}
    ns.db = MobsterDB
    for i = 1, #loadCallbacks do
        loadCallbacks[i]()
    end
end)

-- Slash commands: modules register ns.commands[name] = { fn = function(rest) end, help = "..." }.
ns.commands = {}

local function help()
    ns.print("commands:")
    local names = {}
    for name in pairs(ns.commands) do names[#names + 1] = name end
    table.sort(names)
    for _, name in ipairs(names) do
        print("  /mobster " .. name .. " - " .. (ns.commands[name].help or ""))
    end
end

SLASH_MOBSTER1 = "/mobster"
SlashCmdList.MOBSTER = function(msg)
    local cmd, rest = (msg or ""):match("^%s*(%S*)%s*(.-)%s*$")
    local command = ns.commands[(cmd or ""):lower()]
    if command then
        command.fn(rest or "")
    else
        help()
    end
end

-- Shared helpers ------------------------------------------------------------

ns.util = {}

local issecret = issecretvalue

function ns.util.isSecret(v)
    return issecret ~= nil and issecret(v) == true
end

-- npcID of a creature GUID, or nil for anything else (players, objects, secret GUIDs).
function ns.util.npcID(guid)
    if guid == nil or ns.util.isSecret(guid) then return nil end
    return ns.Parse.npcID(guid)
end

-- npcID, name and level of a unit token, each nil when unknown or secret.
function ns.util.unitInfo(unit)
    local npcID = ns.util.npcID(UnitGUID(unit))
    if not npcID then return nil end
    local name = UnitName(unit) ---@type string?
    if ns.util.isSecret(name) then name = nil end
    local level = UnitLevel(unit) ---@type number?
    if ns.util.isSecret(level) or level == nil or level <= 0 then level = nil end
    return npcID, name, level
end

ns.util.itemID = ns.Parse.itemID
ns.util.money = ns.Parse.money

-- Settings shared by every surface; UI/Settings.lua registers the page.
ns.settingDefaults = { tooltip = true, nameplates = true, farm = true }

function ns.setting(key)
    local s = ns.db and ns.db.settings
    if s and s[key] ~= nil then return s[key] end
    return ns.settingDefaults[key]
end

-- Diagnostics ------------------------------------------------------------------
-- A platform assumption that fails at runtime prints one chat line per session naming it and the
-- feature it switched off, and is recorded in MobsterDB.diagnostics (listed by /mobster probe report).

local reported = {} -- [key] = true once printed this session

-- key: stable id; text: "<assumption that failed> - <feature> is off" (or what Mobster does instead).
function ns.diagnose(key, text)
    if reported[key] then return end
    reported[key] = true
    ns.print("|cffff7f00" .. text .. "|r")
    local db = ns.db
    if not db then return end
    db.diagnostics = db.diagnostics or {}
    local d = db.diagnostics[key] or { count = 0 }
    d.text, d.last = text, date("%Y-%m-%d %H:%M:%S")
    d.count = d.count + 1
    db.diagnostics[key] = d
end

-- Runs fn(...) and diagnoses an error as key/text; returns ok, results.
local function pack(...) return { n = select("#", ...), ... } end

function ns.guard(key, text, fn, ...)
    local r = pack(pcall(fn, ...))
    if not r[1] then ns.diagnose(key, text .. " (" .. tostring(r[2]) .. ")") end
    return unpack(r, 1, r.n)
end

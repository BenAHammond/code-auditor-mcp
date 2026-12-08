-- The held sync entries (glossary: sharing-network). The rules an entry follows - validity, max-merge,
-- pooling - live in Logic/Entries.lua; this file keeps the entries in MobsterDB.
local _, ns = ...

local Entries = ns.Entries

local Store = {}
ns.Store = Store

local entries       -- MobsterDB.entries[contributor][npcID] = entry
local levels        -- MobsterDB.levels[npcID] = last level seen by this player
local names         -- MobsterDB.names[npcID] = last name seen by this player
local pooledCache = {}
local listeners = {}
local dirtyOwn = {} -- npcIDs of own entries changed since last broadcast
local seedVersion = {} -- [contributor .. ":" .. npcID] = version the loaded seed carries

Store.playerGuid = nil

function Store.onChange(fn)
    listeners[#listeners + 1] = fn
end

local function changed(npcID)
    pooledCache[npcID] = nil
    for i = 1, #listeners do listeners[i](npcID) end
end

local function blocked(contributor)
    return ns.blocklist[contributor] == true
end

-- Own entries --------------------------------------------------------------

-- The player's own entry for npcID, or nil when the player GUID is unknown.
function Store.own(npcID)
    local me = Store.playerGuid
    if not me then return nil end
    local mine = entries[me]
    if not mine then
        mine = {}
        entries[me] = mine
    end
    local e = mine[npcID]
    if not e then
        e = Entries.new(me, npcID)
        mine[npcID] = e
    end
    return e
end

-- Call after changing an own entry's counts.
function Store.touchOwn(e)
    e.version = e.samples + e.skinSamples
    e.seed = nil
    e.name = e.name or names[e.npcID]
    e.level = levels[e.npcID] or e.level
    dirtyOwn[e.npcID] = true
    changed(e.npcID)
end

function Store.takeDirtyOwn()
    local npcID = next(dirtyOwn)
    if npcID == nil then return nil end
    dirtyOwn[npcID] = nil
    local mine = entries[Store.playerGuid]
    return mine and mine[npcID]
end

-- Merge --------------------------------------------------------------------

-- Keeps the incoming entry when its version is higher than the held one.
-- Returns true when the held data changed.
function Store.merge(e, fromSeed)
    if not Entries.valid(e) or blocked(e.contributor) then return false end
    local byNpc = entries[e.contributor]
    local kept = Entries.merge(byNpc and byNpc[e.npcID], e, fromSeed)
    if not kept then return false end
    if not byNpc then
        byNpc = {}
        entries[e.contributor] = byNpc
    end
    byNpc[e.npcID] = kept
    changed(e.npcID)
    return true
end

-- Reads ----------------------------------------------------------------------

-- Sum of every held, non-blocklisted entry for one npcID.
function Store.pooled(npcID)
    local p = pooledCache[npcID]
    if p then return p end
    local list = {}
    for contributor, byNpc in pairs(entries) do
        local e = byNpc[npcID]
        if e and not blocked(contributor) then list[#list + 1] = e end
    end
    p = Entries.pool(list, npcID)
    p.name = names[npcID] or p.name
    p.level = levels[npcID] or p.level
    pooledCache[npcID] = p
    return p
end

-- Every npcID with at least one held entry.
function Store.npcIDs()
    local seen, list = {}, {}
    for contributor, byNpc in pairs(entries) do
        if not blocked(contributor) then
            for npcID in pairs(byNpc) do
                if not seen[npcID] then
                    seen[npcID] = true
                    list[#list + 1] = npcID
                end
            end
        end
    end
    return list
end

function Store.contributors(npcID)
    local list = {}
    for contributor, byNpc in pairs(entries) do
        local e = byNpc[npcID]
        if e and not blocked(contributor) then list[#list + 1] = e end
    end
    table.sort(list, function(a, b) return a.samples > b.samples end)
    return list
end

function Store.findByName(query)
    query = query:lower()
    local found = {}
    for _, npcID in ipairs(Store.npcIDs()) do
        local name = Store.pooled(npcID).name
        if name and name:lower() == query then found[#found + 1] = npcID end
    end
    return found
end

-- An entry held at exactly the version the loaded seed carries: every client already has it.
function Store.isSeedVersion(e)
    return seedVersion[e.contributor .. ":" .. e.npcID] == e.version
end

-- Rotation over every held entry, for broadcast; seed-version entries are skipped.
local rotation, rotationIndex = nil, 0
function Store.nextHeld()
    for _ = 1, 2 do -- at most one rebuild per call
        if not rotation or rotationIndex >= #rotation then
            rotation, rotationIndex = {}, 0
            for contributor, byNpc in pairs(entries) do
                if not blocked(contributor) then
                    for _, e in pairs(byNpc) do
                        if not Store.isSeedVersion(e) then rotation[#rotation + 1] = e end
                    end
                end
            end
            if #rotation == 0 then return nil end
        end
        while rotationIndex < #rotation do
            rotationIndex = rotationIndex + 1
            local e = rotation[rotationIndex]
            -- Re-read the held entry: it may have been replaced or reached seed version since the rebuild.
            local held = entries[e.contributor] and entries[e.contributor][e.npcID]
            if held and not blocked(held.contributor) and not Store.isSeedVersion(held) then return held end
        end
    end
    return nil
end

-- Observations ---------------------------------------------------------------

function Store.observe(npcID, name, level)
    if name then names[npcID] = name end
    if level and level > 0 and levels[npcID] ~= level then
        levels[npcID] = level
        pooledCache[npcID] = nil
    end
end

function Store.observedLevel(npcID) return levels[npcID] end
function Store.observedName(npcID) return names[npcID] end

-- Lifecycle ------------------------------------------------------------------

ns.onLoad(function()
    local db = ns.db
    db.entries = db.entries or {}
    db.levels = db.levels or {}
    db.names = db.names or {}
    entries, levels, names = db.entries, db.levels, db.names
    for contributor, byNpc in pairs(entries) do
        if blocked(contributor) then
            entries[contributor] = nil -- a contributor this release blocklists is dropped at load
        else
            for _, e in pairs(byNpc) do
                e.zones = e.zones or {} -- held from before zones were recorded
                e.lastSeen = nil
            end
        end
    end
    for _, e in ipairs(ns.seed) do
        if type(e) == "table" and e.contributor and e.npcID and e.version then
            seedVersion[e.contributor .. ":" .. e.npcID] = e.version
        end
        Store.merge(e, true)
    end
end)

ns.on("PLAYER_LOGIN", function()
    local guid = UnitGUID("player")
    if guid == nil or ns.util.isSecret(guid) or not guid:match("^Player%-") then
        ns.diagnose("player-guid", "Mobster: your character's GUID is not readable - recording your loot is off")
        return
    end
    Store.playerGuid = guid
end)

ns.on("PLAYER_LOGOUT", function()
    local export = {}
    for contributor, byNpc in pairs(entries) do
        if not blocked(contributor) then
            for _, e in pairs(byNpc) do
                export[#export + 1] = {
                    contributor = e.contributor, npcID = e.npcID, version = e.version, name = e.name,
                    level = e.level, samples = e.samples, coin = e.coin, items = e.items,
                    skinSamples = e.skinSamples, skins = e.skins, zones = e.zones,
                }
            end
        end
    end
    MobsterExport = export
end)

-- The only place that turns counts into copper (glossary: methodology). Every surface asks here.
local _, ns = ...

local Value = {}
ns.Value = Value

local Method = ns.Method

local mobCache = {}
local bandCache = nil

function Value.invalidate()
    wipe(mobCache)
    bandCache = nil
end

local function cfg() return ns.config end

-- Item class ---------------------------------------------------------------------

local worldDropClass = {} -- [itemID] = true/false once item info is known

local function isWorldDropClass(itemID)
    local known = worldDropClass[itemID]
    if known ~= nil then return known end
    local _, _, quality, _, _, _, _, _, _, _, _, classID, _, bindType = C_Item.GetItemInfo(itemID)
    if quality == nil then
        if C_Item.RequestLoadItemDataByID then C_Item.RequestLoadItemDataByID(itemID) end
        return false
    end
    local result = Method.isWorldDropClass(quality, bindType, classID)
    worldDropClass[itemID] = result
    return result
end

local function method()
    return { cfg = cfg(), isWorldDrop = isWorldDropClass, price = ns.Prices.value }
end

-- Level --------------------------------------------------------------------------

function Value.level(npcID)
    return ns.Store.pooled(npcID).level
end

function Value.band(level)
    return Method.band(level, cfg().levelBandWidth)
end

-- Per level band (Method.bandStats over every pooled mob whose level is known).
local function bands()
    if bandCache then return bandCache end
    local mobs = {}
    for _, npcID in ipairs(ns.Store.npcIDs()) do
        mobs[#mobs + 1] = ns.Store.pooled(npcID)
    end
    bandCache = Method.bandStats(mobs, method())
    return bandCache
end

function Value.worldDropPerKill(band)
    return Method.worldDropPerKill(bands()[band], method())
end

-- Mob value ------------------------------------------------------------------------

-- {
--   npcID, name, level, samples, enough,
--   perKill        mob's own value per kill (coin + own drops)
--   worldDrop      world-drop value per kill for its level band, or nil
--   skinning       skinning value per corpse, or nil when not a skinner / no data
--   total          perKill + worldDrop + skinning
-- }
function Value.mob(npcID)
    local v = mobCache[npcID]
    if v then return v end
    local p = ns.Store.pooled(npcID)
    local level = Value.level(npcID)
    local m = method()
    v = {
        npcID = npcID,
        name = p.name,
        level = level,
        samples = p.samples,
        contributors = p.contributors,
        enough = p.samples >= cfg().minSamples,
    }
    if p.samples > 0 then
        v.perKill = Method.perKill(p, level and bands()[Value.band(level)], m)
        v.worldDrop = level and Value.worldDropPerKill(Value.band(level)) or nil
    end
    if ns.Capture.knowsSkinning() then v.skinning = Method.skinPerCorpse(p, m) end
    v.total = (v.perKill or 0) + (v.worldDrop or 0) + (v.skinning or 0)
    mobCache[npcID] = v
    return v
end

-- A contributor's own value per kill for /mobster contributors, by the same world-drop rule as Value.mob.
function Value.entryPerKill(e)
    local level = Value.level(e.npcID)
    return Method.entryPerKill(e, ns.Store.pooled(e.npcID), level and bands()[Value.band(level)], method())
end

-- The level range a band covers, for display: "30–34".
function Value.bandRange(band)
    return Method.bandRange(band, cfg().levelBandWidth)
end

ns.onLoad(function()
    ns.Store.onChange(Value.invalidate)
end)
ns.on("GET_ITEM_INFO_RECEIVED", function() Value.invalidate() end)
ns.on("SKILL_LINES_CHANGED", function() Value.invalidate() end)

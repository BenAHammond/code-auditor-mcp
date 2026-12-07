-- Sync entries: validity, max-merge and pooling (glossary sharing-network). Pure Lua: reads no game API.
-- An entry: { contributor, npcID, version, name, level, samples, coin, items = { [itemID] = count },
--             skinSamples, skins = { [itemID] = count }, zones = { [uiMapID] = samples }, seed = true|nil }
-- version = samples + skinSamples and only grows. One entry per (contributor, npcID).
local _, ns = ...

local Entries = {}
ns.Entries = Entries

function Entries.new(contributor, npcID)
    return { contributor = contributor, npcID = npcID, version = 0, samples = 0, coin = 0, items = {},
             skinSamples = 0, skins = {}, zones = {} }
end

local function validCounts(t)
    if type(t) ~= "table" then return false end
    for k, v in pairs(t) do
        if type(k) ~= "number" or type(v) ~= "number" or v < 0 then return false end
    end
    return true
end

function Entries.valid(e)
    return type(e) == "table"
        and type(e.contributor) == "string" and e.contributor:match("^Player%-") ~= nil
        and type(e.npcID) == "number" and e.npcID > 0
        and type(e.samples) == "number" and e.samples >= 0
        and type(e.skinSamples) == "number" and e.skinSamples >= 0
        and type(e.coin) == "number" and e.coin >= 0
        and e.version == e.samples + e.skinSamples
        and validCounts(e.items) and validCounts(e.skins)
        and validCounts(e.zones)
end

-- The entry to hold once e arrives, or nil when the held one stays: the higher version wins, and an
-- equal version changes nothing, so the same entry received twice counts once.
function Entries.merge(held, e, fromSeed)
    if not Entries.valid(e) then return nil end
    if held and held.version >= e.version then return nil end
    return {
        contributor = e.contributor, npcID = e.npcID, version = e.version,
        name = type(e.name) == "string" and e.name or (held and held.name),
        level = type(e.level) == "number" and e.level or (held and held.level),
        samples = e.samples, coin = e.coin, items = e.items,
        skinSamples = e.skinSamples, skins = e.skins, zones = e.zones,
        seed = fromSeed or nil,
    }
end

return Entries

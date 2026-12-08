-- Turning one taken loot slot into samples (glossary methodology: sample). Pure Lua: reads no game API.
local _, ns = ...

local Loot = {}
ns.Loot = Loot

-- slot = { coin = true | itemID = n, sources = { { guid, npcID, qty }, … } }, taken in a loot window
-- (skin = false) or a skinning window (skin = true). seen holds the corpses already sampled this session,
-- so a reopened corpse is one sample; a corpse's first loot sample also counts once in zones[mapID].
-- ownEntry(npcID) returns the player's entry, or nil when it cannot be kept.
-- Returns the entries changed.
function Loot.take(slot, skin, mapID, seen, ownEntry)
    local changed = {}
    for _, src in ipairs(slot.sources) do
        local e = ownEntry(src.npcID)
        if not e then return changed end
        local key = src.guid .. (skin and ":skin" or ":loot")
        if not seen[key] then
            seen[key] = true
            if skin then
                e.skinSamples = e.skinSamples + 1
            else
                e.samples = e.samples + 1
                if mapID then e.zones[mapID] = (e.zones[mapID] or 0) + 1 end
            end
        end
        if slot.coin then
            if not skin then e.coin = e.coin + src.qty end
        else
            local bucket = skin and e.skins or e.items
            bucket[slot.itemID] = (bucket[slot.itemID] or 0) + src.qty
        end
        changed[#changed + 1] = e
    end
    return changed
end

-- /mobster farm | contributors <mob name>
local _, ns = ...

local money = ns.util.money

-- "Linen Cloth x3, 2589 x1": item names when cached, IDs otherwise.
local function itemList(counts)
    local parts = {}
    for itemID, n in pairs(counts) do
        local name = C_Item.GetItemNameByID and C_Item.GetItemNameByID(itemID)
        parts[#parts + 1] = (name or tostring(itemID)) .. " x" .. n
    end
    return #parts > 0 and table.concat(parts, ", ") or "none"
end

-- "Elwynn Forest x12, Westfall x3": map names when known, uiMapIDs otherwise.
local function zoneList(zones)
    local parts = {}
    for mapID, n in pairs(zones or {}) do
        local info = C_Map.GetMapInfo and C_Map.GetMapInfo(mapID)
        parts[#parts + 1] = (info and info.name or tostring(mapID)) .. " x" .. n
    end
    return #parts > 0 and table.concat(parts, ", ") or "none"
end

-- The contributor's character name when this client knows it, else "".
local function characterName(guid)
    if guid == ns.Store.playerGuid then return UnitName("player") .. " (you)" end
    local name = GetPlayerInfoByGUID and select(6, GetPlayerInfoByGUID(guid))
    if name == nil or ns.util.isSecret(name) then return "" end
    return name
end

ns.commands.farm = {
    help = "where to farm: the best-paying mobs in a zone",
    fn = function() ns.Farm.toggle() end,
}

ns.commands.contributors = {
    help = "contributors <mob name>: who supplied the data for a mob",
    fn = function(rest)
        if rest == "" then
            ns.print("usage: /mobster contributors <mob name>")
            return
        end
        local found = ns.Store.findByName(rest)
        if #found == 0 then
            ns.print("no data for '" .. rest .. "'.")
            return
        end
        for _, npcID in ipairs(found) do
            local v = ns.Value.mob(npcID)
            ns.print(string.format("%s (npc %d): %d samples from %d contributors, %s/kill", v.name or rest, npcID,
                v.samples, v.contributors, money(v.perKill or 0)))
            if v.level then
                local band = ns.Value.band(v.level)
                local low, high = ns.Value.bandRange(band)
                local wd = ns.Value.worldDropPerKill(band)
                print(string.format("  World drops (lvl %d-%d): %s", low, high,
                    wd and ("+ " .. money(wd) .. "/kill") or "not enough data"))
            end
            for _, e in ipairs(ns.Store.contributors(npcID)) do
                print(string.format("  %s %s  samples %d  coin %s  items %s  skin %d (%s)  zones %s  %s/kill%s",
                    e.contributor, characterName(e.contributor), e.samples, money(e.coin), itemList(e.items),
                    e.skinSamples, itemList(e.skins), zoneList(e.zones), money(ns.Value.entryPerKill(e)),
                    e.seed and "  [seed]" or ""))
            end
        end
    end,
}

function Mobster_OnCompartmentClick()
    ns.Farm.toggle()
end

-- Optional QuestieDB access: spawn points only. Every call is guarded: QuestieDB may be absent
-- or a different version, and Mobster must work without it.
-- On the Forever flavor QuestieDB's NPC spawns are already in Forever coordinates.
local _, ns = ...

local Questie = {}
ns.Questie = Questie

local areaToUiMap = nil

function Questie.available()
    return LibQuestieDB ~= nil and LibQuestieDB.Npc ~= nil
end

local function npcField(npcID, field)
    if not Questie.available() then return nil end
    local ok, v = ns.guard("questie-npc", "Mobster: reading QuestieDB NPC data failed - QuestieDB spawns are off",
        LibQuestieDB.Npc.Get, npcID, field)
    if ok then return v end
    return nil
end

local function uiMapOf(areaID)
    if areaToUiMap == nil then
        areaToUiMap = false
        local ok, zoneDB = pcall(LibQuestieDB.Support.Get, "ZoneDB")
        local source = ok and zoneDB and zoneDB.private and zoneDB.private.areaIdToUiMapId
        if type(source) == "string" then
            local fn = loadstring(source)
            local okRun, t = pcall(fn or error)
            if okRun and type(t) == "table" then areaToUiMap = t end
        elseif type(source) == "table" then
            areaToUiMap = source
        end
    end
    if not areaToUiMap then
        ns.diagnose("questie-zones", "Mobster: QuestieDB's zone-to-map table is unreadable - map pins are off")
        return nil
    end
    return areaToUiMap[areaID]
end

-- { [uiMapID] = { {x, y}, ... } } with x, y as 0-1 map fractions; nil without QuestieDB.
function Questie.spawns(npcID)
    local raw = npcField(npcID, "spawns")
    if type(raw) ~= "table" then return nil end
    local out = {}
    for areaID, points in pairs(raw) do
        local mapID = uiMapOf(areaID)
        if mapID and type(points) == "table" then
            local list = out[mapID] or {}
            out[mapID] = list
            for _, p in ipairs(points) do
                if p[1] and p[2] and p[1] >= 0 and p[2] >= 0 then
                    list[#list + 1] = { p[1] / 100, p[2] / 100 }
                end
            end
        end
    end
    return out
end

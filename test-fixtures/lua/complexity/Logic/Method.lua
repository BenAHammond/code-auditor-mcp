-- The value methodology (glossary methodology): counts in, copper out. Pure Lua: reads no game API.
-- c = { cfg = ns.config, isWorldDrop = function(itemID) → bool, price = function(itemID) → copper }
local _, ns = ...

local Method = {}
ns.Method = Method

local QUALITY_UNCOMMON = 2
local BIND_ON_EQUIP = 2
local CLASS_TRADEGOODS = 7

-- A world-drop-class item: uncommon or better, bind on equip, not a trade good.
function Method.isWorldDropClass(quality, bindType, classID)
    return quality >= QUALITY_UNCOMMON and bindType == BIND_ON_EQUIP and classID ~= CLASS_TRADEGOODS
end

function Method.band(level, width)
    return math.floor(level / width)
end

-- The level range a band covers, for display: 30, 34.
function Method.bandRange(band, width)
    return band * width, band * width + width - 1
end

-- A world-drop-class item counts as the mob's own drop when the mob has at least worldDropMinSamples
-- samples and drops it at least worldDropOwnFactor times as often as its level band does.
function Method.isOwnDrop(itemID, p, stats, c)
    if not c.isWorldDrop(itemID) then return true end
    if p.samples < c.cfg.worldDropMinSamples or not stats or stats.samples == 0 then return false end
    local mobRate = (p.items[itemID] or 0) / p.samples
    local bandRate = (stats.items[itemID] or 0) / stats.samples
    return mobRate >= c.cfg.worldDropOwnFactor * bandRate
end

-- Per level band, from every pooled mob whose level is known: samples, items (every world-drop-class
-- count: the band's rate the exception tests against) and worldItems (the counts that stay world drops
-- once each mob's own greens are taken out).
function Method.bandStats(mobs, c)
    local stats, members = {}, {}
    for _, p in ipairs(mobs) do
        if p.level then
            local b = Method.band(p.level, c.cfg.levelBandWidth)
            local s = stats[b] or { samples = 0, items = {}, worldItems = {} }
            stats[b] = s
            members[b] = members[b] or {}
            table.insert(members[b], p)
            s.samples = s.samples + p.samples
            for itemID, n in pairs(p.items) do
                if c.isWorldDrop(itemID) then s.items[itemID] = (s.items[itemID] or 0) + n end
            end
        end
    end
    for b, s in pairs(stats) do
        for _, p in ipairs(members[b]) do
            for itemID, n in pairs(p.items) do
                if c.isWorldDrop(itemID) and not Method.isOwnDrop(itemID, p, s, c) then
                    s.worldItems[itemID] = (s.worldItems[itemID] or 0) + n
                end
            end
        end
    end
    return stats
end

-- A band's world-drop value per kill, or nil below minSamples.
function Method.worldDropPerKill(stats, c)
    if not stats or stats.samples < c.cfg.minSamples then return nil end
    local total = 0
    for itemID, n in pairs(stats.worldItems) do
        total = total + n / stats.samples * c.price(itemID)
    end
    return total
end

-- Mob value per kill: coin and own drops, world drops left out. nil with no samples.
function Method.perKill(p, stats, c)
    if p.samples == 0 then return nil end
    local total = p.coin / p.samples
    for itemID, n in pairs(p.items) do
        if Method.isOwnDrop(itemID, p, stats, c) then total = total + n / p.samples * c.price(itemID) end
    end
    return total
end

-- One contributor's own value per kill, by the pooled mob's world-drop rule.
function Method.entryPerKill(e, p, stats, c)
    if e.samples == 0 then return 0 end
    local total = e.coin
    for itemID, n in pairs(e.items) do
        if Method.isOwnDrop(itemID, p, stats, c) then total = total + n * c.price(itemID) end
    end
    return total / e.samples
end

-- Skinning value per corpse, or nil with no skinning samples.
function Method.skinPerCorpse(p, c)
    if p.skinSamples == 0 then return nil end
    local total = 0
    for itemID, n in pairs(p.skins) do
        total = total + n / p.skinSamples * c.price(itemID)
    end
    return total
end

function Method.median(list)
    local sorted = {}
    for i = 1, #list do sorted[i] = list[i] end
    table.sort(sorted)
    local n = #sorted
    if n == 0 then return nil end
    if n % 2 == 1 then return sorted[(n + 1) / 2] end
    return (sorted[n / 2] + sorted[n / 2 + 1]) / 2
end

-- An item's price: max(vendor, AH × (1 − cut)); vendor when bind on pickup or with no AH price.
function Method.itemValue(vendor, bindOnPickup, ah, cut)
    if bindOnPickup or not ah then return vendor end
    return math.max(vendor, ah * (1 - cut))
end

-- AH scan and price lookup (card ah-price-scan; glossary methodology "Price").
-- Prices are the player's own and never shared.
local _, ns = ...

local Prices = {}
ns.Prices = Prices

local util = ns.util
local FACTION_CUT, NEUTRAL_CUT = 0.05, 0.15
local BIND_ON_PICKUP = 1

---@type { found: table<number, number>, seen: number, started: boolean? }?
local scan = nil -- the scan in progress
local ticker = nil -- retries the scan each second while one is in progress

-- Market: ruleset + AH type. Forever gives addons an empty realm name (platform-facts: Realm), so the
-- player GUID's server field is the usual key until platform-probe says which identifier separates
-- PvE from PvP. Only when neither is readable is that a failed assumption worth a diagnostic.
local function rulesetKey()
    local realm = GetNormalizedRealmName and GetNormalizedRealmName()
    if realm and realm ~= "" and not util.isSecret(realm) then return realm end
    local guid = UnitGUID("player")
    if guid and not util.isSecret(guid) then
        local _, server = strsplit("-", guid)
        if server and server ~= "" then return "server" .. server end
    end
    ns.diagnose("ruleset", "Mobster: neither the realm name nor your GUID's server is readable"
        .. " - AH prices may mix PvE and PvP markets")
    return "unknown"
end

local function isNeutralAH()
    local mapID = C_Map.GetBestMapForUnit("player")
    return mapID ~= nil and ns.config.neutralAuctionMaps[mapID] == true
end

function Prices.market()
    return rulesetKey() .. (isNeutralAH() and ":neutral" or ":faction")
end

local function history()
    local all = ns.db.prices
    local key = Prices.market()
    all[key] = all[key] or { lastScan = 0, items = {} }
    return all[key]
end

-- Price lookup -------------------------------------------------------------------


-- Median lowest unit price over the last scans that listed the item, in the current market.
function Prices.ah(itemID)
    local h = history().items[itemID]
    return h and ns.Method.median(h) or nil
end

local function vendorAndBind(itemID)
    local _, _, _, _, _, _, _, _, _, _, sellPrice, _, _, bindType = C_Item.GetItemInfo(itemID)
    if sellPrice == nil and C_Item.RequestLoadItemDataByID then C_Item.RequestLoadItemDataByID(itemID) end
    return sellPrice or 0, bindType
end

-- max(vendor, AH × (1 − cut)); vendor when bind on pickup or no AH data.
function Prices.value(itemID)
    local vendor, bindType = vendorAndBind(itemID)
    if bindType == BIND_ON_PICKUP then return vendor end
    return ns.Method.itemValue(vendor, false, Prices.ah(itemID), isNeutralAH() and NEUTRAL_CUT or FACTION_CUT)
end

-- Scan ----------------------------------------------------------------------------

local function selling()
    local frame = AuctionHouseFrame
    if not frame or not frame.GetDisplayMode or not AuctionHouseFrameDisplayMode then return false end
    local mode = frame:GetDisplayMode()
    return mode == AuctionHouseFrameDisplayMode.CommoditiesSell or mode == AuctionHouseFrameDisplayMode.ItemSell
end

local function stop()
    scan = nil
    if ticker then ticker:Cancel(); ticker = nil end
end

-- Keeps every price read so far and starts the cooldown, whether the scan completed or was cut short.
local function store(how)
    local s = scan
    if not s then return end
    local h = history()
    local limit = ns.config.priceScans
    local priced = 0
    for itemID, price in pairs(s.found) do
        local list = h.items[itemID] or {}
        h.items[itemID] = list
        list[#list + 1] = price
        while #list > limit do table.remove(list, 1) end
        priced = priced + 1
    end
    h.lastScan = time()
    stop()
    ns.print(string.format("AH scan %s: %d items priced.", how, priced))
    ns.Value.invalidate()
end

local function collect()
    local s = scan
    if not s then return end
    local results = C_AuctionHouse.GetBrowseResults()
    for i = s.seen + 1, #results do
        local r = results[i]
        local itemID = r.itemKey and r.itemKey.itemID
        if itemID and r.minPrice and r.minPrice > 0 then
            local prev = s.found[itemID]
            if not prev or r.minPrice < prev then s.found[itemID] = r.minPrice end
        end
    end
    s.seen = #results
end

local REQUIRED = { "SendBrowseQuery", "GetBrowseResults", "HasFullBrowseResults", "RequestMoreBrowseResults",
    "IsThrottledMessageSystemReady" }

local function apiPresent()
    if not C_AuctionHouse then return false, "C_AuctionHouse" end
    for _, name in ipairs(REQUIRED) do
        if not C_AuctionHouse[name] then return false, "C_AuctionHouse." .. name end
    end
    return true
end

local function step()
    if not scan then return end
    if not scan.started then
        if selling() or not C_AuctionHouse.IsThrottledMessageSystemReady() then return end
        scan.started = true
        local ok = ns.guard("ah-query", "Mobster: the AH browse query failed - the AH scan is off",
            C_AuctionHouse.SendBrowseQuery, { searchString = "", sorts = {}, filters = {}, itemClassFilters = {} })
        if not ok then stop() end
        return
    end
    if C_AuctionHouse.HasFullBrowseResults() then
        local ok = ns.guard("ah-results", "Mobster: AH browse results were unreadable - the AH scan is off", collect)
        if ok then store("done") else stop() end
    elseif not selling() and C_AuctionHouse.IsThrottledMessageSystemReady() then
        C_AuctionHouse.RequestMoreBrowseResults()
    end
end

local function onResults()
    if not scan or not scan.started then return end
    local ok = ns.guard("ah-results", "Mobster: AH browse results were unreadable - the AH scan is off", collect)
    if ok then step() else stop() end
end

ns.on("AUCTION_HOUSE_SHOW", function()
    if scan then return end
    if time() - history().lastScan < ns.config.ahScanCooldown then return end
    local present, missing = apiPresent()
    if not present then
        ns.diagnose("ah-api", "Mobster: " .. missing .. " is missing - the AH scan is off; items use vendor prices")
        return
    end
    scan = { found = {}, seen = 0 }
    ns.print("AH scan started.")
    step()
    if scan and not ticker then ticker = C_Timer.NewTicker(1, step) end
end)

ns.on("AUCTION_HOUSE_CLOSED", function()
    if not scan then return end
    if not scan.started then -- nothing was queried, so nothing to keep and no cooldown to start
        stop()
        return
    end
    pcall(collect) -- the results may already be gone with the frame
    store("stopped (auction house closed)")
end)

ns.on("AUCTION_HOUSE_BROWSE_RESULTS_UPDATED", onResults)
ns.on("AUCTION_HOUSE_BROWSE_RESULTS_ADDED", onResults)
ns.on("AUCTION_HOUSE_THROTTLED_SYSTEM_READY", step)

ns.onLoad(function()
    ns.db.prices = ns.db.prices or {}
end)

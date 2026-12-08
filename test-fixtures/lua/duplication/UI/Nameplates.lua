-- A coin over nameplates of mobs worth farming (card nameplate-coin).
-- Mobster's own frame, anchored to plate.UnitFrame; the base nameplate frame is never touched.
local _, ns = ...

local util = ns.util
local COIN_TEXTURE = "Interface\\MoneyFrame\\UI-GoldIcon"
local COIN_SIZE = 14

local coins = {}  -- [plate] = coin frame
local units = {}  -- [unit token] = plate

-- nil when the plate has no UnitFrame: the base nameplate frame is never touched (platform-facts: Taint).
local function coinFor(plate)
    local coin = coins[plate]
    if coin then return coin end
    local anchor = plate.UnitFrame
    if not anchor then
        ns.diagnose("nameplate-unitframe", "Mobster: nameplates have no UnitFrame to attach to - nameplate coins are off")
        return nil
    end
    coin = CreateFrame("Frame", nil, anchor)
    coin:SetSize(COIN_SIZE, COIN_SIZE)
    coin:SetPoint("BOTTOM", anchor, "TOP", 0, 2)
    coin:EnableMouse(false)
    local tex = coin:CreateTexture(nil, "OVERLAY")
    tex:SetAllPoints()
    tex:SetTexture(COIN_TEXTURE)
    coins[plate] = coin
    return coin
end

-- A hostile creature whose value per kill plus its band's world-drop value reaches the threshold.
-- Skinning is left out, so every player sees the same coins.
local function worthIt(unit)
    if not UnitCanAttack("player", unit) then return false end
    local guid = UnitGUID(unit)
    if util.isSecret(guid) then
        ns.diagnose("nameplate-guid-secret", "Mobster: creature GUIDs are hidden on nameplates - nameplate coins are off")
        return false
    end
    local npcID = util.npcID(guid)
    if not npcID then return false end
    local v = ns.Value.mob(npcID)
    return v.enough and (v.perKill or 0) + (v.worldDrop or 0) >= ns.config.nameplateCoinThreshold
end

local function update(unit, plate)
    local show = ns.setting("nameplates") and worthIt(unit)
    if show then
        local ok, coin = ns.guard("nameplate-coin", "Mobster: could not attach a coin to a nameplate"
            .. " - nameplate coins are off", coinFor, plate)
        if ok and coin then coin:Show() end
    elseif coins[plate] then
        coins[plate]:Hide()
    end
end

local function refreshAll()
    for unit, plate in pairs(units) do update(unit, plate) end
end

ns.on("NAME_PLATE_UNIT_ADDED", function(_, unit)
    if not (C_NamePlate and C_NamePlate.GetNamePlateForUnit) then
        ns.diagnose("nameplate-api", "Mobster: C_NamePlate.GetNamePlateForUnit is missing - nameplate coins are off")
        return
    end
    local plate = C_NamePlate.GetNamePlateForUnit(unit)
    if not plate then return end
    units[unit] = plate
    update(unit, plate)
end)

ns.on("NAME_PLATE_UNIT_REMOVED", function(_, unit)
    local plate = units[unit]
    units[unit] = nil
    if plate and coins[plate] then coins[plate]:Hide() end
end)

ns.onLoad(function()
    ns.onSettingChanged(function(key)
        if key == "nameplates" then refreshAll() end
    end)
end)

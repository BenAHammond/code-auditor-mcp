-- Where to farm: the best-paying mob types in one zone (card where-to-farm). The zone is the one the
-- world map shows while it is open, else the player's own; the map is only read. Nothing about the
-- player's character changes the list.
-- Choosing a row pins that mob's spawns on the world map (UI/MapPins.lua).
local _, ns = ...

local Farm = {}
ns.Farm = Farm

local money = ns.util.money
local ROWS = 15
local ROW_HEIGHT = 20
local WIDTH = 560

---@class MobsterFarmFrame: Frame
---@field mapID number?
---@field title FontString
---@field empty FontString

---@type MobsterFarmFrame?
local frame = nil
local rows = {}

local function currentMap()
    if WorldMapFrame and WorldMapFrame:IsShown() and WorldMapFrame.GetMapID then
        local mapID = WorldMapFrame:GetMapID()
        if mapID then return mapID end
    end
    return C_Map.GetBestMapForUnit("player")
end

-- Value per kill as the list ranks it: mob value plus world-drop value; skinning is left out so the
-- list is the same for every character.
local function farmValue(v)
    return (v.perKill or 0) + (v.worldDrop or 0)
end

-- Mob types with at least minSamples pooled samples recorded in mapID, best first.
local function candidates(mapID)
    local list = {}
    if not mapID then return list end
    for _, npcID in ipairs(ns.Store.npcIDs()) do
        if (ns.Store.pooled(npcID).zones[mapID] or 0) >= ns.config.minSamples then
            list[#list + 1] = ns.Value.mob(npcID)
        end
    end
    table.sort(list, function(a, b) return farmValue(a) > farmValue(b) end)
    return list
end

local function chooseRow(row)
    local v = row.value
    if not v then return end
    if not ns.Questie.available() then
        ns.print("spawn pins need QuestieDB.")
        return
    end
    if ns.MapPins.show(v.npcID) then
        ns.print("pinned spawns for " .. (v.name or v.npcID) .. "; open the world map on its zone.")
    else
        ns.print("QuestieDB has no spawn points for " .. (v.name or v.npcID) .. ".")
    end
    Farm.refresh()
end

local function makeRow(parent, i)
    local row = CreateFrame("Button", nil, parent)
    row:SetSize(WIDTH - 30, ROW_HEIGHT)
    row:SetPoint("TOPLEFT", parent, "TOPLEFT", 14, -50 - (i - 1) * ROW_HEIGHT)
    row:SetHighlightTexture("Interface\\QuestFrame\\UI-QuestTitleHighlight", "ADD")
    local sel = row:CreateTexture(nil, "BACKGROUND")
    sel:SetAllPoints()
    sel:SetColorTexture(1, 0.82, 0, 0.15)
    row.selectedTex = sel
    local function col(x, w, justify)
        local fs = row:CreateFontString(nil, "OVERLAY", "GameFontHighlightSmall")
        fs:SetPoint("LEFT", row, "LEFT", x, 0)
        fs:SetWidth(w)
        fs:SetJustifyH(justify or "LEFT")
        return fs
    end
    row.name = col(4, 190)
    row.perKill = col(196, 110, "RIGHT")
    row.note = col(320, 200)
    row:SetScript("OnClick", chooseRow)
    return row
end

local function header(parent, text, x, w, justify)
    local fs = parent:CreateFontString(nil, "OVERLAY", "GameFontNormalSmall")
    fs:SetPoint("TOPLEFT", parent, "TOPLEFT", 14 + x, -32)
    fs:SetWidth(w)
    fs:SetJustifyH(justify or "LEFT")
    fs:SetText(text)
end

local function build()
    frame = CreateFrame("Frame", "MobsterFarmFrame", UIParent, "BasicFrameTemplateWithInset") --[[@as MobsterFarmFrame]]
    frame:SetSize(WIDTH, 70 + ROWS * ROW_HEIGHT)
    frame:SetPoint("CENTER")
    frame:SetMovable(true)
    frame:EnableMouse(true)
    frame:RegisterForDrag("LeftButton")
    frame:SetScript("OnDragStart", frame.StartMoving)
    frame:SetScript("OnDragStop", frame.StopMovingOrSizing)
    frame:SetFrameStrata("DIALOG")
    frame.title = frame:CreateFontString(nil, "OVERLAY", "GameFontHighlight")
    frame.title:SetPoint("TOP", frame, "TOP", 0, -5)
    header(frame, "Mob (level)", 4, 190)
    header(frame, "Per kill", 196, 110, "RIGHT")
    frame.empty = frame:CreateFontString(nil, "OVERLAY", "GameFontDisable")
    frame.empty:SetPoint("CENTER")
    for i = 1, ROWS do rows[i] = makeRow(frame, i) end
    -- Follow the world map while the window is open: read its zone, refresh on change.
    frame:SetScript("OnUpdate", function(self)
        if currentMap() ~= self.mapID then Farm.refresh() end
    end)
    tinsert(UISpecialFrames, "MobsterFarmFrame")
end

function Farm.refresh()
    if not frame or not frame:IsShown() then return end
    local mapID = currentMap()
    frame.mapID = mapID
    local info = mapID and C_Map.GetMapInfo and C_Map.GetMapInfo(mapID)
    frame.title:SetText("Mobster: where to farm - " .. (info and info.name or "unknown zone"))
    local list = candidates(mapID)
    local hasQuestie = ns.Questie.available()
    for i = 1, ROWS do
        local row, v = rows[i], list[i]
        row.value = v
        if v then
            row.name:SetText(string.format("%s (%s)", v.name or ("NPC " .. v.npcID), v.level or "?"))
            row.perKill:SetText(money(farmValue(v)))
            row.note:SetText(hasQuestie and "" or "spawn pins need QuestieDB")
            row.selectedTex:SetShown(ns.MapPins.selected() == v.npcID)
            row:Show()
        else
            row:Hide()
        end
    end
    frame.empty:SetText(#list == 0 and "No mob recorded in this zone has enough data yet." or "")
end

function Farm.toggle()
    if not ns.setting("farm") then
        ns.print("Where to farm is off (Options › AddOns › Mobster).")
        return
    end
    if not frame then build() end
    local f = frame ---@cast f -nil
    f:SetShown(not f:IsShown())
    Farm.refresh()
end

ns.onLoad(function()
    ns.onSettingChanged(function(key, on)
        if key == "farm" and not on and frame then frame:Hide() end
    end)
end)

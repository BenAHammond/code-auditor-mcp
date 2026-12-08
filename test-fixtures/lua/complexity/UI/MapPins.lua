-- World map spawn pins (card where-to-farm; glossary map-pin-approach).
-- Mobster's own frames laid over the map canvas. The map is only read, never written: no data
-- providers, no AcquirePin, no fields on WorldMapFrame. Required for the gamepad interface.
local _, ns = ...

local MapPins = {}
ns.MapPins = MapPins

local PIN_TEXTURE = "Interface\\MoneyFrame\\UI-GoldIcon"
local PIN_SIZE = 12
local START_SCALE, END_SCALE, SCALE_FACTOR = 1.0, 1.6, 1.0

---@type Frame?
local host = nil
local pins = {}      -- active pin frames
local pool = {}      -- released pin frames
local selected = nil -- npcID whose spawns are pinned
local spawns = nil   -- Questie.spawns(selected)
local last = {}      -- last map state, for change detection
local hovered = nil  -- pin running the enter path

-- Tooltip ------------------------------------------------------------------------------

local function enter(pin)
    hovered = pin
    local v = ns.Value.mob(selected)
    GameTooltip:SetOwner(pin, "ANCHOR_RIGHT")
    GameTooltip_SetTitle(GameTooltip, v.name or ("NPC " .. selected))
    GameTooltip_AddNormalLine(GameTooltip, "Level " .. (v.level or "?"))
    if v.perKill then -- value per kill as the farm list shows it: mob value plus world drops
        GameTooltip_AddNormalLine(GameTooltip, "≈ " .. ns.util.money(v.perKill + (v.worldDrop or 0)) .. " per kill")
    end
    GameTooltip:Show()
end

local function leave(pin)
    if hovered == pin then hovered = nil end
    if GameTooltip:GetOwner() == pin then GameTooltip:Hide() end
end

-- Pins -----------------------------------------------------------------------------------

local function acquire()
    local pin = table.remove(pool)
    if not pin then
        pin = CreateFrame("Frame", nil, host)
        pin:SetSize(PIN_SIZE, PIN_SIZE)
        local tex = pin:CreateTexture(nil, "OVERLAY")
        tex:SetAllPoints()
        tex:SetTexture(PIN_TEXTURE)
        pin:EnableMouse(true)
        pin:SetScript("OnEnter", enter)
        pin:SetScript("OnLeave", leave)
    end
    pin:Show()
    pins[#pins + 1] = pin
    return pin
end

local function releaseAll()
    for i = #pins, 1, -1 do
        local pin = pins[i]
        leave(pin)
        pin:Hide()
        pin:ClearAllPoints()
        pool[#pool + 1] = pin
        pins[i] = nil
    end
end

local function layout()
    local canvas = WorldMapFrame:GetCanvas()
    local width, height = canvas:GetSize()
    local canvasScale = WorldMapFrame:GetCanvasScale()
    local zoom = WorldMapFrame:GetCanvasZoomPercent()
    local t = math.min(math.max(SCALE_FACTOR * zoom, 0), 1)
    local scale = (START_SCALE + (END_SCALE - START_SCALE) * t) / canvasScale * WorldMapFrame:GetGlobalPinScale()
    for _, pin in ipairs(pins) do
        pin:SetScale(scale)
        pin:ClearAllPoints()
        pin:SetPoint("CENTER", canvas, "TOPLEFT", width * pin.x / scale, -height * pin.y / scale)
    end
end

local function rebuild()
    releaseAll()
    local mapID = WorldMapFrame:GetMapID()
    local points = spawns and mapID and spawns[mapID]
    if not points or not ns.setting("farm") then return end
    local level = WorldMapFrame:GetPinFrameLevelsManager():GetValidFrameLevel("PIN_FRAME_LEVEL_AREA_POI")
    if host then host:SetFrameLevel(level) end
    for _, p in ipairs(points) do
        local pin = acquire()
        pin.x, pin.y = p[1], p[2]
        pin:SetFrameLevel(level + 1)
    end
    layout()
end

-- Gamepad hover: the visible pin nearest the cursor within reach runs the enter/leave path.
local function gamepadHover()
    if not (C_GamePad and C_GamePad.IsEnabled and C_GamePad.IsEnabled()) then return end
    for _, pin in ipairs(pins) do
        if pin:IsMouseOver() then return end -- a pin the mouse is really over keeps the hover
    end
    local cx, cy = GetCursorPosition()
    local best, bestDist = nil, ns.config.gamepadPinReach
    for _, pin in ipairs(pins) do
        local px, py = pin:GetCenter()
        if px then
            local s = pin:GetEffectiveScale()
            local uiScale = UIParent:GetEffectiveScale()
            local dx, dy = (px * s - cx) / uiScale, (py * s - cy) / uiScale
            local dist = math.sqrt(dx * dx + dy * dy)
            if dist <= bestDist then best, bestDist = pin, dist end
        end
    end
    if best ~= hovered then
        if hovered then leave(hovered) end
        if best then enter(best) end
    end
end

local function onUpdate()
    if not WorldMapFrame:IsVisible() then return end
    local canvas = WorldMapFrame:GetCanvas()
    local mapID = WorldMapFrame:GetMapID()
    local w, h = canvas:GetSize()
    local cs, zoom, gps = WorldMapFrame:GetCanvasScale(), WorldMapFrame:GetCanvasZoomPercent(),
        WorldMapFrame:GetGlobalPinScale()
    if mapID ~= last.mapID or last.dirty then
        last.mapID, last.dirty = mapID, false
        last.w, last.h, last.cs, last.zoom, last.gps = w, h, cs, zoom, gps
        rebuild()
    elseif w ~= last.w or h ~= last.h or cs ~= last.cs or zoom ~= last.zoom or gps ~= last.gps then
        last.w, last.h, last.cs, last.zoom, last.gps = w, h, cs, zoom, gps
        layout()
    end
    gamepadHover()
end

local function safeUpdate()
    local ok = ns.guard("map-pins", "Mobster: the world map did not behave as expected - map pins are off", onUpdate)
    if not ok and host then
        host:SetScript("OnUpdate", nil)
        releaseAll()
    end
end

local function onMapHidden(_, frame)
    if frame == WorldMapFrame and hovered then leave(hovered) end
end

local function ensureHost()
    if host then return end
    if not (WorldMapFrame and WorldMapFrame.GetCanvas and WorldMapFrame.GetPinFrameLevelsManager) then
        ns.diagnose("map-api", "Mobster: the world map canvas API is missing - map pins are off")
        return
    end
    host = CreateFrame("Frame")
    host:SetParent(WorldMapFrame:GetCanvas())
    host:SetAllPoints(WorldMapFrame:GetCanvas())
    host:EnableMouse(false)
    host:SetScript("OnUpdate", safeUpdate)
    if EventRegistry then
        EventRegistry:RegisterCallback("UIParentPanelManager.HideUIPanel", onMapHidden, host)
        EventRegistry:RegisterCallback("UIParentPanelManager.ForcePanelHide", onMapHidden, host)
    end
end

-- API ------------------------------------------------------------------------------------

-- Pins npcID's spawns. Returns false when QuestieDB has none for it.
function MapPins.show(npcID)
    selected = npcID
    spawns = ns.Questie.spawns(npcID)
    ensureHost()
    last.dirty = true
    return host ~= nil and spawns ~= nil and next(spawns) ~= nil
end

function MapPins.clear()
    selected, spawns = nil, nil
    last.dirty = true
    if host then releaseAll() end
end

function MapPins.selected() return selected end

ns.onLoad(function()
    ns.onSettingChanged(function(key, on)
        if key == "farm" and not on then MapPins.clear() end
    end)
end)

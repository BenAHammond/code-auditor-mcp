-- /mobster probe: answers the platform-probe card's questions in game.
-- Every finding is printed and saved to MobsterDB.probe.log, so the
-- SavedVariables file (WTF/Account/<account>/SavedVariables/Mobster.lua)
-- carries the evidence back after logout.
local _, ns = ...

local Probe = {}
ns.Probe = Probe

local MAX_LOG = 2000
local BURST_SIZE = 20
local BURST_REPORT_DELAY = 30 -- seconds after a burst's first arrival
local CHANNEL_SETTLE_DELAY = 3 -- seconds after JoinChannelByName before reading the channel id

local issecret = issecretvalue

local function isSecret(v)
    return issecret ~= nil and issecret(v) == true
end

-- Safe text for any value, including a secret one.
local function show(v)
    if isSecret(v) then return "<secret>" end
    if v == nil then return "nil" end
    return tostring(v)
end

local function prefix() return ns.config.addonPrefix end

local function now() return GetTimePreciseSec() end

local function inCombat()
    return InCombatLockdown() or UnitAffectingCombat("player") == true
end

-- Session state (not saved).
local seen = {}        -- once-per-session dedupe keys
local bursts = {}      -- incoming burst tallies, keyed by sender .. id
local lootWindow = nil -- the open loot window's slots and cleared slots
local covered = {}     -- which questions have evidence this session

local function db() return ns.db.probe end

local function log(key, text)
    local p = db()
    if not p then return end
    p.log[#p.log + 1] = string.format("%s %s %s: %s", date("%Y-%m-%d %H:%M:%S"), Probe.who or "?", key, text)
    while #p.log > MAX_LOG do table.remove(p.log, 1) end
    if p.verbose then
        ns.print("|cffffd200" .. key .. "|r " .. text)
    end
end

local function once(key)
    if seen[key] then return false end
    seen[key] = true
    return true
end

-- Returns npcID (number or nil) and the GUID's unit type, or "secret"/"nil".
local function parseGuid(guid)
    if guid == nil then return nil, "nil" end
    if isSecret(guid) then return nil, "secret" end
    local unitType, _, _, _, _, npcID = strsplit("-", guid)
    return tonumber(npcID), unitType
end

local function fnStatus(name, fn)
    return name .. "=" .. (fn and "present" or "absent")
end

---------------------------------------------------------------------------
-- Environment, realm, player GUID, chat lockdown
---------------------------------------------------------------------------

function Probe.environment()
    local version, build, buildDate, toc = GetBuildInfo()
    log("env", string.format("build %s (%s, %s) toc %s WOW_PROJECT_ID=%s WOW_PROJECT_CAMELOT=%s",
        show(version), show(build), show(buildDate), show(toc), show(WOW_PROJECT_ID), show(WOW_PROJECT_CAMELOT)))
    log("env", table.concat({
        fnStatus("issecretvalue", issecret),
        fnStatus("GetLootSourceInfo", GetLootSourceInfo),
        fnStatus("C_EncodingUtil", C_EncodingUtil),
        fnStatus("TooltipDataProcessor", TooltipDataProcessor),
        fnStatus("JoinChannelByName", JoinChannelByName),
        fnStatus("ChatFrame_RemoveChannel", ChatFrame_RemoveChannel),
        fnStatus("ChatFrameUtil.RemoveChannel", ChatFrameUtil and ChatFrameUtil.RemoveChannel),
        fnStatus("C_ChatInfo.InChatMessagingLockdown", C_ChatInfo.InChatMessagingLockdown),
        fnStatus("IsPVPServer", IsPVPServer),
        fnStatus("GetRealmID", GetRealmID),
    }, " "))
end

function Probe.realm()
    local guid = UnitGUID("player")
    local guidServer = "?"
    if guid and not isSecret(guid) then
        local _, server = strsplit("-", guid)
        guidServer = server
    end
    local function call(fn)
        if not fn then return "absent" end
        local ok, v = pcall(fn)
        return ok and ("\"" .. show(v) .. "\"") or ("error " .. tostring(v))
    end
    local warMode = C_PvP and C_PvP.IsWarModeDesired and call(C_PvP.IsWarModeDesired) or "absent"
    log("realm", string.format(
        "GetRealmName=%s GetNormalizedRealmName=%s guidServer=%s IsPVPServer=%s GetRealmID=%s warMode=%s faction=%s",
        call(GetRealmName), call(GetNormalizedRealmName), show(guidServer), call(IsPVPServer), call(GetRealmID),
        warMode, show(UnitFactionGroup("player"))))
    covered.realm = true
end

function Probe.playerGuid()
    local guid = UnitGUID("player")
    local name = UnitName("player")
    local key = show(name) .. "/" .. show(UnitClassBase and UnitClassBase("player") or "")
    local p = db()
    local prev = p.guids[key]
    local text
    if isSecret(guid) then
        text = "player GUID is secret"
    elseif prev == nil then
        text = "first login recorded: " .. guid .. " (log in again to compare)"
    elseif prev.guid == guid then
        text = "STABLE: " .. guid .. " same as login at " .. prev.at
        covered.guid = true
    else
        text = "CHANGED: was " .. prev.guid .. " at " .. prev.at .. ", now " .. guid
        covered.guid = true
    end
    log("guid", key .. " " .. text)
    if not isSecret(guid) then
        p.guids[key] = { guid = guid, at = date("%Y-%m-%d %H:%M:%S") }
    end
end

function Probe.lockdown()
    local fn = C_ChatInfo.InChatMessagingLockdown
    if fn then
        local ok, v = pcall(fn)
        log("lockdown", "InChatMessagingLockdown -> " .. (ok and show(v) or ("error " .. tostring(v))))
    else
        log("lockdown", "C_ChatInfo.InChatMessagingLockdown absent")
    end
    log("lockdown", "IsInInstance -> " .. show((IsInInstance())))
end

---------------------------------------------------------------------------
-- Channel, prefix, sending
---------------------------------------------------------------------------

function Probe.registerPrefix()
    local ok, res = pcall(C_ChatInfo.RegisterAddonMessagePrefix, prefix())
    log("prefix", string.format("RegisterAddonMessagePrefix(%s) ok=%s result=%s", prefix(), tostring(ok), show(res)))
end

local function hideChannelFromChat(name)
    local remove = ChatFrame_RemoveChannel or (ChatFrameUtil and ChatFrameUtil.RemoveChannel)
    if not remove then
        log("channel", "no ChatFrame_RemoveChannel / ChatFrameUtil.RemoveChannel; channel left in chat windows")
        return
    end
    local results = {}
    for i = 1, (NUM_CHAT_WINDOWS or 10) do
        local cf = _G["ChatFrame" .. i]
        if cf then
            local ok, err = pcall(remove, cf, name)
            results[#results + 1] = i .. "=" .. (ok and "ok" or tostring(err))
        end
    end
    log("channel", "removed from chat windows: " .. table.concat(results, " "))
end

function Probe.joinChannel()
    local name = ns.config.channelName
    local ok, a, b = pcall(JoinChannelByName, name)
    log("channel", string.format("JoinChannelByName(%s) ok=%s returns=%s,%s", name, tostring(ok), show(a), show(b)))
    C_Timer.After(CHANNEL_SETTLE_DELAY, function()
        local id, cname = GetChannelName(name)
        log("channel", string.format("GetChannelName(%s) -> id=%s name=%s", name, show(id), show(cname)))
        if id and not isSecret(id) and id > 0 then
            Probe.channelId = id
            covered.join = true
            hideChannelFromChat(name)
        else
            Probe.channelId = nil
            log("channel", "NOT JOINED")
        end
    end)
end

local function send(body)
    if not Probe.channelId then
        log("send", "not in " .. ns.config.channelName .. "; run /mobster probe first")
        return false, "no channel"
    end
    local ok, res = pcall(C_ChatInfo.SendAddonMessage, prefix(), body, "CHANNEL", Probe.channelId)
    return ok, res
end

local function padTo(body, size)
    if #body >= size then return body:sub(1, size) end
    return body .. string.rep("x", size - #body)
end

function Probe.sendSizes()
    for _, size in ipairs({ 255, 256 }) do
        local body = padTo("P|" .. size .. "|", size)
        local ok, res = send(body)
        log("send", string.format("%d-byte CHANNEL message ok=%s result=%s", size, tostring(ok), show(res)))
    end
end

function Probe.burst()
    local id = math.random(1000, 9999)
    local results = {}
    local started = now()
    for i = 1, BURST_SIZE do
        local ok, res = send(string.format("B|%d|%d|%d", id, i, BURST_SIZE))
        results[#results + 1] = ok and show(res) or ("err:" .. tostring(res))
    end
    log("burst", string.format("sent burst %d (%d messages in %.3fs); send results: %s",
        id, BURST_SIZE, now() - started, table.concat(results, ",")))
end

---------------------------------------------------------------------------
-- Encoding
---------------------------------------------------------------------------

-- A representative sync entry as a compact Lua-ish string.
local SAMPLE_ENTRY = "{c=\"Player-1234-0ABCDEF0\",n=299,v=57,m=\"Young Wolf\",l=2,s=50,k=1250,"
    .. "i={[750]=31,[7073]=12,[7074]=9,[2672]=40},ss=7,sk={[2318]=7,[783]=2},t=1796432323}"

local function encodeEntry(entry)
    local E = C_EncodingUtil
    local compressed = E.CompressString(entry)
    return E.EncodeBase64(compressed), #compressed
end

local function decodeEntry(text)
    local E = C_EncodingUtil
    return E.DecompressString(E.DecodeBase64(text))
end

function Probe.encoding()
    local E = C_EncodingUtil
    if not E then
        log("encoding", "C_EncodingUtil absent")
        return
    end
    local names = {}
    for k in pairs(E) do names[#names + 1] = k end
    table.sort(names)
    log("encoding", "C_EncodingUtil has: " .. table.concat(names, ","))

    local ok, encoded, compressedLen = pcall(encodeEntry, SAMPLE_ENTRY)
    if not ok then
        log("encoding", "encode error: " .. tostring(encoded))
        return
    end
    local ok2, decoded = pcall(decodeEntry, encoded)
    log("encoding", string.format("round trip %s: raw %d bytes, compressed %d, base64 %d%s",
        (ok2 and decoded == SAMPLE_ENTRY) and "EQUAL" or "DIFFERENT",
        #SAMPLE_ENTRY, compressedLen, #encoded, ok2 and "" or (" decode error " .. tostring(decoded))))
    covered.encoding = ok2 and decoded == SAMPLE_ENTRY

    if not Probe.channelId then
        log("encoding", "not in channel; wire test skipped")
    elseif #encoded + 2 > 255 then
        log("encoding", "encoded entry exceeds one message; wire test skipped (sync will chunk)")
    else
        local sent, res = send("E|" .. encoded)
        log("encoding", string.format("sent encoded entry over channel ok=%s result=%s", tostring(sent), show(res)))
    end
end

---------------------------------------------------------------------------
-- Receiving
---------------------------------------------------------------------------

local function onAddonMessage(_, msgPrefix, text, distribution, sender, ...)
    if isSecret(msgPrefix) or msgPrefix ~= prefix() then return end
    if isSecret(text) then
        log("recv", "message text is secret from " .. show(sender))
        return
    end
    local from = show(sender)
    if once("recvargs:" .. from) then
        local rest = { ... }
        local extra = {}
        for i = 1, select("#", ...) do extra[#extra + 1] = show(rest[i]) end
        log("recv", string.format("first message from %s: distribution=%s extra args=%s",
            from, show(distribution), table.concat(extra, ",")))
    end
    local kind = text:sub(1, 1)
    if kind == "P" then
        local size = tonumber(text:match("^P|(%d+)|"))
        log("recv", string.format("sized message from %s: sent %s bytes, arrived %d bytes, %s",
            from, show(size), #text, (size == #text) and "INTACT" or "TRUNCATED"))
        covered.channelMessage = true
    elseif kind == "B" then
        local _, id, seq, total = strsplit("|", text)
        local key = from .. ":" .. id
        local b = bursts[key]
        if not b then
            b = { first = now(), count = 0, total = tonumber(total), seqs = {} }
            bursts[key] = b
            C_Timer.After(BURST_REPORT_DELAY, function()
                log("burst", string.format("burst %s from %s: received %d/%d over %.2fs, order %s",
                    id, from, b.count, b.total or 0, (b.last or b.first) - b.first, table.concat(b.seqs, ",")))
                covered.throughput = true
                bursts[key] = nil
            end)
        end
        b.count = b.count + 1
        b.last = now()
        b.seqs[#b.seqs + 1] = seq
    elseif kind == "E" then
        local ok, decoded = pcall(decodeEntry, text:sub(3))
        log("recv", string.format("encoded entry from %s: %s", from,
            (ok and decoded == SAMPLE_ENTRY) and "DECODED EQUAL" or ("FAILED " .. show(decoded))))
    end
end

---------------------------------------------------------------------------
-- Loot
---------------------------------------------------------------------------

local function onLootReady(_, autoLoot)
    lootWindow = { readyAt = now(), cleared = {}, autoLoot = autoLoot }
end

local function onLootOpened(_, autoLoot, isFromItem)
    lootWindow = lootWindow or { cleared = {} }
    local n = GetNumLootItems()
    local targetNpc, targetType = parseGuid(UnitGUID("target"))
    log("loot", string.format("window: %d slots autoLoot=%s fromItem=%s inGroup=%s target=%s:%s readyToOpen=%s",
        n, show(autoLoot), show(isFromItem), show(IsInGroup()), show(targetType), show(targetNpc),
        lootWindow.readyAt and string.format("%.3fs", now() - lootWindow.readyAt) or "no LOOT_READY"))
    for slot = 1, n do
        local _, name, qty, currencyID, quality = GetLootSlotInfo(slot)
        local link = GetLootSlotLink(slot)
        local sources = {}
        if GetLootSourceInfo then
            local src = { GetLootSourceInfo(slot) }
            for i = 1, #src, 2 do
                local guid = src[i]
                local npcID, unitType = parseGuid(guid)
                sources[#sources + 1] = string.format("%s:%s x%s", show(unitType), show(npcID), show(src[i + 1]))
            end
        end
        log("loot", string.format("  slot %d type=%s %s qty=%s quality=%s currency=%s sources=[%s]",
            slot, show(GetLootSlotType(slot)), show(link or name), show(qty), show(quality), show(currencyID),
            table.concat(sources, "; ")))
    end
    covered.loot = true
end

local function onLootSlotCleared(_, slot)
    if lootWindow then lootWindow.cleared[#lootWindow.cleared + 1] = show(slot) end
end

local function onLootClosed()
    if lootWindow then
        log("loot", "closed; cleared slots: " .. (#lootWindow.cleared > 0 and table.concat(lootWindow.cleared, ",") or "none"))
    end
    lootWindow = nil
end

---------------------------------------------------------------------------
-- Units: nameplates, tooltips, target, mouseover
---------------------------------------------------------------------------

local function probeUnit(source, unit, guid)
    guid = guid or UnitGUID(unit)
    local npcID, unitType = parseGuid(guid)
    if unitType == "Player" or unitType == "Pet" then return end
    local combat = inCombat()
    local key = source .. ":" .. (npcID or unitType) .. ":" .. (combat and "combat" or "calm")
    if not once(key) then return end
    local level = unit and UnitLevel(unit)
    local name = unit and UnitName(unit)
    log("unit", string.format("%s %s: guid %s type=%s npcID=%s level=%s%s name=%s",
        source, combat and "IN COMBAT" or "out of combat",
        isSecret(guid) and "SECRET" or "readable", show(unitType), show(npcID),
        show(level), isSecret(level) and " (secret)" or "", show(name)))
    covered[source .. (combat and "Combat" or "Calm")] = true
end

local function onNamePlateAdded(_, unit)
    probeUnit("nameplate", unit)
end

local function onTargetChanged()
    if UnitExists("target") then probeUnit("target", "target") end
end

local function onMouseover()
    if UnitExists("mouseover") then probeUnit("mouseover", "mouseover") end
end

local function hookTooltip()
    if not (TooltipDataProcessor and Enum.TooltipDataType and Enum.TooltipDataType.Unit) then
        log("tooltip", "TooltipDataProcessor or Enum.TooltipDataType.Unit absent")
        return
    end
    TooltipDataProcessor.AddTooltipPostCall(Enum.TooltipDataType.Unit, function(tooltip, data)
        if tooltip ~= GameTooltip or not (db() and db().enabled) then return end
        local guid = data and data.guid
        local _, unit = tooltip:GetUnit()
        probeUnit("tooltip", unit, guid)
    end)
end

local function onSpellcast(_, unit, _, spellID)
    if unit ~= "player" then return end
    local key = isSecret(spellID) and "spell:secret" or ("spell:" .. tostring(spellID))
    if not once(key) then return end
    local name = (not isSecret(spellID)) and C_Spell and C_Spell.GetSpellName and C_Spell.GetSpellName(spellID)
    log("spell", string.format("UNIT_SPELLCAST_SUCCEEDED player spellID=%s%s name=%s",
        show(spellID), isSecret(spellID) and " (secret)" or "", show(name)))
end

---------------------------------------------------------------------------
-- Wiring
---------------------------------------------------------------------------

local function enabled() return db() and db().enabled end

local function guarded(fn)
    return function(...)
        if enabled() then fn(...) end
    end
end

ns.onLoad(function()
    ns.db.probe = ns.db.probe or { log = {}, guids = {}, enabled = false, verbose = true }
    Probe.who = show(UnitName("player"))
    hookTooltip()
end)

local loggedIn = false
ns.on("PLAYER_ENTERING_WORLD", function(_, isInitialLogin, isReload)
    if not enabled() then return end
    Probe.who = show(UnitName("player"))
    if loggedIn then
        Probe.lockdown()
        return
    end
    loggedIn = true
    log("session", string.format("start initialLogin=%s reload=%s", show(isInitialLogin), show(isReload)))
    Probe.environment()
    Probe.realm()
    Probe.playerGuid()
    Probe.lockdown()
    Probe.registerPrefix()
    Probe.joinChannel()
end)

ns.on("CHAT_MSG_ADDON", guarded(onAddonMessage))
ns.on("LOOT_READY", guarded(onLootReady))
ns.on("LOOT_OPENED", guarded(onLootOpened))
ns.on("LOOT_SLOT_CLEARED", guarded(onLootSlotCleared))
ns.on("LOOT_CLOSED", guarded(onLootClosed))
ns.on("NAME_PLATE_UNIT_ADDED", guarded(onNamePlateAdded))
ns.on("PLAYER_TARGET_CHANGED", guarded(onTargetChanged))
ns.on("UPDATE_MOUSEOVER_UNIT", guarded(onMouseover))
ns.on("UNIT_SPELLCAST_SUCCEEDED", guarded(onSpellcast))

---------------------------------------------------------------------------
-- Report and slash command
---------------------------------------------------------------------------

local CHECKLIST = {
    { "join", "joined the channel from addon code" },
    { "channelMessage", "received a sized CHANNEL message from another player" },
    { "throughput", "received a burst from another player" },
    { "encoding", "C_EncodingUtil round trip equal" },
    { "loot", "looted a corpse with sources logged" },
    { "nameplateCalm", "nameplate GUID out of combat" },
    { "nameplateCombat", "nameplate GUID in combat" },
    { "tooltipCalm", "tooltip GUID out of combat" },
    { "tooltipCombat", "tooltip GUID in combat" },
    { "targetCalm", "target level out of combat" },
    { "targetCombat", "target level in combat" },
    { "guid", "player GUID compared across two logins" },
    { "realm", "realm identifiers logged" },
}

local function reportDiagnostics()
    local d = ns.db.diagnostics
    local keys = {}
    for key in pairs(d or {}) do keys[#keys + 1] = key end
    table.sort(keys)
    if #keys == 0 then
        ns.print("diagnostics: no platform assumption has failed.")
        return
    end
    ns.print("diagnostics (failed platform assumptions, all sessions):")
    for _, key in ipairs(keys) do
        local item = d[key]
        print(string.format("  %s x%d, last %s: %s", key, item.count, item.last, item.text))
    end
end

function Probe.report()
    reportDiagnostics()
    if not enabled() then return end
    ns.print("probe checklist (this session):")
    for _, item in ipairs(CHECKLIST) do
        print(string.format("  %s %s", covered[item[1]] and "|cff00ff00done|r" or "|cffff5555todo|r", item[2]))
    end
    print(string.format("  %d lines saved to MobsterDB.probe.log; they reach disk at logout or /reload", #db().log))
end

local SUBCOMMANDS = {
    [""] = function()
        Probe.environment()
        Probe.realm()
        Probe.lockdown()
        Probe.encoding()
        if not Probe.channelId then Probe.joinChannel() end
        Probe.report()
        ns.print("next: '/mobster probe send' and '/mobster probe burst' on one character while another is online;"
            .. " loot, target and hover mobs in and out of combat; log in twice for the GUID check.")
    end,
    send = function() Probe.sendSizes() end,
    burst = function() Probe.burst() end,
    encode = function() Probe.encoding() end,
    report = function() Probe.report() end,
    quiet = function() db().verbose = false; ns.print("probe chat output off (still logging)") end,
    loud = function() db().verbose = true; ns.print("probe chat output on") end,
    off = function() db().enabled = false; ns.print("probe off") end,
    on = function() db().enabled = true; ns.print("probe on; /reload to rejoin the channel") end,
    clear = function() wipe(db().log); ns.print("probe log cleared") end,
}

ns.commands.probe = {
    help = "platform checks: probe [send|burst|encode|report|quiet|loud|on|off|clear]",
    fn = function(rest)
        local sub = SUBCOMMANDS[rest:lower()]
        if not sub then
            ns.print("unknown probe command: " .. rest)
            return
        end
        -- '/mobster probe' turns the probe on; it stays on (passive checks, login checks) until 'off'.
        if rest == "" then db().enabled = true end
        if not enabled() and rest:lower() ~= "on" and rest:lower() ~= "report" then
            ns.print("probe is off; run '/mobster probe' first")
            return
        end
        sub()
    end,
}

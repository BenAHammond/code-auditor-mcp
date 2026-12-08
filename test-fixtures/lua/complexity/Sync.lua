-- Peer sync over a hidden custom channel (card peer-sync; glossary sharing-network).
-- Every broadcastInterval one entry goes out: own changed entries first, otherwise the next held
-- entry in rotation. Any client relays any entry; Store.merge keeps the higher version.
local _, ns = ...

local Sync = {}
ns.Sync = Sync

local util = ns.util
local PARTIAL_TIMEOUT = 120 -- seconds before an incomplete multi-part entry is dropped
local JOIN_DELAY = 10       -- seconds after login, so General/Trade keep their usual numbers

local SILENT_AFTER = 10      -- sends with no arrival at all before "channel is silent" is diagnosed

local channelId = nil
local partial = {} -- [sender .. id] = { n, parts = {}, count, at }
local sent, arrived = 0, 0

local function prefix() return ns.config.addonPrefix end
local function channelName() return ns.config.channelName end

Sync.serialize = ns.Wire.serialize
Sync.deserialize = ns.Wire.deserialize

local function encode(e)
    local E = C_EncodingUtil
    return E.EncodeBase64(E.CompressString(Sync.serialize(e)))
end

local function decode(text)
    local E = C_EncodingUtil
    local ok, raw = pcall(function() return E.DecompressString(E.DecodeBase64(text)) end)
    if not ok or type(raw) ~= "string" then return nil end
    return Sync.deserialize(raw)
end

-- Channel ----------------------------------------------------------------------------------

local function hideFromChat()
    local remove = ChatFrame_RemoveChannel or (ChatFrameUtil and ChatFrameUtil.RemoveChannel)
    if not remove then
        ns.diagnose("channel-hide", "Mobster: no chat API to remove a channel from chat windows"
            .. " - MobsterNet may appear in your chat channel list")
        return
    end
    for i = 1, (NUM_CHAT_WINDOWS or 10) do
        local cf = _G["ChatFrame" .. i]
        if cf then pcall(remove, cf, channelName()) end
    end
end

local function refreshChannel()
    local id = GetChannelName(channelName())
    channelId = (id and not util.isSecret(id) and id > 0) and id or nil
    if channelId then hideFromChat() end
end

local function join()
    refreshChannel()
    if channelId then return end
    ns.guard("channel-join-error", "Mobster: JoinChannelByName failed - sharing is off", JoinChannelByName, channelName())
    C_Timer.After(3, function()
        refreshChannel()
        if not channelId then
            ns.diagnose("channel-join", "Mobster: addon code could not join the " .. channelName()
                .. " channel - sharing is off")
        end
    end)
end

-- Suppress join/leave notices for the Mobster channel.
local function noticeFilter(_, _, _, _, _, _, _, _, _, _, baseName)
    return baseName == channelName()
end

local function addFilter(event, fn)
    local add = ChatFrame_AddMessageEventFilter or (ChatFrameUtil and ChatFrameUtil.AddMessageEventFilter)
    if not add then
        ns.diagnose("channel-notice", "Mobster: no chat filter API - MobsterNet join notices may show in chat")
        return
    end
    ns.guard("channel-notice-error", "Mobster: chat filter refused - MobsterNet join notices may show in chat",
        add, event, fn)
end

-- Sending ----------------------------------------------------------------------------------

local function canSend()
    if not channelId or IsInInstance() then return false end
    local lockdown = C_ChatInfo.InChatMessagingLockdown
    if lockdown then
        local ok, locked = pcall(lockdown)
        if ok and locked == true then return false end
    end
    return true
end

-- Enum name for a SendAddonMessage result, when the client has the enum.
local function resultName(result)
    local enum = Enum and Enum.SendAddonMessageResult
    if enum then
        for name, value in pairs(enum) do
            if value == result then return name end
        end
    end
    return tostring(result)
end

local function checkSendResult(result)
    if result == nil or result == true or result == 0 then return true end
    local name = resultName(result)
    if name:find("Throttle") then
        ns.diagnose("send-throttled", "Mobster: channel messages are being throttled (" .. name
            .. ") - sharing is slower")
    else
        ns.diagnose("send-refused", "Mobster: the client refused a channel message (" .. name
            .. ") - sharing is off")
    end
    return false
end

function Sync.send(e)
    if not C_EncodingUtil then
        ns.diagnose("encoding-missing", "Mobster: C_EncodingUtil is missing - sharing is off")
        return false
    end
    local ok, payload = pcall(encode, e)
    if not ok then
        ns.diagnose("encoding", "Mobster: C_EncodingUtil could not encode an entry (" .. tostring(payload)
            .. ") - sharing is off")
        return false
    end
    local messages = ns.Wire.chunks(payload, string.format("%x", math.random(0, 0xFFFFFF)))
    if not messages then return false end
    for _, message in ipairs(messages) do
        local okSend, result = ns.guard("send-error", "Mobster: SendAddonMessage failed - sharing is off",
            C_ChatInfo.SendAddonMessage, prefix(), message, "CHANNEL", channelId)
        if not okSend or not checkSendResult(result) then return false end
    end
    sent = sent + 1
    if sent >= SILENT_AFTER and arrived == 0 then
        ns.diagnose("channel-silent", "Mobster: no Mobster channel message has arrived, not even our own"
            .. " - sharing may be off")
    end
    return true
end

local function broadcast()
    if not canSend() then return end
    local e = ns.Store.takeDirtyOwn() or ns.Store.nextHeld()
    if e then Sync.send(e) end
end

-- Receiving ----------------------------------------------------------------------------------

local function prunePartial()
    local cutoff = GetTime() - PARTIAL_TIMEOUT
    for key, p in pairs(partial) do
        if p.at < cutoff then partial[key] = nil end
    end
end

local function receive(_, msgPrefix, text, _, sender)
    if util.isSecret(msgPrefix) or msgPrefix ~= prefix() then return end
    arrived = arrived + 1
    if util.isSecret(text) or util.isSecret(sender) then
        ns.diagnose("recv-secret", "Mobster: received channel messages are hidden from addons - receiving is off")
        return
    end
    local id, i, n, chunk = ns.Wire.parseChunk(text)
    if not id then return end
    local payload
    if n == 1 then
        payload = chunk
    else
        local key = tostring(sender) .. id
        local p = partial[key]
        if not p then
            prunePartial()
            p = { n = n, parts = {}, count = 0, at = GetTime() }
            partial[key] = p
        end
        if p.n ~= n or p.parts[i] then return end
        p.parts[i] = chunk
        p.count = p.count + 1
        if p.count < n then return end
        partial[key] = nil
        payload = table.concat(p.parts)
    end
    local e = decode(payload)
    if e then
        ns.Store.merge(e, false)
    else
        ns.diagnose("decode", "Mobster: a received entry did not decode - it was ignored")
    end
end

-- Lifecycle ----------------------------------------------------------------------------------

local started = false
ns.on("PLAYER_ENTERING_WORLD", function()
    if started then
        refreshChannel()
        return
    end
    started = true
    local okPrefix, result = ns.guard("prefix-error", "Mobster: RegisterAddonMessagePrefix failed - sharing is off",
        C_ChatInfo.RegisterAddonMessagePrefix, prefix())
    if okPrefix and result ~= nil and result ~= true and result ~= 0 then
        ns.diagnose("prefix", "Mobster: the addon prefix " .. prefix() .. " was refused (" .. tostring(result)
            .. ") - sharing is off")
    end
    addFilter("CHAT_MSG_CHANNEL_NOTICE", noticeFilter)
    addFilter("CHAT_MSG_CHANNEL_NOTICE_USER", noticeFilter)
    C_Timer.After(JOIN_DELAY, join)
    C_Timer.NewTicker(ns.config.broadcastInterval, broadcast)
end)

ns.on("CHANNEL_UI_UPDATE", refreshChannel)
ns.on("CHAT_MSG_ADDON", receive)

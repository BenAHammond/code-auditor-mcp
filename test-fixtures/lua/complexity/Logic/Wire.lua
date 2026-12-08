-- The sync entry on the wire (glossary sharing-network). Pure Lua: reads no game API.
-- An entry is twelve "|"-separated fields; counts are "id:n" pairs joined by ",". Text received is
-- parsed field by field and never executed; anything malformed returns nil.
local _, ns = ...

local Wire = {}
ns.Wire = Wire

Wire.VERSION = "2"
Wire.MAX_COUNTS = 200    -- pairs per counts field, on receive
Wire.MAX_MESSAGE = 255   -- bytes per addon message
Wire.MAX_PARTS = 99

local split = ns.Parse.split

local function countsToString(t)
    local ids = {}
    for id in pairs(t) do ids[#ids + 1] = id end
    table.sort(ids)
    local parts = {}
    for i, id in ipairs(ids) do parts[i] = id .. ":" .. t[id] end
    return table.concat(parts, ",")
end

local function countsFromString(s)
    local t = {}
    if s == "" then return t end
    local pairsList = split(s, ",")
    if #pairsList > Wire.MAX_COUNTS then return nil end
    for _, pair in ipairs(pairsList) do
        local id, n = pair:match("^(%d+):(%d+)$")
        if not id then return nil end
        t[tonumber(id)] = tonumber(n)
    end
    return t
end

local function count(s)
    if not s:match("^%d+$") then return nil end
    return tonumber(s)
end

function Wire.serialize(e)
    local name = (e.name or ""):gsub("[|\n]", "")
    return table.concat({
        Wire.VERSION, e.contributor, e.npcID, e.version, name, e.level or 0, e.samples, e.coin,
        e.skinSamples, countsToString(e.zones), countsToString(e.items), countsToString(e.skins),
    }, "|")
end

function Wire.deserialize(s)
    if type(s) ~= "string" then return nil end
    local f = split(s, "|")
    if f[1] ~= Wire.VERSION or #f ~= 12 then return nil end
    local npcID, version, level = count(f[3]), count(f[4]), count(f[6])
    local samples, coin, skinSamples = count(f[7]), count(f[8]), count(f[9])
    if not (npcID and version and level and samples and coin and skinSamples) then return nil end
    local zones, items, skins = countsFromString(f[10]), countsFromString(f[11]), countsFromString(f[12])
    if not (zones and items and skins) then return nil end
    return {
        contributor = f[2], npcID = npcID, version = version,
        name = f[5] ~= "" and f[5] or nil, level = level > 0 and level or nil,
        samples = samples, coin = coin, skinSamples = skinSamples,
        zones = zones, items = items, skins = skins,
    }
end

-- The addon messages that carry payload, each "S<id>:<i>/<n>:<chunk>" and at most MAX_MESSAGE bytes;
-- nil when the payload needs more than MAX_PARTS messages.
function Wire.chunks(payload, id)
    local chunkSize = Wire.MAX_MESSAGE - #("S" .. id .. ":99/99:")
    local n = math.max(1, math.ceil(#payload / chunkSize))
    if n > Wire.MAX_PARTS then return nil end
    local messages = {}
    for i = 1, n do
        messages[i] = "S" .. id .. ":" .. i .. "/" .. n .. ":" .. payload:sub((i - 1) * chunkSize + 1, i * chunkSize)
    end
    return messages
end

-- id, i, n, chunk of one message, or nil when it is not a well-formed part.
function Wire.parseChunk(text)
    local id, i, n, chunk = text:match("^S(%x+):(%d+)/(%d+):(.*)$")
    i, n = tonumber(i), tonumber(n)
    if not id or not i or not n or i < 1 or i > n or n > Wire.MAX_PARTS then return nil end
    return id, i, n, chunk
end

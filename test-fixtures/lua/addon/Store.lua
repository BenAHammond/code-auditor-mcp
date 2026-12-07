-- Fixture modeled on BenAHammond/mobster@017f25b Store.lua: the held sync entries.
-- Exercises every declaration form the index names (local, dotted, colon,
-- assigned, table field) and the `---` documentation block.
local _, ns = ...

local Entries = ns.Entries

local Store = {}
ns.Store = Store

local listeners = {}

local function changed(npcID)
    for i = 1, #listeners do listeners[i](npcID) end
end

-- Merge --------------------------------------------------------------------

--- Keeps the incoming entry when its version is higher than the held one.
--- Returns true when the held data changed.
---@param e table the incoming entry
---@param fromSeed boolean? true when the entry comes from the shipped seed
---@return boolean changed
function Store.merge(e, fromSeed)
    if not Entries.valid(e) then return false end
    changed(e.npcID)
    return true
end

-- A plain comment is commentary, not documentation.
function Store:reset()
    self.entries = {}
end

Store.count = function(npcID)
    local n = 0
    for _, byNpc in pairs(listeners) do
        if byNpc[npcID] then n = n + 1 end
    end
    return n
end

local Format = {
    --- One line per entry.
    line = function(e) return e.contributor .. ":" .. e.npcID end,
}
ns.Format = Format

return Store

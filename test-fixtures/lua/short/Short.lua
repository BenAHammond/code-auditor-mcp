-- Every function here is under any complexity or size limit a test configures:
-- named, colon, table-field and anonymous forms, none above complexity 4 or 4 lines.
local _, ns = ...

local Short = {}
ns.Short = Short

local function clamp(n, lo, hi)
    if n < lo then return lo end
    return n > hi and hi or n
end

function Short.label(e)
    return e.name or "?"
end

function Short:reset()
    self.items = {}
end

ns.on("PLAYER_LOGIN", function()
    Short.ready = clamp(1, 0, 2) == 1
end)

return Short

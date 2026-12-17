-- Two functions build the same five-key options table for `opts`
-- (dry/similar-expression reports the second); `layout` shares only two keys.
local function makeBagFrame(parent)
    local opts = { width = 200, height = 120, anchor = "TOPLEFT", strata = "HIGH", movable = true }
    return CreateFrame("Frame", nil, parent, opts)
end

local function makeMailFrame(parent)
    local opts = { width = 320, height = 240, anchor = "CENTER", strata = "DIALOG", movable = false }
    return CreateFrame("Frame", nil, parent, opts)
end

local function makeGrid(parent)
    local layout = { width = 4, height = 4, rows = 8, columns = 6, spacing = 2 }
    return parent:Grid(layout)
end

return { makeBagFrame = makeBagFrame, makeMailFrame = makeMailFrame, makeGrid = makeGrid }

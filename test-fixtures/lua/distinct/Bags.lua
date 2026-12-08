-- Two Lua files whose functions share only keywords and short common
-- expressions: the same guard (`if not ns.enabled then return end`), the same
-- nil check shape, the same one-token body (`return nil`), the same short
-- strings. None of it is a copied rule, so no duplication reading may name it.
local _, ns = ...

local Bags = {}
ns.Bags = Bags

function Bags.count(items)
    if not ns.enabled then return end
    if items == nil then return 0 end
    local n = 0
    for _, item in ipairs(items) do
        n = n + item.count
    end
    return n
end

function Bags.isEmpty(items)
    if items == nil then return true end
    return #items == 0
end

function Bags.reset()
    return nil
end

function Bags.describe(items)
    print("bags", Bags.count(items))
end

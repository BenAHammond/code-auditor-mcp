-- Reaches Method through the namespace without writing its local's name: both calls
-- below are callers of Method.perKill. The namespace local is named `addon` here.
local _, addon = ...

local Calc = addon.Method

local function report(p, stats, c)
    return addon.Method.perKill(p, stats, c), Calc.perKill(p, stats, c)
end

addon.report = report

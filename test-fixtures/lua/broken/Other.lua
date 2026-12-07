#!/usr/bin/env lua
local Other = {}

function Other:method(a, ...)
    return a or select("#", ...)
end

return Other

-- Plain Lua (no addon): a.lua loads lib/b.lua with require.
local b = require("lib.b")

local function main()
    return b.answer()
end

main()

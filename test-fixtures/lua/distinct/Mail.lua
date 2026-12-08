-- See Bags.lua: shares keywords and short common expressions only.
local _, ns = ...

local Mail = {}
ns.Mail = Mail

function Mail.total(letters)
    if not ns.enabled then return end
    if letters == nil then return 0 end
    local sum = 0
    for _, letter in pairs(letters) do
        sum = sum + letter.money
    end
    return sum
end

function Mail.hasAny(letters)
    if letters == nil then return false end
    return #letters > 0
end

function Mail.reset()
    return nil
end

function Mail.describe(letters)
    print("mail", Mail.total(letters))
end

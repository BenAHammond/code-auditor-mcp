-- Two structurally identical 22-line functions, the second a renamed copy of
-- the first (dry/structural-similarity reports it), and a connection-string
-- literal (hardcoded-connection's shape: that rule does not declare lua and
-- may not fire on a .lua file).
local function a(t)
    local v0 = t.k0 or "default value 0"
    local v1 = t.k1 or "default value 1"
    local v2 = t.k2 or "default value 2"
    local v3 = t.k3 or "default value 3"
    local v4 = t.k4 or "default value 4"
    local v5 = t.k5 or "default value 5"
    local v6 = t.k6 or "default value 6"
    local v7 = t.k7 or "default value 7"
    local v8 = t.k8 or "default value 8"
    local v9 = t.k9 or "default value 9"
    local v10 = t.k10 or "default value 10"
    local v11 = t.k11 or "default value 11"
    local v12 = t.k12 or "default value 12"
    local v13 = t.k13 or "default value 13"
    local v14 = t.k14 or "default value 14"
    local v15 = t.k15 or "default value 15"
    local v16 = t.k16 or "default value 16"
    local v17 = t.k17 or "default value 17"
    local v18 = t.k18 or "default value 18"
    local v19 = t.k19 or "default value 19"
    return t
end

local function b(t)
    local w0 = t.k0 or "default walue 0"
    local w1 = t.k1 or "default walue 1"
    local w2 = t.k2 or "default walue 2"
    local w3 = t.k3 or "default walue 3"
    local w4 = t.k4 or "default walue 4"
    local w5 = t.k5 or "default walue 5"
    local w6 = t.k6 or "default walue 6"
    local w7 = t.k7 or "default walue 7"
    local w8 = t.k8 or "default walue 8"
    local w9 = t.k9 or "default walue 9"
    local w10 = t.k10 or "default walue 10"
    local w11 = t.k11 or "default walue 11"
    local w12 = t.k12 or "default walue 12"
    local w13 = t.k13 or "default walue 13"
    local w14 = t.k14 or "default walue 14"
    local w15 = t.k15 or "default walue 15"
    local w16 = t.k16 or "default walue 16"
    local w17 = t.k17 or "default walue 17"
    local w18 = t.k18 or "default walue 18"
    local w19 = t.k19 or "default walue 19"
    return t
end

local db = "postgres://user:pw@host/db"
return a, b, db

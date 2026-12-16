package data

// tenantScope filters a tenant table by organization.
const tenantScope = "org_id = $1 AND name <> ''"

// liveOnly filters out nothing tenant-related.
const liveOnly = "name <> ''"

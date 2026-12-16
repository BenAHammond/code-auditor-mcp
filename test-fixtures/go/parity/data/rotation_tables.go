package data

// rotationTables lists the tables a key rotation rewrites.
var rotationTables = []string{"sessions", "api_tokens", "audit_log"}

// overrideTable is replaced at startup from the environment.
var overrideTable = "sessions"

// SetOverride replaces the override table.
func SetOverride(name string) { overrideTable = name }

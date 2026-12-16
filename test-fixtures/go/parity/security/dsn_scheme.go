package security

import "strings"

// AsyncURL rewrites a configured URL's scheme; the literals name no host.
func AsyncURL(configured string) string {
	return strings.Replace(configured, "postgres://", "postgresql+asyncpg://", 1) // want-not: hardcoded-connection
}

// replicaDSN spells the scheme the other standard way, with a host.
const replicaDSN = "postgresql://reader@replica.internal/app" // want: hardcoded-connection

package security

import "strings"

// AsyncURL rewrites a configured URL's scheme; the literals name no host.
func AsyncURL(configured string) string {
	return strings.Replace(configured, "postgres://", "postgresql+asyncpg://", 1) // want-not: hardcoded-connection
}

// replicaDSN spells the scheme the other standard way, with a host and a password.
const replicaDSN = "postgresql://reader:s3cret@replica.internal/app" // want: hardcoded-connection

// replicaHost names a host but no password: a location, not a secret.
const replicaHost = "postgresql://reader@replica.internal/app" // want-not: hardcoded-connection

// usage is help text: the URL's host is elided.
const usage = `set DATABASE_URL, e.g. DATABASE_URL="postgresql://..." make run` // want-not: hardcoded-connection

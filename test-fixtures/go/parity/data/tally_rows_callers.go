package data

import (
	"context"
	"database/sql"
)

const auditTable = "audit_log"

// Sessions counts sessions; Lookup counts whatever the caller names.
func Sessions(ctx context.Context, db *sql.DB) (int, error) { return tallyRows(ctx, db, "sessions") }

// Lookup counts a caller-chosen table.
func Lookup(ctx context.Context, db *sql.DB, name string) (int, error) {
	_, _ = tallyAny(ctx, db, "orders")
	return tallyAny(ctx, db, name)
}

// Counter hands tallyVia to code that calls it out of sight.
func Counter() func(context.Context, *sql.DB, string) (int, error) {
	_, _ = tallyVia(context.Background(), nil, "orders")
	return tallyVia
}

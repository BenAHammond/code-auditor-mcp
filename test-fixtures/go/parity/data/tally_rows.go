package data

import (
	"context"
	"database/sql"
)

// tallyRows counts a table's rows; every caller in the package names the table
// with a constant, so the splice holds only code-owned text.
func tallyRows(ctx context.Context, db *sql.DB, table string) (int, error) {
	var n int
	err := db.QueryRowContext(ctx, "SELECT count(*) FROM "+table).Scan(&n) // want-not: sql-injection-risk
	return n, err
}

// tallyAny is called once with a request value: the splice can hold it.
func tallyAny(ctx context.Context, db *sql.DB, table string) (int, error) {
	var n int
	err := db.QueryRowContext(ctx, "SELECT count(*) FROM "+table).Scan(&n) // want: sql-injection-risk
	return n, err
}

// tallyVia is also handed out as a value, so some of its calls are unseen.
func tallyVia(ctx context.Context, db *sql.DB, table string) (int, error) {
	var n int
	err := db.QueryRowContext(ctx, "SELECT count(*) FROM "+table).Scan(&n) // want: sql-injection-risk
	return n, err
}

// Usage counts the audit table.
func Usage(ctx context.Context, db *sql.DB) (int, error) {
	return tallyRows(ctx, db, auditTable)
}

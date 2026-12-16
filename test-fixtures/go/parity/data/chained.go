package data

import (
	"context"
	"database/sql"
	"fmt"
)

// countIn reads a row straight off the query: `Scan` is called on the row
// QueryRowContext returns, so the query is the call on `db`.
func countIn(ctx context.Context, db *sql.DB, table string) (int, error) {
	var n int
	err := db.QueryRowContext(ctx, fmt.Sprintf("SELECT COUNT(*) FROM %s", table)).Scan(&n) // want: sql-injection-risk
	return n, err
}

// countBound binds its value: nothing is spliced.
func countBound(ctx context.Context, db *sql.DB, id string) (int, error) {
	var n int
	err := db.QueryRowContext(ctx, "SELECT COUNT(*) FROM items WHERE id = $1", id).Scan(&n) // want-not: sql-injection-risk
	return n, err
}

// namesOf looks one row up per id.
func namesOf(ctx context.Context, db *sql.DB, ids []string) ([]string, error) {
	var out []string
	for _, id := range ids {
		var name string
		if err := db.QueryRowContext(ctx, "SELECT name FROM items WHERE id = $1", id).Scan(&name); err != nil { // want: loop-query
			return nil, err
		}
		out = append(out, name)
	}
	return out, nil
}

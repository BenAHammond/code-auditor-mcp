package data

import (
	"context"
	"database/sql"
	"fmt"
)

// countRows counts a caller-named table. The comment inside the argument
// list is not an argument: the SQL is still the Sprintf.
func countRows(ctx context.Context, db *sql.DB, table string) (int, error) {
	var n int
	err := db.QueryRowContext(ctx, // want: sql-injection-risk
		// the table comes from the caller
		fmt.Sprintf("SELECT COUNT(*) FROM %s WHERE v <> $1", table),
		7,
	).Scan(&n)
	return n, err
}

// deleteNamed splices a caller value after a block comment.
func deleteNamed(ctx context.Context, db *sql.DB, name string) error {
	_, err := db.ExecContext(ctx, /* by name */ "DELETE FROM items WHERE name = '"+name+"'") // want: sql-injection-risk
	return err
}

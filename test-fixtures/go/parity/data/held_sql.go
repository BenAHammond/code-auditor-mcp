package data

import (
	"context"
	"database/sql"
	"fmt"
	"strings"
)

// pagedColumns reads the given columns of every project a page at a time; the
// statement is built once, before the loop, and held in a variable.
func pagedColumns(ctx context.Context, db *sql.DB, cols string) ([]int64, error) {
	query := fmt.Sprintf("SELECT id, %s FROM projects WHERE id > $1 ORDER BY id LIMIT $2", cols)
	var ids []int64
	var lastID int64
	for {
		rows, err := db.QueryContext(ctx, query, lastID, 500) // want-not: loop-query; want: missing-org-filter
		if err != nil {
			return nil, err
		}
		n := 0
		for rows.Next() {
			if err := rows.Scan(&lastID); err != nil {
				return nil, err
			}
			ids = append(ids, lastID)
			n++
		}
		rows.Close()
		if n < 500 {
			return ids, nil
		}
	}
}

// ownersOf looks each project up with a single-row statement held in a
// variable: a per-item lookup.
func ownersOf(ctx context.Context, db *sql.DB, ids []int64) ([]string, error) {
	q := "SELECT owner FROM projects WHERE id = $1" // want-not: missing-org-filter
	var owners []string
	for _, id := range ids {
		var owner string
		if err := db.QueryRowContext(ctx, q, id).Scan(&owner); err != nil { // want: loop-query, missing-org-filter
			return nil, err
		}
		owners = append(owners, owner)
	}
	return owners, nil
}

// pagedTable reads a table chosen by the caller a page at a time; both the
// column list and the table name are spliced into the held statement.
func pagedTable(ctx context.Context, db *sql.DB, table string, cols []string) (int, error) {
	query := fmt.Sprintf("SELECT id, %s FROM %s WHERE id > $1 ORDER BY id LIMIT $2",
		strings.Join(cols, ", "), table)
	seen := 0
	var lastID int64
	for {
		rows, err := db.QueryContext(ctx, query, lastID, 500) // want-not: loop-query
		if err != nil {
			return 0, err
		}
		n := 0
		for rows.Next() {
			if err := rows.Scan(&lastID); err != nil {
				return 0, err
			}
			n++
		}
		rows.Close()
		seen += n
		if n < 500 {
			return seen, nil
		}
	}
}

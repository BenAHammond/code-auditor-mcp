package data

import (
	"context"
	"database/sql"
	"time"
)

// describeColumns reads a table's column descriptions: one query, then one
// read per row of its result.
func describeColumns(ctx context.Context, db *sql.DB, orgID string) ([]string, error) {
	rows, err := db.QueryContext(ctx, "SELECT name FROM projects WHERE org_id = $1", orgID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []string
	for rows.Next() { // want-not: loop-query
		var n string
		if err := rows.Scan(&n); err != nil {
			return nil, err
		}
		out = append(out, n)
	}
	return out, rows.Err()
}

// archiveTables lists the archive tables a purge clears.
var archiveTables = []string{"archive_a", "archive_b"}

// purgeArchive clears one id from each archive table: a fixed number of
// statements, set by the list in the code.
func purgeArchive(ctx context.Context, db *sql.DB, id string) error {
	for _, t := range archiveTables {
		if _, err := db.ExecContext(ctx, "DELETE FROM "+t+" WHERE id = $1", id); err != nil { // want-not: loop-query
			return err
		}
	}
	return nil
}

// savedTimes reads when each project was saved.
func savedTimes(ctx context.Context, db *sql.DB, orgID string) ([]time.Time, error) {
	found, err := db.QueryContext(ctx, "SELECT saved_at FROM projects WHERE org_id = $1", orgID)
	if err != nil {
		return nil, err
	}
	defer found.Close()
	var out []time.Time
	for found.Next() { // want-not: loop-query
		var at sql.NullTime
		if err := found.Scan(&at); err != nil {
			return nil, err
		}
		out = append(out, at.Time.UTC()) // want-not: loop-query
	}
	return out, found.Err()
}

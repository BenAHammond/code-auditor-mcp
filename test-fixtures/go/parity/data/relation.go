package data

import (
	"context"
	"database/sql"
	"errors"
)

const (
	archiveCurrent = "archive.current"
	archiveLegacy  = "archive.legacy"
)

// Archive reads from whichever archive table exists.
type Archive struct {
	db *sql.DB
}

// relation is the archive table to read: the current one when it exists,
// otherwise the legacy copy.
func (a *Archive) relation(ctx context.Context) (string, error) {
	if err := a.probe(ctx, archiveCurrent); err == nil {
		return archiveCurrent, nil
	} else if !errors.Is(err, sql.ErrNoRows) {
		return "", err
	}
	return archiveLegacy, nil
}

func (a *Archive) probe(ctx context.Context, table string) error {
	return a.db.QueryRowContext(ctx, "SELECT 1 FROM archive.tables WHERE name = $1", table).Err()
}

// Count counts archived rows for an org in the table relation picks.
func (a *Archive) Count(ctx context.Context, orgID string) (int, error) {
	table, err := a.relation(ctx)
	if err != nil {
		return 0, err
	}
	var n int
	err = a.db.QueryRowContext(ctx, "SELECT COUNT(*) FROM "+table+" WHERE org_id = $1", orgID).Scan(&n) // want-not: sql-injection-risk
	return n, err
}

// CountIn counts rows in a table the caller names: nothing checks it.
func (a *Archive) CountIn(ctx context.Context, table string) (int, error) {
	var n int
	err := a.db.QueryRowContext(ctx, "SELECT COUNT(*) FROM "+table).Scan(&n) // want: sql-injection-risk
	return n, err
}

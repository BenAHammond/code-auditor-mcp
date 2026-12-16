package data

import (
	"context"
	"database/sql"
)

// RotationStore counts rows in the tables a rotation touches.
type RotationStore struct{ db *sql.DB }

// rowsIn counts one table; every call passes a name from rotationTables.
func (s *RotationStore) rowsIn(ctx context.Context, table string) (int, error) {
	var n int
	err := s.db.QueryRowContext(ctx, "SELECT count(*) FROM "+table).Scan(&n) // want-not: sql-injection-risk
	return n, err
}

// rowsAt counts a table named by a mutable package variable.
func (s *RotationStore) rowsAt(ctx context.Context, table string) (int, error) {
	var n int
	err := s.db.QueryRowContext(ctx, "SELECT count(*) FROM "+table).Scan(&n) // want: sql-injection-risk
	return n, err
}

// Total counts every rotated table, and the override table.
func (s *RotationStore) Total(ctx context.Context) (int, error) {
	total := 0
	for _, t := range rotationTables {
		n, err := s.rowsIn(ctx, t)
		if err != nil {
			return 0, err
		}
		total += n
	}
	n, err := s.rowsAt(ctx, overrideTable)
	return total + n, err
}

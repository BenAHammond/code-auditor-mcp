package data

import (
	"context"
	"database/sql"
	"fmt"
)

// tableEntry describes one table a sweep visits.
type tableEntry struct {
	name string
	key  string
}

// Sweep counts rows in the tables of sweepTables.
type Sweep struct{ db *sql.DB }

func (s *Sweep) countEntry(ctx context.Context, table string) (int, error) {
	var n int
	err := s.db.QueryRowContext(ctx, fmt.Sprintf("SELECT count(*) FROM %s", table)).Scan(&n) // want-not: sql-injection-risk
	return n, err
}

// All counts every entry's table.
func (s *Sweep) All(ctx context.Context) error {
	for _, t := range sweepTables {
		if _, err := s.countEntry(ctx, t.name); err != nil {
			return err
		}
	}
	return nil
}

// AllDirect counts every entry's table, splicing the element's name itself.
func (s *Sweep) AllDirect(ctx context.Context) (int, error) {
	total := 0
	for _, t := range sweepTables {
		var n int
		if err := s.db.QueryRowContext(ctx, fmt.Sprintf("SELECT count(*) FROM %s", t.name)).Scan(&n); err != nil { // want-not: sql-injection-risk
			return 0, err
		}
		total += n
	}
	return total, nil
}

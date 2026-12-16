package data

import (
	"context"
	"fmt"
)

// renamedEntry is a table a sweep visits under a prefix.
type renamedEntry struct{ title string }

// renamedTables starts as literals.
var renamedTables = []renamedEntry{{title: "orders"}}

// prefixTitle rewrites an entry's title from its own title: a write of
// `.title` whose value reads `.title`.
func prefixTitle(e *renamedEntry, prefix string) { e.title = prefix + e.title }

// Prefix renames every entry with a caller's prefix.
func Prefix(p string) {
	for i := range renamedTables {
		prefixTitle(&renamedTables[i], p)
	}
}

func (s *Sweep) countRenamed(ctx context.Context, table string) (int, error) {
	var n int
	err := s.db.QueryRowContext(ctx, fmt.Sprintf("SELECT count(*) FROM %s", table)).Scan(&n) // want: sql-injection-risk
	return n, err
}

// Renamed counts every renamed table.
func (s *Sweep) Renamed(ctx context.Context) error {
	for _, t := range renamedTables {
		if _, err := s.countRenamed(ctx, t.title); err != nil {
			return err
		}
	}
	return nil
}

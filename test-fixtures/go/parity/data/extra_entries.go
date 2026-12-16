package data

import (
	"context"
	"fmt"
)

// extraEntry names one more table to sweep.
type extraEntry struct{ label string }

// extraTables starts as literals, but AddExtra appends a caller's value.
var extraTables = []extraEntry{{label: "orders"}}

// AddExtra registers another table to sweep.
func AddExtra(label string) { extraTables = append(extraTables, extraEntry{label: label}) }

func (s *Sweep) countExtra(ctx context.Context, table string) (int, error) {
	var n int
	err := s.db.QueryRowContext(ctx, fmt.Sprintf("SELECT count(*) FROM %s", table)).Scan(&n) // want: sql-injection-risk
	return n, err
}

// Extras counts every extra table.
func (s *Sweep) Extras(ctx context.Context) error {
	for _, t := range extraTables {
		if _, err := s.countExtra(ctx, t.label); err != nil {
			return err
		}
	}
	return nil
}

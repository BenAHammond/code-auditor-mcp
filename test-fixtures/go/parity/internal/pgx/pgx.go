// Package pgx is a local stand-in for github.com/jackc/pgx's Identifier, so the
// fixture builds without network dependencies. Same name, same method shape.
package pgx

import (
	"context"
	"strings"
)

// Identifier is a SQL identifier, quoted by Sanitize.
type Identifier []string

// Sanitize quotes each part of the identifier.
func (ident Identifier) Sanitize() string {
	parts := make([]string, len(ident))
	for i, p := range ident {
		parts[i] = `"` + strings.ReplaceAll(p, `"`, `""`) + `"`
	}
	return strings.Join(parts, ".")
}

// Pool stands in for pgxpool.Pool: its query methods take the context first.
type Pool struct{}

// Query runs a query; like pgx, the context comes before the SQL.
func (p *Pool) Query(ctx context.Context, sql string, args ...any) (int, error) {
	_ = ctx
	return len(sql) + len(args), nil
}

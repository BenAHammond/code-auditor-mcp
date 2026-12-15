// Package pgx is a local stand-in for github.com/jackc/pgx's Identifier, so the
// fixture builds without network dependencies. Same name, same method shape.
package pgx

import "strings"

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

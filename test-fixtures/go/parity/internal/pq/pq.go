// Package pq stands in for github.com/lib/pq's identifier quoting.
package pq

import "strings"

// QuoteIdentifier quotes a Postgres identifier.
func QuoteIdentifier(s string) string { return `"` + strings.ReplaceAll(s, `"`, `""`) + `"` }

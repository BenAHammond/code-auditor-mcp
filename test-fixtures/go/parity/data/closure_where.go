package data

import (
	"context"
	"database/sql"
	"fmt"
	"strings"
)

// ticketFilter narrows a ticket listing.
type ticketFilter struct {
	UserID *int64
	Status *string
	Raw    string
}

// ticketWhere numbers each clause through a closure called only with literal formats.
func ticketWhere(f ticketFilter) (string, []any) {
	var clauses []string
	var args []any
	n := 0
	addClause := func(cond string, val any) {
		n++
		clauses = append(clauses, fmt.Sprintf(cond, n))
		args = append(args, val)
	}
	if f.UserID != nil {
		addClause("user_id = $%d", *f.UserID)
	}
	if f.Status != nil {
		addClause("status = $%d", *f.Status)
	}
	if len(clauses) == 0 {
		return "", args
	}
	return " WHERE " + strings.Join(clauses, " AND "), args
}

// ticketRawWhere hands the closure a caller-chosen column.
func ticketRawWhere(f ticketFilter) (string, []any) {
	var clauses []string
	var args []any
	n := 0
	addClause := func(cond string, val any) {
		n++
		clauses = append(clauses, fmt.Sprintf(cond, n))
		args = append(args, val)
	}
	addClause(f.Raw+" = $%d", f.UserID)
	return " WHERE " + strings.Join(clauses, " AND "), args
}

// CountTickets counts through the literal-only builder.
func CountTickets(ctx context.Context, db *sql.DB, f ticketFilter) error {
	where, args := ticketWhere(f)
	countSQL := "SELECT COUNT(*) FROM t" + where
	return db.QueryRowContext(ctx, countSQL, args...).Scan(new(int)) // want-not: sql-injection-risk
}

// CountTicketsRaw counts through the raw-column builder.
func CountTicketsRaw(ctx context.Context, db *sql.DB, f ticketFilter) error {
	where, args := ticketRawWhere(f)
	countSQL := "SELECT COUNT(*) FROM t" + where
	return db.QueryRowContext(ctx, countSQL, args...).Scan(new(int)) // want: sql-injection-risk
}

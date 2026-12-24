package data

import (
	"context"
	"database/sql"
	"fmt"
)

// MessagesFor builds its statement in a variable from a caller's value with
// %s, then runs it: the variable carries the value into the SQL.
func MessagesFor(ctx context.Context, db *sql.DB, userID string) (*sql.Rows, error) {
	query := fmt.Sprintf("SELECT id FROM messages WHERE user_id IS '%s'", userID)
	return db.QueryContext(ctx, query) // want: sql-injection-risk
}

// MessagesNamed concatenates a caller's value into a held statement.
func MessagesNamed(ctx context.Context, db *sql.DB, name string) (*sql.Rows, error) {
	query := "SELECT id FROM messages WHERE name = '" + name + "'"
	return db.QueryContext(ctx, query) // want: sql-injection-risk
}

// RecentMessages fills only a %d verb: digits, never SQL text.
func RecentMessages(ctx context.Context, db *sql.DB, n int) (*sql.Rows, error) {
	query := fmt.Sprintf("SELECT id FROM messages ORDER BY id DESC LIMIT %d", n)
	return db.QueryContext(ctx, query) // want-not: sql-injection-risk
}

// MessagesBetween extends its held statement with more placeholders.
func MessagesBetween(ctx context.Context, db *sql.DB, from, to int64) (*sql.Rows, error) {
	q := "SELECT id FROM messages WHERE id >= $1"
	q += " AND id <= $2"
	return db.QueryContext(ctx, q, from, to) // want-not: sql-injection-risk
}

// MessagesTagged extends its held statement with a caller's value.
func MessagesTagged(ctx context.Context, db *sql.DB, from int64, tag string) (*sql.Rows, error) {
	q := "SELECT id FROM messages WHERE id >= $1"
	q = q + " AND tag = '" + tag + "'"
	return db.QueryContext(ctx, q, from) // want: sql-injection-risk
}

// MessagesTaggedAfter is MessagesTagged with a call whose own text names no
// SQL keyword: only the SQL the held variable sends shows the splice.
func MessagesTaggedAfter(ctx context.Context, db *sql.DB, minID int64, tag string) (*sql.Rows, error) {
	q := "SELECT id FROM messages WHERE id >= $1"
	q = q + " AND tag = '" + tag + "'"
	return db.QueryContext(ctx, q, minID) // want: sql-injection-risk
}

// payloadRow is one scanned row; scanning writes its fields out of sight.
type payloadRow struct{ id, purpose string }

// Payloads reads each payload column named in a literal list. Scanning into
// a payloadRow writes payloadRow.purpose, which cannot reach the list's
// anonymous-struct elements.
func Payloads(ctx context.Context, db *sql.DB) error {
	for _, field := range []struct{ table, column, purpose string }{
		{"turns", "request_payload", "'request'"},
		{"events", "payload", "'event:' || sequence::text"},
	} {
		query := fmt.Sprintf("SELECT id, %s, %s FROM %s", field.purpose, field.column, field.table)
		rows, err := db.QueryContext(ctx, query) // want-not: sql-injection-risk
		if err != nil {
			return err
		}
		for rows.Next() {
			var p payloadRow
			if err := rows.Scan(&p.id, &p.purpose); err != nil {
				return err
			}
		}
		rows.Close()
	}
	return nil
}

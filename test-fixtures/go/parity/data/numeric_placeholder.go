package data

import (
	"database/sql"
	"fmt"
	"strings"
)

// placeholder numbers a Postgres bind parameter: only digits follow the `$`.
func placeholder(n int) string { return "$" + fmt.Sprint(n) }

// quoted wraps caller text in quotes: the text can close them.
func quoted(s string) string { return "'" + fmt.Sprint(s) + "'" }

// inClause lists n numbered placeholders.
func inClause(start, n int) string {
	list := []string{}
	for i := 0; i < n; i++ {
		list = append(list, placeholder(start+i))
	}
	return "(" + strings.Join(list, ", ") + ")"
}

// DeleteUser binds the id through a numbered placeholder.
func DeleteUser(db *sql.DB, id int64) error {
	_, err := db.Exec("DELETE FROM users WHERE id = "+placeholder(1), id) // want-not: sql-injection-risk
	return err
}

// DeleteUsers binds a batch through an IN list of placeholders.
func DeleteUsers(db *sql.DB, ids []any) error {
	_, err := db.Exec("DELETE FROM users WHERE id IN "+inClause(1, len(ids)), ids...) // want-not: sql-injection-risk
	return err
}

// LimitUsers formats a typed count with the default format.
func LimitUsers(db *sql.DB, limit uint32) (*sql.Rows, error) {
	return db.Query("SELECT id FROM users LIMIT " + fmt.Sprint(limit)) // want-not: sql-injection-risk
}

// DeleteNamed splices quoted caller text.
func DeleteNamed(db *sql.DB, name string) error {
	_, err := db.Exec("DELETE FROM users WHERE name = " + quoted(name)) // want: sql-injection-risk
	return err
}

package data

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"regexp"
	"strings"
)

// tableName admits a plain or double-quoted identifier, up to three parts.
var tableName = regexp.MustCompile(`^(?:"[^"\\]+"|[A-Za-z_][A-Za-z0-9_]*)(?:\.(?:"[^"\\]+"|[A-Za-z_][A-Za-z0-9_]*)){0,2}$`)

// plainName admits a lower-case unquoted identifier.
var plainName = regexp.MustCompile(`^[a-z_]+$`)

// checkTables returns an error for any name that is not a table identifier.
func checkTables(names ...string) error {
	for _, n := range names {
		if strings.TrimSpace(n) == "" {
			return errors.New("table name is empty")
		}
		if !tableName.MatchString(n) {
			return fmt.Errorf("table name %q is not an identifier", n)
		}
	}
	return nil
}

// checkSome stops checking after the first name.
func checkSome(names ...string) error {
	for _, n := range names {
		if n == "skip" {
			continue
		}
		if !tableName.MatchString(n) {
			return fmt.Errorf("table name %q is not an identifier", n)
		}
	}
	return nil
}

// PurgeTable deletes every row of a checked table.
func PurgeTable(ctx context.Context, db *sql.DB, table string) error {
	err := checkTables(table)
	if err != nil {
		return err
	}
	_, err = db.ExecContext(ctx, "DELETE FROM "+table) // want-not: sql-injection-risk
	return err
}

// PurgeSome deletes every row of a table checked by a validator that can skip it.
func PurgeSome(ctx context.Context, db *sql.DB, table string) error {
	if err := checkSome(table); err != nil {
		return err
	}
	_, err := db.ExecContext(ctx, "DELETE FROM "+table) // want: sql-injection-risk
	return err
}

// PurgeUnheeded checks the table but carries on whatever the check says.
func PurgeUnheeded(ctx context.Context, db *sql.DB, table string) error {
	_ = checkTables(table)
	_, err := db.ExecContext(ctx, "DELETE FROM "+table) // want: sql-injection-risk
	return err
}

// PurgeIfStrict checks the table only in strict mode.
func PurgeIfStrict(ctx context.Context, db *sql.DB, table string, strict bool) error {
	if strict {
		if !plainName.MatchString(table) {
			return errors.New("table: an identifier is required")
		}
	}
	_, err := db.ExecContext(ctx, "DELETE FROM "+table) // want: sql-injection-risk
	return err
}

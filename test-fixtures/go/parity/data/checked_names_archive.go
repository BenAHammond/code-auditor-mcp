package data

import (
	"context"
	"database/sql"
)

// CheckedArchive counts rows of a table checked when the archive is made, by a
// validator declared in another file of the package.
type CheckedArchive struct {
	db    *sql.DB
	table string
}

// NewCheckedArchive rejects a table name that is not an identifier.
func NewCheckedArchive(db *sql.DB, table string) (*CheckedArchive, error) {
	if err := checkTables(table); err != nil {
		return nil, err
	}
	return &CheckedArchive{db: db, table: table}, nil
}

// Count counts the archive's rows.
func (a *CheckedArchive) Count(ctx context.Context) (int, error) {
	var n int
	err := a.db.QueryRowContext(ctx, "SELECT COUNT(*) FROM "+a.table).Scan(&n) // want-not: sql-injection-risk
	return n, err
}

// LooseArchive is checked by a validator that can skip a name.
type LooseArchive struct {
	db    *sql.DB
	table string
}

// NewLooseArchive checks its table with checkSome.
func NewLooseArchive(db *sql.DB, table string) (*LooseArchive, error) {
	if err := checkSome(table); err != nil {
		return nil, err
	}
	return &LooseArchive{db: db, table: table}, nil
}

// Count counts the archive's rows.
func (a *LooseArchive) Count(ctx context.Context) (int, error) {
	var n int
	err := a.db.QueryRowContext(ctx, "SELECT COUNT(*) FROM "+a.table).Scan(&n) // want: sql-injection-risk
	return n, err
}

// QualifiedArchive checks the qualified name it builds, then keeps it.
type QualifiedArchive struct {
	db    *sql.DB
	table string
}

// NewQualifiedArchive joins a schema and a table, checks the result, and keeps it.
func NewQualifiedArchive(db *sql.DB, schema, name string) (*QualifiedArchive, error) {
	table := schema + "." + name
	if err := checkTables(table); err != nil {
		return nil, err
	}
	return &QualifiedArchive{db: db, table: table}, nil
}

// Count counts the archive's rows.
func (a *QualifiedArchive) Count(ctx context.Context) (int, error) {
	var n int
	err := a.db.QueryRowContext(ctx, "SELECT COUNT(*) FROM "+a.table).Scan(&n) // want-not: sql-injection-risk
	return n, err
}

// RequalifiedArchive keeps a name replaced after it was checked.
type RequalifiedArchive struct {
	db    *sql.DB
	table string
}

// NewRequalifiedArchive checks a name, then replaces it before keeping it.
func NewRequalifiedArchive(db *sql.DB, schema, name string) (*RequalifiedArchive, error) {
	table := name
	if err := checkTables(table); err != nil {
		return nil, err
	}
	table = schema + "." + name
	return &RequalifiedArchive{db: db, table: table}, nil
}

// Count counts the archive's rows.
func (a *RequalifiedArchive) Count(ctx context.Context) (int, error) {
	var n int
	err := a.db.QueryRowContext(ctx, "SELECT COUNT(*) FROM "+a.table).Scan(&n) // want: sql-injection-risk
	return n, err
}

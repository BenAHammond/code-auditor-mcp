package data

import (
	"context"
	"database/sql"
)

// vaultOpts names the table a vault writes.
type vaultOpts struct {
	Schema  string
	Table   string
	Archive string // optional: checked only when set
	Label   string // checked only in a debug build
}

// vault writes to a table its constructor (vault_new.go) checked.
type vault struct {
	db   *sql.DB
	opts vaultOpts
}

// Clear deletes every row of the vault's checked table.
func (v *vault) Clear(ctx context.Context) error {
	_, err := v.db.ExecContext(ctx, "DELETE FROM "+qualify(v.opts.Schema, v.opts.Table)) // want-not: sql-injection-risk
	return err
}

// ClearArchive deletes the optional archive table, checked when set.
func (v *vault) ClearArchive(ctx context.Context) error {
	if v.opts.Archive == "" {
		return nil
	}
	_, err := v.db.ExecContext(ctx, "DELETE FROM "+qualify(v.opts.Schema, v.opts.Archive)) // want-not: sql-injection-risk
	return err
}

// ClearLabel deletes a table named by the label, checked only in debug builds.
func (v *vault) ClearLabel(ctx context.Context) error {
	_, err := v.db.ExecContext(ctx, "DELETE FROM "+qualify(v.opts.Schema, v.opts.Label)) // want: sql-injection-risk
	return err
}

// ledger writes to a table one constructor checks and another does not.
type ledger struct {
	db   *sql.DB
	opts vaultOpts
}

// Clear deletes every row of the ledger's table.
func (l *ledger) Clear(ctx context.Context) error {
	_, err := l.db.ExecContext(ctx, "DELETE FROM "+qualify(l.opts.Schema, l.opts.Table)) // want: sql-injection-risk
	return err
}

// PurgeNamed deletes a table named by a caller after a guard whose pattern
// (plainName, checked_names.go) is declared in another file.
func PurgeNamed(ctx context.Context, db *sql.DB, t sinkTarget) error {
	if !plainName.MatchString(t.Name) {
		return errUnsafe
	}
	_, err := db.ExecContext(ctx, "DELETE FROM "+t.Name) // want-not: sql-injection-risk
	return err
}

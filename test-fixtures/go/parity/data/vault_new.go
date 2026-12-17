package data

import (
	"database/sql"
	"errors"
)

// errUnsafe is a name that is not an identifier.
var errUnsafe = errors.New("unsafe name")

// debugBuild turns on extra checks.
var debugBuild = false

// newVault checks the schema and table names before keeping them, and the
// archive name when one is set.
func newVault(db *sql.DB, opts vaultOpts) (*vault, error) {
	if err := checkTables(opts.Schema, opts.Table); err != nil {
		return nil, err
	}
	if opts.Archive != "" {
		if err := checkTables(opts.Archive); err != nil {
			return nil, err
		}
	}
	if debugBuild {
		if err := checkTables(opts.Label); err != nil {
			return nil, err
		}
	}
	return &vault{db: db, opts: opts}, nil
}

// newLedger checks the schema and table names before keeping them.
func newLedger(db *sql.DB, opts vaultOpts) (*ledger, error) {
	if err := checkTables(opts.Schema, opts.Table); err != nil {
		return nil, err
	}
	return &ledger{db: db, opts: opts}, nil
}

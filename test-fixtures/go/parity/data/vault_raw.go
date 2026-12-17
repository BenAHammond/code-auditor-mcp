package data

import "database/sql"

// rawLedger keeps whatever names it is given.
func rawLedger(db *sql.DB, opts vaultOpts) *ledger {
	return &ledger{db: db, opts: opts}
}

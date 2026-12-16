package data

import (
	"context"
	"database/sql"
	"fmt"
)

// clearCache empties an in-memory cache; its `db` is a map.
func clearCache(db map[string]string) {
	for k := range db {
		delete(db, k)
	}
}

// purgeTables deletes one id from caller-named tables; its `db` is a
// database, whatever another function in this file calls `db`.
func purgeTables(ctx context.Context, db *sql.DB, tables []string, id string) error {
	for _, t := range tables {
		if _, err := db.ExecContext(ctx, "DELETE FROM "+t+" WHERE id = $1", id); err != nil { // want: loop-query, sql-injection-risk
			return err
		}
	}
	return nil
}

// withTransferTable creates a numbered temporary table and drops it when done;
// the deferred closure splices the same numeric name.
func withTransferTable(ctx context.Context, conn *sql.Conn, n int64) error {
	name := fmt.Sprintf("TRANSFER_%d", n)
	if _, err := conn.ExecContext(ctx, `CREATE TEMPORARY TABLE `+name+` (PAYLOAD TEXT)`); err != nil { // want-not: sql-injection-risk
		return err
	}
	defer func() {
		_, _ = conn.ExecContext(context.WithoutCancel(ctx), `DROP TABLE IF EXISTS `+name) // want-not: sql-injection-risk
	}()
	return nil
}

// purgeInTx runs a caller's statement for each id inside one transaction
// it opens: only the transaction's declaration says it is a database.
func purgeInTx(ctx context.Context, db *sql.DB, stmt string, ids []string) error {
	tx, err := db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	for _, id := range ids {
		if _, err := tx.ExecContext(ctx, stmt, id); err != nil { // want: loop-query
			return err
		}
	}
	return tx.Commit()
}

// projectIDsInTx reads project ids inside a transaction it opens: one query,
// then one read per row of its result.
func projectIDsInTx(ctx context.Context, db *sql.DB) ([]string, error) {
	tx, err := db.BeginTx(ctx, nil)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	found, err := tx.QueryContext(ctx, "SELECT id FROM projects")
	if err != nil {
		return nil, err
	}
	defer found.Close()
	var ids []string
	for found.Next() { // want-not: loop-query
		var id string
		if err := found.Scan(&id); err != nil {
			return nil, err
		}
		ids = append(ids, id)
	}
	return ids, tx.Commit()
}

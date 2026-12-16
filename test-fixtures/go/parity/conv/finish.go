package conv

// finish commits a transaction for its caller.
func finish(tx *Tx) error { return tx.Commit() }

package data

import (
	"context"
	"database/sql"
)

// rawJob is one load target built without validateLoadTable.
type rawJob struct {
	Dest string
}

// planUnchecked builds the same target as planLoad but never validates the
// table, so its schema and name are whatever the manifest held.
func planUnchecked(tables []loadTable) []rawJob {
	var jobs []rawJob
	for _, t := range tables {
		jobs = append(jobs, rawJob{Dest: loadDatabase + "." + t.Schema + "." + t.Name})
	}
	return jobs
}

// purgeUnchecked splices the unvalidated targets.
func purgeUnchecked(ctx context.Context, db *sql.DB, tables []loadTable) error {
	for _, j := range planUnchecked(tables) {
		if _, err := db.ExecContext(ctx, "DELETE FROM "+j.Dest); err != nil { // want: sql-injection-risk
			return err
		}
	}
	return nil
}

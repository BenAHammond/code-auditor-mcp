package data

import (
	"database/sql"
	"fmt"
)

// RecordEvent writes events, which nothing reads.
func (r *Repo) RecordEvent(orgID, kind string) error {
	_, err := r.db.Exec("INSERT INTO events (org_id, kind) VALUES ($1, $2)", orgID, kind) // want: cross-domain/written-never-read
	return err
}

// Transfer writes two tables: under the multi-table threshold.
func (r *Repo) Transfer(orgID string, amount int) error { // want-not: cross-domain/multi-table-write
	if _, err := r.db.Exec("INSERT INTO ledger (org_id, amount) VALUES ($1, $2)", orgID, -amount); err != nil {
		return err
	}
	_, err := r.db.Exec("UPDATE projects SET name = $2 WHERE org_id = $1", orgID, "moved")
	return err
}

// Ghost reads a table no migration creates.
func (r *Repo) Ghost(orgID string) error {
	_, err := r.db.Exec("DELETE FROM ghost_table WHERE org_id = $1", orgID) // want: unknown-table
	return err
}

// Legacy reads a table a later migration dropped.
func (r *Repo) Legacy(orgID string) error {
	_, err := r.db.Exec("DELETE FROM legacy_audit WHERE org_id = $1", orgID) // want: stale-table-reference
	return err
}

// Sessions reads the one table that breaks the snake_case naming convention.
func (r *Repo) Sessions(orgID string) error {
	_, err := r.db.Exec(`DELETE FROM "UserSessions" WHERE org_id = $1`, orgID) // want: table-naming-convention
	return err
}

// Dashboard runs many queries in one function, writing five tables.
func (r *Repo) Dashboard(orgID string) error { // want: too-many-queries
	if _, err := r.db.Exec("UPDATE users SET status = 'seen' WHERE org_id = $1", orgID); err != nil { // want: cross-domain/multi-table-write
		return err
	}
	if _, err := r.db.Exec("UPDATE projects SET name = name WHERE org_id = $1", orgID); err != nil {
		return err
	}
	if _, err := r.db.Exec("UPDATE ledger SET amount = amount WHERE org_id = $1", orgID); err != nil {
		return err
	}
	if _, err := r.db.Exec("UPDATE teams SET name = name WHERE id = $1", orgID); err != nil {
		return err
	}
	if _, err := r.db.Exec("UPDATE audit_log SET archived = 0 WHERE id = $1", orgID); err != nil {
		return err
	}
	_, err := r.db.Exec("UPDATE users SET kind = 'x' WHERE org_id = $1", orgID)
	return err
}

const noteCols = "id, body"

// AddNote writes a note; Notes and NoteCount read them back through built SQL.
func (r *Repo) AddNote(orgID, body string) error {
	_, err := r.db.Exec("INSERT INTO notes (org_id, body) VALUES ($1, $2)", orgID, body) // want-not: cross-domain/written-never-read
	return err
}

// Notes reads notes with a formatted column list.
func (r *Repo) Notes(orgID string) error {
	_, err := r.db.Query(fmt.Sprintf(`SELECT %s FROM notes WHERE org_id = $1`, noteCols), orgID)
	return err
}

// AddTag writes a tag; Tags reads it back with a formatted limit.
func (r *Repo) AddTag(orgID, name string) error {
	_, err := r.db.Exec("INSERT INTO tags (org_id, name) VALUES ($1, $2)", orgID, name) // want-not: cross-domain/written-never-read
	return err
}

// Tags reads tags with a formatted column list and a numeric limit.
func (r *Repo) Tags(orgID string, limit int) error {
	_, err := r.db.Query(fmt.Sprintf("SELECT %s FROM tags WHERE org_id = $1 LIMIT %d", noteCols, limit), orgID) // want-not: sql-injection-risk, dynamic-sql-construction
	return err
}

// TagsBy orders by a caller-chosen column: the %d is safe, the %s is not.
func (r *Repo) TagsBy(orgID, column string, limit int) error {
	_, err := r.db.Query(fmt.Sprintf("SELECT id FROM tags WHERE org_id = $1 ORDER BY %s LIMIT %d", column, limit), orgID) // want: sql-injection-risk
	return err
}

// AddTrial records a trial.
func (r *Repo) AddTrial(orgID, key string, v int64) error {
	_, err := r.db.Exec("INSERT INTO trials (org_id, k, v) VALUES ($1, $2, $3)", orgID, key, v) // want-not: cross-domain/written-never-read
	return err
}

// MatchingTrials reads trials joined against caller-supplied pairs.
func (r *Repo) MatchingTrials(orgID string, keys []string, vals []int64) (*sql.Rows, error) {
	return r.db.Query("SELECT t.k FROM trials t JOIN unnest($2::text[], $3::bigint[]) AS wanted(k, v) ON t.k = wanted.k AND t.v = wanted.v WHERE t.org_id = $1::uuid", orgID, keys, vals)
}

// ProjectAudit reads the audit rows the database's trigger writes.
func (r *Repo) ProjectAudit(orgID string) (*sql.Rows, error) {
	return r.db.Query("SELECT project_id FROM project_audit WHERE org_id = $1", orgID) // want-not: cross-domain/read-never-written
}

// CountProject bumps the organization's tally through an aliased upsert.
func (r *Repo) CountProject(orgID string) error {
	_, err := r.db.Exec("INSERT INTO project_tallies AS existing (org_id, n) VALUES ($1, 1) ON CONFLICT (org_id) DO UPDATE SET n = existing.n + 1", orgID)
	return err
}

// ProjectTally reads the organization's tally.
func (r *Repo) ProjectTally(orgID string) *sql.Row {
	return r.db.QueryRow("SELECT n FROM project_tallies WHERE org_id = $1", orgID) // want-not: cross-domain/read-never-written
}

// LogGizmo writes gizmo_log through a Postgres cast, into a column named by
// a non-reserved keyword (`at`).
func (r *Repo) LogGizmo(orgID string, id int64, loggedAt string) error {
	_, err := r.db.Exec(`INSERT INTO gizmo_log (org_id, gizmo_id, at) VALUES ($1, $2, $3::timestamptz)`, orgID, id, loggedAt) // want-not: cross-domain/written-never-read
	return err
}

// GizmoLog reads what LogGizmo writes.
func (r *Repo) GizmoLog(orgID string) (*sql.Rows, error) {
	return r.db.Query("SELECT gizmo_id, at FROM gizmo_log WHERE org_id = $1", orgID) // want-not: cross-domain/read-never-written
}

// GizmoCount reads gizmo_log, which only a migration with an `at` column
// declares.
func (r *Repo) GizmoCount(orgID string) *sql.Row {
	return r.db.QueryRow("SELECT count(*) FROM gizmo_log WHERE org_id = $1", orgID) // want-not: unknown-table
}

// MarkGizmo writes gizmo_marks through an `at` column; nothing reads it.
func (r *Repo) MarkGizmo(orgID string, id int64, at string) error {
	_, err := r.db.Exec(`INSERT INTO gizmo_marks (org_id, gizmo_id, at) VALUES ($1, $2, $3)`, orgID, id, at) // want: cross-domain/written-never-read
	return err
}

// gadgetCols is the column list every gadget_log read selects.
const gadgetCols = "gizmo_id, note"

// LogGadget writes gadget_log, which only a `+`-joined statement reads.
func (r *Repo) LogGadget(orgID string, id int64, note string) error {
	_, err := r.db.Exec("INSERT INTO gadget_log (org_id, gizmo_id, note) VALUES ($1, $2, $3)", orgID, id, note) // want-not: cross-domain/written-never-read
	return err
}

// GadgetLog reads gadget_log through a statement joined with a constant.
func (r *Repo) GadgetLog(orgID string) (*sql.Rows, error) {
	return r.db.Query("SELECT "+gadgetCols+" FROM gadget_log WHERE org_id = $1", orgID)
}

// QueueGizmo writes gizmo_queue only through a MERGE the SQL grammar rejects.
func (r *Repo) QueueGizmo(orgID string) error {
	_, err := r.db.Exec("MERGE INTO gizmo_queue q USING (SELECT $1::uuid AS org_id) s ON q.org_id = s.org_id WHEN NOT MATCHED THEN INSERT (org_id) VALUES (s.org_id)", orgID)
	return err
}

// QueuedGizmos reads gizmo_queue, whose only write did not parse: no verdict.
func (r *Repo) QueuedGizmos(orgID string) (*sql.Rows, error) {
	return r.db.Query("SELECT org_id FROM gizmo_queue WHERE org_id = $1", orgID) // want-not: cross-domain/read-never-written
}

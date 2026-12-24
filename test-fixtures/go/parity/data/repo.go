// Package data mirrors tests/fixtures/data-access-rules in Go, plus the four
// shapes that produced false sql-injection-risk findings on a real Go backend.
package data

import (
	"context"
	"database/sql"
	"fmt"
	"log"
	"strings"

	"example.com/parity/internal/pgx"
	"example.com/parity/internal/pq"
)

// Repo wraps the database.
type Repo struct{ db *sql.DB }

const usersCols = "id, name, org_id"

// RunComplexReport runs one very large reporting query.
func (r *Repo) RunComplexReport() error {
	// want: complex-query
	_, err := r.db.Exec(`
    SELECT u.name, p.title, t.amount, c.name as company,
           (SELECT COUNT(*) FROM invoices i WHERE i.user_id = u.id) as invoice_count,
           (SELECT SUM(o.total) FROM orders o
            JOIN order_items oi ON o.id = oi.order_id
            WHERE o.user_id = u.id) as total_spent
    FROM users u
    JOIN projects p ON u.id = p.owner_id
    JOIN transactions t ON p.id = t.project_id
    JOIN companies c ON u.company_id = c.id -- // want: cross-domain/read-never-written
    LEFT JOIN memberships m ON u.id = m.user_id
    LEFT JOIN teams tm ON m.team_id = tm.id
    WHERE u.active = 1 AND u.org_id = $1
    ORDER BY u.name`)
	return err
}

// QueryUsersInLoop queries once per id: an N+1.
func (r *Repo) QueryUsersInLoop(ids []int) error {
	for _, id := range ids {
		var name string
		if err := r.db.QueryRow("SELECT name FROM users WHERE id = $1", id).Scan(&name); err != nil { // want: loop-query
			return err
		}
	}
	return nil
}

// GetAllProjects reads a tenant table with no org filter.
func (r *Repo) GetAllProjects() (*sql.Rows, error) {
	return r.db.Query("SELECT * FROM projects") // want: missing-org-filter
}

// GetProjectsByOrg filters by tenant.
func (r *Repo) GetProjectsByOrg(orgID string) (*sql.Rows, error) {
	return r.db.Query("SELECT * FROM projects WHERE org_id = $1", orgID) // want-not: missing-org-filter
}

// GetTeam reads a single-tenant table.
func (r *Repo) GetTeam(id string) (*sql.Rows, error) {
	return r.db.Query("SELECT * FROM teams WHERE id = $1", id) // want-not: missing-org-filter
}

// ArchiveAllLogs updates every row.
func (r *Repo) ArchiveAllLogs() error {
	_, err := r.db.Exec("UPDATE audit_log SET archived = 1") // want: unfiltered-query
	return err
}

// ArchiveOneLog updates one row.
func (r *Repo) ArchiveOneLog(id int) error {
	_, err := r.db.Exec("UPDATE audit_log SET archived = 1 WHERE id = $1", id) // want-not: unfiltered-query
	return err
}

// FindByName splices a caller's value into SQL: a real injection.
func (r *Repo) FindByName(orgID, name string) (*sql.Rows, error) {
	return r.db.Query("SELECT id FROM users WHERE org_id = '" + orgID + "' AND name = '" + name + "'") // want: sql-injection-risk, dynamic-sql-construction
}

// ListUsers joins a package constant into SQL: not an injection.
func (r *Repo) ListUsers(orgID string) (*sql.Rows, error) {
	return r.db.Query("SELECT "+usersCols+" FROM users WHERE org_id = $1", orgID) // want-not: sql-injection-risk, dynamic-sql-construction
}

// Search concatenates inside a bound value, not the SQL: not an injection.
func (r *Repo) Search(orgID, term string) (*sql.Rows, error) {
	return r.db.Query("SELECT id FROM users WHERE org_id = $1 AND name LIKE $2", orgID, "%"+term+"%") // want-not: sql-injection-risk, dynamic-sql-construction
}

// FromTable quotes a caller-chosen identifier with pgx.Identifier: not an injection.
func (r *Repo) FromTable(orgID, table string) (*sql.Rows, error) {
	return r.db.Query("SELECT id FROM "+pgx.Identifier{table}.Sanitize()+" WHERE org_id = $1", orgID) // want-not: sql-injection-risk, dynamic-sql-construction
}

// Filter builds a WHERE clause from numbered placeholders: not an injection.
func (r *Repo) Filter(orgID, status, kind string) (*sql.Rows, error) {
	where := []string{"org_id = $1"}
	args := []any{orgID}
	if status != "" {
		args = append(args, status)
		where = append(where, fmt.Sprintf("status = $%d", len(args)))
	}
	if kind != "" {
		args = append(args, kind)
		where = append(where, fmt.Sprintf("kind = $%d", len(args)))
	}
	return r.db.Query("SELECT id FROM users WHERE "+strings.Join(where, " AND "), args...) // want-not: sql-injection-risk, dynamic-sql-construction
}

// Insert returns the constant column list through Sprintf: literal SQL.
func (r *Repo) Insert(orgID string) *sql.Row {
	q := fmt.Sprintf("INSERT INTO users (org_id) VALUES ($1) RETURNING %s", usersCols)
	return r.db.QueryRow(q, orgID) // want-not: sql-injection-risk
}

// Events grows a WHERE string from numbered placeholders.
func (r *Repo) Events(kind *string) (*sql.Rows, error) {
	where, args, n := " WHERE 1=1", []any{}, 1
	if kind != nil {
		where += fmt.Sprintf(" AND kind = $%d", n)
		args = append(args, *kind)
		n++
	}
	q := fmt.Sprintf("SELECT id FROM users%s ORDER BY id", where)
	return r.db.Query(q, args...) // want-not: sql-injection-risk
}

// DropTable quotes the identifier it interpolates.
func (r *Repo) DropTable(name string) error {
	_, err := r.db.Exec("DROP TABLE " + pq.QuoteIdentifier(name)) // want-not: sql-injection-risk
	return err
}

func splitFilter(q string) (string, string) { return q, q }

// ByFilter splices a value returned from a multi-value call.
func (r *Repo) ByFilter(q string) (*sql.Rows, error) {
	_, where := splitFilter(q)
	return r.db.Query("SELECT id FROM users WHERE " + where) // want: sql-injection-risk
}

// ByScanned splices a value filled through a pointer.
func (r *Repo) ByScanned(in string) (*sql.Rows, error) {
	var name string
	if _, err := fmt.Sscanf(in, "%s", &name); err != nil {
		return nil, err
	}
	return r.db.Query("SELECT id FROM users WHERE name = '" + name + "'") // want: sql-injection-risk
}

// ByDefault splices a zero-value variable set only from literals.
func (r *Repo) ByDefault(active bool) (*sql.Rows, error) {
	var filter string
	if active {
		filter = " WHERE active = 1"
	}
	return r.db.Query("SELECT id FROM users" + filter) // want-not: sql-injection-risk
}

// LogDelete logs SQL-shaped text; the standard log package runs no SQL.
func LogDelete(id string) {
	log.Printf("DELETE FROM sessions WHERE user_id = " + id) // no-candidate: sql-injection-risk
}

// ByNameRaw splices a caller value into a raw-string query after a call-form context.
func (r *Repo) ByNameRaw(name string) (*sql.Rows, error) {
	return r.db.QueryContext(context.Background(), `SELECT id FROM users WHERE name = '`+name+`'`) // want: sql-injection-risk, dynamic-sql-construction
}

// ByNamePool splices a caller value into SQL passed after pgx's leading context.
func ByNamePool(ctx context.Context, pool *pgx.Pool, name string) (int, error) {
	return pool.Query(ctx, "SELECT id FROM users WHERE name = '"+name+"'") // want: dynamic-sql-construction
}

// AuditFor builds SQL from a column-list constant declared in a sibling file.
func (r *Repo) AuditFor(orgID string) (*sql.Rows, error) {
	return r.db.Query("SELECT "+auditCols+" FROM audit_log WHERE org_id = $1", orgID) // want-not: sql-injection-risk, dynamic-sql-construction
}

// AuditFromConfigured builds SQL from a sibling file's runtime variable.
func (r *Repo) AuditFromConfigured(orgID string) (*sql.Rows, error) {
	return r.db.Query("SELECT id FROM audit_log WHERE kind = '"+auditKind+"' AND org_id = $1", orgID) // want: sql-injection-risk, dynamic-sql-construction
}

// DeleteMany binds an IN list whose placeholders are numbered into a sized slice.
func (r *Repo) DeleteMany(ids []string) error {
	placeholders := make([]string, len(ids))
	args := make([]any, len(ids))
	for i, id := range ids {
		placeholders[i] = fmt.Sprintf("$%d", i+1)
		args[i] = id
	}
	_, err := r.db.Exec(fmt.Sprintf("DELETE FROM sessions WHERE id IN (%s)", strings.Join(placeholders, ",")), args...) // want-not: sql-injection-risk, dynamic-sql-construction
	return err
}

// DeleteNamed splices caller-chosen names into an IN list through a sized slice.
func (r *Repo) DeleteNamed(names []string) error {
	quoted := make([]string, len(names))
	for i, n := range names {
		quoted[i] = "'" + n + "'"
	}
	_, err := r.db.Exec("DELETE FROM sessions WHERE name IN (" + strings.Join(quoted, ",") + ")") // want: sql-injection-risk, dynamic-sql-construction
	return err
}

// PurgeStale deletes sessions in each state of a fixed list.
func (r *Repo) PurgeStale(orgID string) error {
	for _, state := range []string{"expired", "revoked"} {
		if _, err := r.db.Exec("DELETE FROM sessions WHERE state = '"+state+"' AND org_id = $1", orgID); err != nil { // want-not: sql-injection-risk, dynamic-sql-construction
			return err
		}
	}
	return nil
}

// PurgeStates deletes sessions in each caller-named state.
func (r *Repo) PurgeStates(orgID string, states []string) error {
	for _, state := range states {
		if _, err := r.db.Exec("DELETE FROM sessions WHERE state = '"+state+"' AND org_id = $1", orgID); err != nil { // want: sql-injection-risk, dynamic-sql-construction
			return err
		}
	}
	return nil
}

// CountLines counts order lines in a schema whose names fold to upper case.
func (r *Repo) CountLines() (int, error) {
	var n int
	err := r.db.QueryRow(`SELECT COUNT(*) FROM SALES.ORDER_LINES WHERE ID = $1`, 1).Scan(&n) // want-not: table-naming-convention
	return n, err
}

// CountMixed counts rows in a table named in mixed case. PostgreSQL keeps
// the case only of a quoted name: an unquoted OrderLines is orderlines.
func (r *Repo) CountMixed() (int, error) {
	var n int
	err := r.db.QueryRow(`SELECT COUNT(*) FROM "OrderLines" WHERE id = $1`, 1).Scan(&n) // want: table-naming-convention
	return n, err
}

// Occupied reports whether any table of a fixed list holds rows for the org.
func (r *Repo) Occupied(orgID string) (bool, error) {
	var ok bool
	for _, table := range []string{"sessions", "audit_log"} {
		q := `SELECT EXISTS (SELECT 1 FROM app.` + table + ` WHERE org_id = $1)`
		if err := r.db.QueryRow(q, orgID).Scan(&ok); err != nil || ok { // want-not: table-naming-convention
			return ok, err
		}
	}
	return false, nil
}

// Tallies reads six counts in one statement: one round trip.
func (r *Repo) Tallies(ctx context.Context) ([6]int, error) { // want-not: too-many-queries
	var n [6]int
	err := r.db.QueryRowContext(ctx, `SELECT
		(SELECT COUNT(*) FROM users), (SELECT COUNT(*) FROM projects),
		(SELECT COUNT(*) FROM orders), (SELECT COUNT(*) FROM invoices),
		(SELECT COUNT(*) FROM sessions), (SELECT COUNT(*) FROM audit_log)`).Scan(&n[0], &n[1], &n[2], &n[3], &n[4], &n[5])
	return n, err
}

const projectScope = "org_id = $1 AND archived = false"

// ScopedProjects filters by organization through a shared scope constant.
func (r *Repo) ScopedProjects(orgID string) (*sql.Rows, error) {
	return r.db.Query("SELECT * FROM projects WHERE "+projectScope, orgID) // want-not: missing-org-filter
}

// UnscopedProjects concatenates a caller-chosen clause: no visible predicate.
func (r *Repo) UnscopedProjects(clause string) (*sql.Rows, error) {
	return r.db.Query("SELECT * FROM projects WHERE " + clause) // want: missing-org-filter
}

// ProjectHeld asks whether the organization's project is held, inside EXISTS.
func (r *Repo) ProjectHeld(orgID, id string) *sql.Row {
	return r.db.QueryRow("SELECT EXISTS(SELECT 1 FROM projects WHERE org_id = $1 AND id = $2 AND held)", orgID, id) // want-not: missing-org-filter, unfiltered-query
}

// AnyProjectHeld asks the same across every organization.
func (r *Repo) AnyProjectHeld() *sql.Row {
	return r.db.QueryRow("SELECT EXISTS(SELECT 1 FROM projects WHERE held)") // want: missing-org-filter
}

// ProjectKeys lists keys from two scoped sources through a derived table.
func (r *Repo) ProjectKeys(orgID string) (*sql.Rows, error) {
	return r.db.Query("SELECT key FROM (SELECT name AS key FROM projects WHERE org_id = $1 UNION SELECT slug FROM projects WHERE org_id = $1 AND archived) keys", orgID) // want-not: missing-org-filter, unfiltered-query
}

// LeakyProjectKeys has one unscoped branch.
func (r *Repo) LeakyProjectKeys(orgID string) (*sql.Rows, error) {
	return r.db.Query("SELECT key FROM (SELECT name AS key FROM projects WHERE org_id = $1 UNION SELECT slug FROM projects WHERE archived) keys", orgID) // want: missing-org-filter
}

// ProjectsByIDs reads projects by caller-supplied ids, across every organization.
func (r *Repo) ProjectsByIDs(ids []string) (*sql.Rows, error) {
	return r.db.Query("SELECT name FROM projects WHERE id = ANY($1::uuid[])", ids) // want: missing-org-filter
}

// OrgProjectsByIDs reads the organization's projects by id.
func (r *Repo) OrgProjectsByIDs(orgID string, ids []string) (*sql.Rows, error) {
	return r.db.Query("SELECT name FROM projects WHERE org_id = $1::uuid AND id = ANY($2::uuid[])", orgID, ids) // want-not: missing-org-filter, unfiltered-query
}

// LandOutbox marks rows landed, then settles older failed rows of the same cases.
func (r *Repo) LandOutbox(orgID string, ids []string) error {
	_, err := r.db.Exec("WITH landed AS (UPDATE outbox SET state = 'landed' WHERE org_id = $1 AND id = ANY($2::uuid[]) RETURNING case_id) UPDATE outbox o SET state = 'settled' FROM (SELECT case_id FROM landed GROUP BY case_id) l WHERE o.org_id = $1 AND o.case_id = l.case_id", orgID, ids) // want-not: unknown-table
	return err
}

// MigrationVersion reads the migration runner's own bookkeeping table.
func (r *Repo) MigrationVersion() *sql.Row {
	return r.db.QueryRow("SELECT version, dirty FROM schema_migrations LIMIT 1") // want-not: unknown-table, cross-domain/read-never-written
}

// JobsByState reads a table nothing declares.
func (r *Repo) JobsByState(orgID string) (*sql.Rows, error) {
	return r.db.Query("SELECT id FROM prediction_jobs WHERE org_id = $1", orgID) // want: unknown-table, cross-domain/read-never-written
}

// LinkProject adds a link to one of the organization's projects.
func (r *Repo) LinkProject(orgID, id, url string) error {
	_, err := r.db.Exec("INSERT INTO project_links (project_id, url) SELECT id, $3 FROM projects WHERE org_id = $1 AND id = $2", orgID, id, url) // want-not: missing-org-filter
	return err
}

// LinkAnyProject adds a link to any organization's project.
func (r *Repo) LinkAnyProject(id, url string) error {
	_, err := r.db.Exec("INSERT INTO project_links (project_id, url) SELECT id, $2 FROM projects WHERE id = $1", id, url) // want: missing-org-filter
	return err
}

// QueueRefresh queues a refresh when the organization's project has links.
func (r *Repo) QueueRefresh(orgID, id string) error {
	_, err := r.db.Exec("INSERT INTO outbox (id, org_id, case_id, state) SELECT gen_random_uuid(), $1, $2, 'queued' WHERE EXISTS (SELECT 1 FROM projects WHERE org_id = $1 AND id = $2::uuid)", orgID, id) // want-not: missing-org-filter
	return err
}

// RoleSafety checks two fixed database roles.
func (r *Repo) RoleSafety() error {
	for _, role := range []string{"app_owner", "app_runtime"} {
		var ok bool
		if err := r.db.QueryRow("SELECT NOT rolsuper FROM pg_roles WHERE rolname = $1", role).Scan(&ok); err != nil { // want-not: loop-query, cross-domain/read-never-written
			return err
		}
	}
	return nil
}

// RoleSafetyByOrg checks the fixed roles for every organization.
func (r *Repo) RoleSafetyByOrg(orgs []string) error {
	for _, org := range orgs {
		for _, role := range []string{"owner", "runtime"} {
			if _, err := r.db.Exec("SELECT 1 FROM projects WHERE org_id = $1 AND owner_role = $2", org, role); err != nil { // want: loop-query
				return err
			}
		}
	}
	return nil
}

// PurgeArchives deletes each id from every archive table.
func (r *Repo) PurgeArchives(ids []string) error {
	for _, id := range ids {
		for _, t := range []string{"a", "b"} {
			if _, err := r.db.Exec("DELETE FROM archive_"+t+" WHERE id = $1", id); err != nil { // want: loop-query
				return err
			}
		}
	}
	return nil
}

// PurgeTable empties a caller-named table for one org.
func (r *Repo) PurgeTable(orgID, table string) error {
	_, err := r.db.Exec("DELETE FROM "+table+" WHERE org_id = $1", orgID) // want: sql-injection-risk
	return err
}

// scanNames reads one name per row of a result set.
func scanNames(rows *sql.Rows) ([]string, error) {
	var out []string
	for rows.Next() { // want-not: loop-query
		var n string
		if err := rows.Scan(&n); err != nil { // want-not: loop-query
			return nil, err
		}
		out = append(out, n)
	}
	return out, rows.Err()
}

// PeakInUse samples how many pooled connections are busy.
func (r *Repo) PeakInUse(samples int) int {
	peak := 0
	for i := 0; i < samples; i++ {
		if n := r.db.Stats().InUse; n > peak { // want-not: loop-query
			peak = n
		}
	}
	return peak
}

// CountByOrgCtx joins a package constant into a query passed after the context.
func (r *Repo) CountByOrgCtx(ctx context.Context, orgID string) *sql.Row {
	return r.db.QueryRowContext(ctx, "SELECT "+usersCols+" FROM users WHERE org_id = $1", orgID) // want-not: sql-injection-risk, dynamic-sql-construction
}

// SearchCtx binds a concatenated LIKE value; only the bind arguments carry it.
func (r *Repo) SearchCtx(ctx context.Context, orgID, term string) (*sql.Rows, error) {
	return r.db.QueryContext(ctx, "SELECT id FROM users WHERE org_id = $1 AND name LIKE $2", orgID, "%"+term+"%") // want-not: sql-injection-risk, dynamic-sql-construction
}

// TouchCtx binds a Sprintf-built value after the context and the statement.
func (r *Repo) TouchCtx(ctx context.Context, orgID, id string) error {
	_, err := r.db.ExecContext(ctx, "UPDATE users SET note = $1 WHERE org_id = $2", fmt.Sprintf("touched %s", id), orgID) // want-not: sql-injection-risk, dynamic-sql-construction
	return err
}

// FilterCtx builds its WHERE clause from placeholder fragments.
func (r *Repo) FilterCtx(ctx context.Context, orgID string, names []string) (*sql.Rows, error) {
	where := []string{"org_id = $1"}
	args := []any{orgID}
	for i, n := range names {
		args = append(args, n)
		where = append(where, fmt.Sprintf("name = $%d", i+2))
	}
	return r.db.QueryContext(ctx, "SELECT id FROM users WHERE "+strings.Join(where, " AND "), args...) // want-not: sql-injection-risk, dynamic-sql-construction
}

// FilterByValues builds its WHERE clause from the caller's values themselves.
func (r *Repo) FilterByValues(ctx context.Context, names []string) (*sql.Rows, error) {
	var where []string
	for _, n := range names {
		where = append(where, "name = '"+n+"'")
	}
	return r.db.QueryContext(ctx, "SELECT id FROM users WHERE "+strings.Join(where, " OR ")) // want: sql-injection-risk
}

// Latest prints only an integer into its SQL.
func (r *Repo) Latest(ctx context.Context, limit int) (*sql.Rows, error) {
	return r.db.QueryContext(ctx, fmt.Sprintf("SELECT id FROM audit_log ORDER BY id DESC LIMIT %d", limit)) // want-not: sql-injection-risk
}

// FilterByValue appends to its WHERE clause with `+=`, splicing the caller's
// value itself.
func (r *Repo) FilterByValue(ctx context.Context, orgID, v string) (*sql.Rows, error) {
	where := "org_id = $1"
	where += " AND name = '" + v + "'"
	return r.db.QueryContext(ctx, "SELECT id FROM users WHERE "+where, orgID) // want: sql-injection-risk
}

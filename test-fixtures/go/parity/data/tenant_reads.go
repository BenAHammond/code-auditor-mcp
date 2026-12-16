package data

import "database/sql"

// TenantProjects filters by organization through a constant in a sibling file.
func (r *Repo) TenantProjects(orgID string) (*sql.Rows, error) {
	return r.db.Query("SELECT * FROM projects WHERE "+tenantScope, orgID) // want-not: missing-org-filter
}

// LiveProjects filters through a sibling-file constant with no tenant column
// (internal/scopes declares a liveOnly that does filter, in another package).
func (r *Repo) LiveProjects() (*sql.Rows, error) {
	return r.db.Query("SELECT * FROM projects WHERE " + liveOnly) // want: missing-org-filter
}

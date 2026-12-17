package data

import "context"

// OpenCount counts one tenant's open projects through a filtered CTE.
func (r *Repo) OpenCount(ctx context.Context, orgID string) (int, error) {
	var total, open int
	// want-not: unfiltered-query, missing-org-filter
	err := r.db.QueryRowContext(ctx, `WITH recent AS (SELECT id, closed_at FROM projects WHERE org_id = $1)
SELECT count(*), count(*) FILTER (WHERE closed_at IS NULL) FROM recent`, orgID).Scan(&total, &open)
	_ = open
	return total, err
}

// AllCount counts every tenant's projects through an unfiltered CTE.
func (r *Repo) AllCount(ctx context.Context) (int, error) {
	var n int
	err := r.db.QueryRowContext(ctx, `WITH recent AS (SELECT id FROM projects) SELECT count(*) FROM recent`).Scan(&n) // want: unfiltered-query
	return n, err
}

// HasProject asks whether a tenant has any project, selecting from a row of
// bound values.
func (r *Repo) HasProject(ctx context.Context, orgID string) (bool, error) {
	var ok bool
	err := r.db.QueryRowContext(ctx, `SELECT EXISTS (SELECT 1 FROM projects p WHERE p.org_id = o.org_id) FROM (SELECT $1::text AS org_id) o`, orgID).Scan(&ok) // want-not: unfiltered-query, missing-org-filter
	return ok, err
}

// AnyProject asks whether any tenant has a project, beside a row of bound
// values that filters nothing.
func (r *Repo) AnyProject(ctx context.Context, orgID string) (bool, error) {
	var ok bool
	err := r.db.QueryRowContext(ctx, `SELECT EXISTS (SELECT 1 FROM projects p) FROM (SELECT $1::text AS org_id) o`, orgID).Scan(&ok) // want: unfiltered-query, missing-org-filter
	return ok, err
}

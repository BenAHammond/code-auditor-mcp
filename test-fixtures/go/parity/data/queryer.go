package data

import (
	"context"
	"database/sql"
)

// approvalQueryer is the one method a read needs, so a *sql.DB or a *sql.Tx
// can be passed in.
type approvalQueryer interface {
	QueryContext(ctx context.Context, query string, args ...any) (*sql.Rows, error)
}

// Approve records an approval.
func (r *Repo) Approve(ctx context.Context, orgID, id string) error {
	_, err := r.db.ExecContext(ctx, "INSERT INTO approvals (org_id, id) VALUES ($1, $2)", orgID, id) // want-not: cross-domain/written-never-read
	return err
}

// readApprovals reads them back through the interface: the parameter's type is
// a local interface, which says nothing about the value, and the SQL proves the
// call a query.
func readApprovals(ctx context.Context, q approvalQueryer, orgID string) (*sql.Rows, error) {
	return q.QueryContext(ctx, "SELECT id FROM approvals WHERE org_id = $1", orgID)
}

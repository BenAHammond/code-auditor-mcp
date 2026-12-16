package data

import "context"

// Latest reads the newest archived id, from the table relation (declared in
// a sibling file) picks.
func (a *Archive) Latest(ctx context.Context) (string, error) {
	table, err := a.relation(ctx)
	if err != nil {
		return "", err
	}
	var id string
	err = a.db.QueryRowContext(ctx, "SELECT id FROM "+table+" ORDER BY created_at DESC LIMIT 1").Scan(&id) // want-not: sql-injection-risk
	return id, err
}

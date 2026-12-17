package data

import (
	"context"
	"database/sql"
	"fmt"
	"regexp"
)

// targetName admits a lower-case unquoted identifier.
var targetName = regexp.MustCompile(`^[a-z_]+$`)

// sinkOpts names where a sink writes.
type sinkOpts struct {
	Schema string
	Table  string
	Note   string
}

// sinkTarget is one table to tally, decoded from caller input.
type sinkTarget struct {
	Name string
	Key  string
}

// sink writes to a table its constructor checked.
type sink struct {
	db   *sql.DB
	opts sinkOpts
}

// newSink checks the schema and table names before keeping them.
func newSink(db *sql.DB, opts sinkOpts) (*sink, error) {
	if err := checkTables(opts.Schema, opts.Table); err != nil {
		return nil, err
	}
	return &sink{db: db, opts: opts}, nil
}

// qualify joins a schema and a table name.
func qualify(schema, table string) string { return schema + "." + table }

// DropRaw drops a table named by its caller through the same helper Clear
// uses: the helper's result is judged at each call, so this call fires and
// Clear's does not.
func DropRaw(ctx context.Context, db *sql.DB, schema, table string) error {
	_, err := db.ExecContext(ctx, "DROP TABLE "+qualify(schema, table)) // want: sql-injection-risk
	return err
}

// Clear deletes every row of the sink's checked table.
func (s *sink) Clear(ctx context.Context) error {
	_, err := s.db.ExecContext(ctx, "DELETE FROM "+qualify(s.opts.Schema, s.opts.Table)) // want-not: sql-injection-risk
	return err
}

// ClearNoted deletes from a table named by the note, which the constructor never checked.
func (s *sink) ClearNoted(ctx context.Context) error {
	_, err := s.db.ExecContext(ctx, "DELETE FROM "+s.opts.Schema+"."+s.opts.Note) // want: sql-injection-risk
	return err
}

// TallyChecked counts a target's rows after checking both of its names.
func TallyChecked(ctx context.Context, db *sql.DB, t sinkTarget, lo int) (int, error) {
	if !targetName.MatchString(t.Name) || !targetName.MatchString(t.Key) {
		return 0, fmt.Errorf("target %q is not an identifier", t.Name)
	}
	var n int
	err := db.QueryRowContext(ctx, "SELECT COUNT(*) FROM "+t.Name+" WHERE "+t.Key+" >= $1", lo).Scan(&n) // want-not: sql-injection-risk
	return n, err
}

// TallyHalf checks the name but not the key.
func TallyHalf(ctx context.Context, db *sql.DB, t sinkTarget, lo int) (int, error) {
	if !targetName.MatchString(t.Name) {
		return 0, fmt.Errorf("target %q is not an identifier", t.Name)
	}
	var n int
	err := db.QueryRowContext(ctx, "SELECT COUNT(*) FROM "+t.Name+" WHERE "+t.Key+" >= $1", lo).Scan(&n) // want: sql-injection-risk
	return n, err
}

// TallyMoved checks a target, then replaces it before splicing.
func TallyMoved(ctx context.Context, db *sql.DB, t, next sinkTarget, lo int) (int, error) {
	if !targetName.MatchString(t.Name) || !targetName.MatchString(t.Key) {
		return 0, fmt.Errorf("target %q is not an identifier", t.Name)
	}
	t = next
	var n int
	err := db.QueryRowContext(ctx, "SELECT COUNT(*) FROM "+t.Name+" WHERE "+t.Key+" >= $1", lo).Scan(&n) // want: sql-injection-risk
	return n, err
}

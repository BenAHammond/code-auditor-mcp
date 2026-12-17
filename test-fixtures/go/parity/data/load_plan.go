package data

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"regexp"
)

// loadDatabase is the database every load writes to.
const loadDatabase = "WAREHOUSE"

// upperIdent admits an upper-case unquoted identifier.
var upperIdent = regexp.MustCompile(`^[A-Z][A-Z0-9_]*$`)

// loadTable is one table of a load manifest, decoded from caller input.
type loadTable struct {
	Schema string
	Name   string
	Key    string
	Note   string
}

// loadJob is one validated table, ready to load.
type loadJob struct {
	Src loadTable
	FQN string
}

// safeLoadIdent reports whether s is an upper-case identifier.
func safeLoadIdent(s string) bool { return s != "" && upperIdent.MatchString(s) }

// validateLoadTable rejects a table whose schema is not one of two known ones
// or whose name or key is not an identifier. It does not check Note.
func validateLoadTable(t loadTable) error {
	if (t.Schema != "MAIN" && t.Schema != "STAGE") || !safeLoadIdent(t.Name) || !safeLoadIdent(t.Key) {
		return fmt.Errorf("unsafe table %q.%q", t.Schema, t.Name)
	}
	return nil
}

// planLoad validates every table and builds its job.
func planLoad(tables []loadTable) ([]loadJob, error) {
	var jobs []loadJob
	for _, t := range tables {
		if err := validateLoadTable(t); err != nil {
			return nil, err
		}
		jobs = append(jobs, loadJob{Src: t, FQN: loadDatabase + "." + t.Schema + "." + t.Name})
	}
	return jobs, nil
}

// countLoaded counts a job's rows from a key on: the table and key were
// validated before the job was built.
func countLoaded(ctx context.Context, db *sql.DB, j loadJob, from int64) (int64, error) {
	var n int64
	err := db.QueryRowContext(ctx, `SELECT COUNT(*) FROM `+j.FQN+` WHERE `+j.Src.Key+` >= ?`, from).Scan(&n) // want-not: sql-injection-risk
	return n, err
}

// countNoted splices the one field the validator does not check.
func countNoted(ctx context.Context, db *sql.DB, j loadJob) (int64, error) {
	var n int64
	err := db.QueryRowContext(ctx, `SELECT COUNT(*) FROM `+j.FQN+` WHERE note = '`+j.Src.Note+`'`).Scan(&n) // want: sql-injection-risk
	return n, err
}

// purgeLoaded deletes a validated table's rows.
func purgeLoaded(ctx context.Context, db *sql.DB, t loadTable) error {
	if err := validateLoadTable(t); err != nil {
		return err
	}
	_, err := db.ExecContext(ctx, "DELETE FROM "+t.Schema+"."+t.Name) // want-not: sql-injection-risk
	return err
}

// rawLoad is a load target decoded straight from a request body.
type rawLoad struct {
	Table string
}

// defaultRawLoad is the target used when a request names none.
var defaultRawLoad = rawLoad{Table: "LOADS"}

// decodeRawLoad reads a target from a request body: its fields are whatever
// the caller sent.
func decodeRawLoad(body []byte) (rawLoad, error) {
	var r rawLoad
	if err := json.Unmarshal(body, &r); err != nil {
		return rawLoad{}, errors.New("bad body")
	}
	return r, nil
}

// clearRawLoad splices a decoded target's table: the one keyed literal is a
// constant, but the decoder writes the field out of sight.
func clearRawLoad(ctx context.Context, db *sql.DB, r rawLoad) error {
	_, err := db.ExecContext(ctx, "DELETE FROM "+r.Table) // want: sql-injection-risk
	return err
}

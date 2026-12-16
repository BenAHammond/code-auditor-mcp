package data

import (
	"context"
	"database/sql"
	"errors"
	"regexp"
)

var stageName = regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_]*(\.[A-Za-z_][A-Za-z0-9_]*){0,2}$`)

var looseName = regexp.MustCompile(`^.+$`)

// StageStore keeps files on a named stage, checked when the store is made.
type StageStore struct {
	db    *sql.DB
	stage string
}

// NewStageStore rejects a stage name that is not a plain identifier.
func NewStageStore(db *sql.DB, stage string) (*StageStore, error) {
	if db == nil || !stageName.MatchString(stage) {
		return nil, errors.New("stage: an unquoted identifier is required")
	}
	return &StageStore{db: db, stage: stage}, nil
}

// Ensure creates the stage if it is missing.
func (s *StageStore) Ensure(ctx context.Context) error {
	_, err := s.db.ExecContext(ctx, "CREATE STAGE IF NOT EXISTS "+s.stage) // want-not: sql-injection-risk
	return err
}

// DropStage drops a stage after checking its name.
func DropStage(ctx context.Context, db *sql.DB, stage string) error {
	if !stageName.MatchString(stage) {
		return errors.New("stage: an unquoted identifier is required")
	}
	_, err := db.ExecContext(ctx, "DROP STAGE IF EXISTS "+stage) // want-not: sql-injection-risk
	return err
}

// DropLoose drops a stage after a check that admits any text.
func DropLoose(ctx context.Context, db *sql.DB, stage string) error {
	if !looseName.MatchString(stage) {
		return errors.New("stage: a name is required")
	}
	_, err := db.ExecContext(ctx, "DROP STAGE IF EXISTS "+stage) // want: sql-injection-risk
	return err
}

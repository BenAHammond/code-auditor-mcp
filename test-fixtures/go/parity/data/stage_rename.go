package data

import (
	"context"
	"database/sql"
	"errors"
)

// RenamableStage is checked when made, but Rename sets its stage unchecked.
type RenamableStage struct {
	db    *sql.DB
	stage string
}

// NewRenamableStage rejects a stage name that is not a plain identifier.
func NewRenamableStage(db *sql.DB, stage string) (*RenamableStage, error) {
	if !stageName.MatchString(stage) {
		return nil, errors.New("stage: an unquoted identifier is required")
	}
	return &RenamableStage{db: db, stage: stage}, nil
}

// Ensure creates the stage if it is missing.
func (s *RenamableStage) Ensure(ctx context.Context) error {
	_, err := s.db.ExecContext(ctx, "CREATE STAGE IF NOT EXISTS "+s.stage) // want: sql-injection-risk
	return err
}

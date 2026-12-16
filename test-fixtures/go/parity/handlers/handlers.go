// Package handlers writes widgets after validating their input.
package handlers

import (
	"database/sql"
	"errors"
)

// H serves widget writes.
type H struct{ db *sql.DB }

// Check is the package's input validator.
func Check(name string) error {
	if name == "" {
		return errors.New("name is required")
	}
	return nil
}

// CreateA validates, then writes.
func (h *H) CreateA(name string) error {
	if err := Check(name); err != nil {
		return err
	}
	_, err := h.db.Exec("INSERT INTO widgets (name) VALUES ($1)", name) // want-not: cross-domain/no-validator-reachable
	return err
}

// CreateB validates, then writes.
func (h *H) CreateB(name string) error {
	if err := Check(name); err != nil {
		return err
	}
	_, err := h.db.Exec("INSERT INTO widgets (name) VALUES ($1)", name) // want-not: cross-domain/no-validator-reachable
	return err
}

// CreateC validates, then writes.
func (h *H) CreateC(name string) error {
	if err := Check(name); err != nil {
		return err
	}
	_, err := h.db.Exec("INSERT INTO widgets (name) VALUES ($1)", name) // want-not: cross-domain/no-validator-reachable
	return err
}

// CreateD validates, then writes.
func (h *H) CreateD(name string) error {
	if err := Check(name); err != nil {
		return err
	}
	_, err := h.db.Exec("INSERT INTO widgets (name) VALUES ($1)", name) // want-not: cross-domain/no-validator-reachable
	return err
}

// CreateE writes what it was given.
func (h *H) CreateE(name string) error {
	_, err := h.db.Exec("INSERT INTO widgets (name) VALUES ($1)", name) // want: cross-domain/no-validator-reachable
	return err
}

// List reads the widgets back.
func (h *H) List() (*sql.Rows, error) {
	return h.db.Query("SELECT name FROM widgets")
}

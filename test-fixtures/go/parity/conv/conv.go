// Package conv holds Go code that follows, and breaks, its own conventions.
package conv

import "fmt"

// Tx is a unit of work.
type Tx struct{}

// Begin starts work.
func Begin() (*Tx, error) { return &Tx{}, nil }

// Commit finishes work.
func (t *Tx) Commit() error { return nil }

func load(name string) (string, error) { return name, nil }

// LoadUser wraps its error.
func LoadUser(id string) (string, error) {
	v, err := load(id)
	if err != nil {
		return "", fmt.Errorf("load user %s: %w", id, err)
	}
	return v, nil
}

// LoadTeam wraps its error.
func LoadTeam(id string) (string, error) {
	v, err := load(id)
	if err != nil {
		return "", fmt.Errorf("load team %s: %w", id, err)
	}
	return v, nil
}

// LoadOrg wraps its error.
func LoadOrg(id string) (string, error) {
	v, err := load(id)
	if err != nil {
		return "", fmt.Errorf("load org %s: %w", id, err)
	}
	return v, nil
}

// LoadPlan wraps its error.
func LoadPlan(id string) (string, error) {
	v, err := load(id)
	if err != nil {
		return "", fmt.Errorf("load plan %s: %w", id, err)
	}
	return v, nil
}

// LoadSeat returns its error bare: propagating it, as its package does.
func LoadSeat(id string) (string, error) { // want-not: conventions/error-handling
	v, err := load(id)
	if err != nil {
		return "", err
	}
	return v, nil
}

// LoadDesk formats its error into a new one, so callers can no longer match it.
func LoadDesk(id string) (string, error) { // want: conventions/error-handling
	v, err := load(id)
	if err != nil {
		return "", fmt.Errorf("load desk %s: %v", id, err)
	}
	return v, nil
}

// SaveUser begins and commits.
func SaveUser() error {
	tx, _ := Begin()
	return tx.Commit()
}

// SaveTeam begins and commits.
func SaveTeam() error {
	tx, _ := Begin()
	return tx.Commit()
}

// SaveOrg begins and commits.
func SaveOrg() error {
	tx, _ := Begin()
	return tx.Commit()
}

// SavePlan begins and commits.
func SavePlan() error {
	tx, _ := Begin()
	return tx.Commit()
}

// SaveDesk begins and commits.
func SaveDesk() error {
	tx, _ := Begin()
	return tx.Commit()
}

// SaveHall begins and commits.
func SaveHall() error {
	tx, _ := Begin()
	return tx.Commit()
}

// SaveSeat begins and never commits.
func SaveSeat() error { // want: conventions/usage-pair
	_, err := Begin()
	return err
}

// SaveRoom begins and hands the commit to a helper in another file.
func SaveRoom() error { // want-not: conventions/usage-pair
	tx, _ := Begin()
	return finish(tx)
}

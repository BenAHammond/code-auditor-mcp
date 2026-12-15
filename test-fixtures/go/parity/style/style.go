// Package style holds the import, error and goroutine shapes the Go rules judge.
package style

import (
	"errors"
	"example.com/parity/internal/pgx"
	"os"        // want: import-organization
	. "strings" // want: import-style
)

// Quote uses both import groups.
func Quote(name string) string {
	return pgx.Identifier{name}.Sanitize() + TrimSpace(" ")
}

// Swap drops the Stat error: err is overwritten before anything reads it.
func Swap(path string) error { // want: error-handling
	_, err := os.Stat(path)
	err = os.Remove(path)
	return err
}

// Remove checks each error before the next assignment.
func Remove(path string) error { // want-not: error-handling
	if _, err := os.Stat(path); err != nil {
		return err
	}
	return errors.Join(os.Remove(path))
}

// Fire starts a goroutine with nothing to wait for it or guard it.
func Fire(path string) { // want: concurrency
	go os.Remove(path)
}

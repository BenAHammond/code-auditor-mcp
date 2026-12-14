// Package store holds rows.
package store

// Store holds rows.
type Store struct{ rows []string }

// Open returns an empty store.
func Open() *Store { return &Store{} }

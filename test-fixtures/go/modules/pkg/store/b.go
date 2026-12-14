package store

// Count reports how many rows the store holds.
func (s *Store) Count() int { return len(s.rows) }

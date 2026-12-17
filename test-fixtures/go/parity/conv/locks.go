package conv

import "sync"

// Store keeps counters under a mutex.
type Store struct {
	mu sync.Mutex
	m  map[string]int
}

func key(a, b string) string { return a + "/" + b }

// Put sets a counter.
func (s *Store) Put(a, b string, v int) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.m[key(a, b)] = v
}

// Get reads a counter.
func (s *Store) Get(a, b string) int {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.m[key(a, b)]
}

// Del removes a counter.
func (s *Store) Del(a, b string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	delete(s.m, key(a, b))
}

// Has reports whether a counter exists.
func (s *Store) Has(a, b string) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	_, ok := s.m[key(a, b)]
	return ok
}

// Set sets a counter to one.
func (s *Store) Set(a, b string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.m[key(a, b)] = 1
}

// Inc adds one.
func (s *Store) Inc(a, b string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.m[key(a, b)]++
}

// Dec subtracts one.
func (s *Store) Dec(a, b string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.m[key(a, b)]--
}

// Bump adds one through the helper that runs under this lock.
func (s *Store) Bump(a, b string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.bumpHeld(a, b)
}

// Reset clears through the same helper.
func (s *Store) Reset(a, b string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.bumpHeld(a, b)
}

// bumpHeld runs only under its callers' lock.
func (s *Store) bumpHeld(a, b string) { // want-not: conventions/usage-pair; want-not: concurrency
	s.m[key(a, b)]++
}

// Touch bumps through two helpers, under this lock.
func (s *Store) Touch(a, b string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.touchHeld(a, b)
}

// touchHeld runs only under Touch's lock.
func (s *Store) touchHeld(a, b string) { s.touchDeep(a, b) }

// touchDeep runs only under touchHeld's caller's lock, two calls down.
func (s *Store) touchDeep(a, b string) { s.m[key(a, b)]++ } // want-not: concurrency

// Peek reads a counter without the lock.
func (s *Store) Peek(a, b string) int { // want-not: conventions/usage-pair; want: concurrency
	return s.m[key(a, b)]
}

// Leak takes the lock and never releases it.
func (s *Store) Leak(a, b string) int { // want: conventions/usage-pair
	s.mu.Lock()
	return s.m[key(a, b)]
}

// lock takes the lock for its caller, which releases it.
func (s *Store) lock() { // want-not: conventions/usage-pair
	s.mu.Lock()
}

// Swap locks through the helper and releases the lock itself.
func (s *Store) Swap(a, b string, v int) int { // want-not: conventions/usage-pair; want-not: concurrency
	s.lock()
	defer s.mu.Unlock()
	k := a + "/" + b
	old := s.m[k]
	s.m[k] = v
	return old
}

// Meter reads its limit without a lock everywhere: nothing guards limit.
type Meter struct {
	mu    sync.Mutex
	limit int
	used  int
}

// Add counts under the lock.
func (m *Meter) Add(n int) bool {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.used += n
	return m.used <= m.limit
}

// Limit reports the limit.
func (m *Meter) Limit() int { return m.limit } // want-not: concurrency

// Over reports whether n exceeds the limit.
func (m *Meter) Over(n int) bool { return n > m.limit } // want-not: concurrency

// Half reports half the limit.
func (m *Meter) Half() int { return m.limit / 2 } // want-not: concurrency

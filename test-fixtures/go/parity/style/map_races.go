package style

import (
	"sync"
	"time"
)

// Chat keeps a pending-part timer per user; the goroutine's write path takes
// no lock.
type Chat struct {
	mu     sync.Mutex
	timers map[string]*time.Timer
}

// Join clears a pending part under the lock.
func (s *Chat) Join(id string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if t, ok := s.timers[id]; ok {
		t.Stop()
		delete(s.timers, id)
	}
}

// Leave schedules the part message.
func (s *Chat) Leave(id string) {
	s.timers[id] = time.NewTimer(10 * time.Second)
	go func() { // want: concurrency
		<-s.timers[id].C
		s.sendPart(id)
	}()
}

func (s *Chat) sendPart(id string) {
	delete(s.timers, id)
}

// SafeChat is the fixed shape: every write holds the lock, including the one
// after a guard clause that unlocks and returns.
type SafeChat struct {
	mu     sync.Mutex
	timers map[string]*time.Timer
}

// Join clears a pending part under the lock.
func (s *SafeChat) Join(id string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	delete(s.timers, id)
}

// Leave schedules the part message.
func (s *SafeChat) Leave(id string) {
	t := s.schedule(id)
	go func() { // want-not: concurrency
		<-t.C
		s.sendPart(id, t)
	}()
}

func (s *SafeChat) schedule(id string) *time.Timer {
	s.mu.Lock()
	defer s.mu.Unlock()
	t := time.NewTimer(10 * time.Second)
	s.timers[id] = t
	return t
}

func (s *SafeChat) sendPart(id string, t *time.Timer) {
	s.mu.Lock()
	if s.timers[id] != t {
		s.mu.Unlock()
		return
	}
	delete(s.timers, id)
	s.mu.Unlock()
}

// Tally writes its map straight from the goroutine literal.
type Tally struct {
	counts map[string]int
}

// Add counts a key.
func (t *Tally) Add(k string) {
	t.counts[k]++
}

// AddLater counts a key in the background.
func (t *Tally) AddLater(k string) {
	go func() {
		t.counts[k]++ // want: concurrency
	}()
}

// Owner's map is written only by the goroutine it starts.
type Owner struct {
	seen map[string]bool
}

// Run records keys in the background; nothing else writes the map.
func (o *Owner) Run(keys <-chan string) {
	go func() { // want-not: concurrency
		for k := range keys {
			o.seen[k] = true
		}
	}()
}

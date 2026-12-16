package style

import "sync"

// CountLoud adds from many goroutines with nothing ordering the writes.
func CountLoud(items []int) int {
	total := 0
	for _, v := range items {
		go func() { // want: concurrency
			total += v
		}()
	}
	return total
}

// CountLocked takes a lock around each write.
func CountLocked(items []int) int {
	var mu sync.Mutex
	total := 0
	for _, v := range items {
		go func() { // want-not: concurrency
			mu.Lock()
			total += v
			mu.Unlock()
		}()
	}
	return total
}

// Compute writes once and signals; the parent waits before reading.
func Compute(f func() int) int {
	var out int
	done := make(chan struct{})
	go func() { // want-not: concurrency
		out = f()
		close(done)
	}()
	<-done
	return out
}

// Index fills a map from goroutines that only the WaitGroup orders: they
// race with each other.
func Index(keys []string) map[string]int {
	var wg sync.WaitGroup
	seen := map[string]int{}
	for i, k := range keys {
		wg.Add(1)
		go func() { // want: concurrency
			defer wg.Done()
			seen[k] = i
		}()
	}
	wg.Wait()
	return seen
}

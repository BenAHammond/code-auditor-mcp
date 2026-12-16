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

// IndexKeys fills a map from goroutines that only the WaitGroup orders: they
// race with each other.
func IndexKeys(keys []string) map[string]int {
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

// Resolve fans out one goroutine per element; each writes only its own slot.
func Resolve(items []int, f func(int) int) []int {
	var wg sync.WaitGroup
	out := make([]int, len(items))
	for i, v := range items {
		wg.Add(1)
		go func() { // want-not: concurrency
			defer wg.Done()
			out[i] = f(v)
		}()
	}
	wg.Wait()
	return out
}

// Preview passes the index in; still each goroutine's own slot.
func Preview(ids []string, f func(string) string) []string {
	var wg sync.WaitGroup
	res := make([]string, len(ids))
	for i := range ids {
		wg.Add(1)
		go func(i int) { // want-not: concurrency
			defer wg.Done()
			res[i] = f(ids[i])
		}(i)
	}
	wg.Wait()
	return res
}

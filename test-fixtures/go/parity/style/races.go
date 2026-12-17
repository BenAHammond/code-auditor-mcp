package style

import (
	"sync"
	"sync/atomic"
)

// CountLoud adds from many goroutines with nothing ordering the writes.
func CountLoud(items []int) int {
	total := 0
	for _, v := range items {
		go func() {
			total += v // want: concurrency
		}()
	}
	return total
}

// CountLocked takes a lock around each write.
func CountLocked(items []int) int {
	var mu sync.Mutex
	total := 0
	for _, v := range items {
		go func() {
			mu.Lock()
			total += v // want-not: concurrency
			mu.Unlock()
		}()
	}
	return total
}

// Compute writes once and signals; the parent waits before reading.
func Compute(f func() int) int {
	var out int
	done := make(chan struct{})
	go func() {
		out = f() // want-not: concurrency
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
		go func() {
			defer wg.Done()
			seen[k] = i // want: concurrency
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
		go func() {
			defer wg.Done()
			out[i] = f(v) // want-not: concurrency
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
		go func(i int) {
			defer wg.Done()
			res[i] = f(ids[i]) // want-not: concurrency
		}(i)
	}
	wg.Wait()
	return res
}

// CountAtomic adds from many goroutines through atomic.AddInt64.
func CountAtomic(items []int64) int64 {
	var total int64
	var wg sync.WaitGroup
	for _, v := range items {
		wg.Add(1)
		go func() {
			defer wg.Done()
			atomic.AddInt64(&total, v) // want-not: concurrency
		}()
	}
	wg.Wait()
	return total
}

// Squares sends each goroutine's result on a channel and writes nothing it
// captured.
func Squares(items []int) []int {
	ch := make(chan int, len(items))
	for _, v := range items {
		go func() {
			ch <- v * v // want-not: concurrency
		}()
	}
	out := make([]int, 0, len(items))
	for range items {
		out = append(out, <-ch)
	}
	return out
}

// Spin starts goroutines that write only their own locals.
func Spin(items []int) {
	for _, v := range items {
		go func() {
			x := v
			x++ // want-not: concurrency
			_ = x
		}()
	}
}

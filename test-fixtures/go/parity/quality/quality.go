package quality // want: unreferenced-module, file-documentation

import (
	"errors"
	"fmt"
	"os"
	"sync"
)

// ErrEmpty is returned for empty input.
var ErrEmpty = errors.New("empty")

// Load reads a file and ignores the error.
func Load(path string) []byte {
	data, _ := os.ReadFile(path)
	return data
}

// Counter is incremented from many goroutines.
type Counter struct {
	mu sync.Mutex
	n  int
}

// IncrementAll starts one goroutine per item, each writing shared state.
func IncrementAll(items []int) int {
	total := 0
	var wg sync.WaitGroup
	for range items {
		wg.Add(1)
		go func() {
			defer wg.Done()
			total++
		}()
	}
	wg.Wait()
	return total
}

// Send blocks forever: nothing receives from an unbuffered channel.
func Send() { // want: channel-deadlock
	ch := make(chan int)
	ch <- 1
	fmt.Println(<-ch)
}

// Greeting repeats the same literal.
func Greeting(name string) string {
	if name == "" {
		return "hello, welcome to the service" // want: duplicate-string-literal
	}
	fmt.Println("hello, welcome to the service")
	return "hello, welcome to the service" + name
}

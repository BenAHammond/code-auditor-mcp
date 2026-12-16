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
			total++ // want: concurrency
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

// LoadAll wraps each failure with the same context: a format template, not a
// duplicated value.
func LoadAll(paths []string) error {
	for _, p := range paths {
		if _, err := os.Stat(p); err != nil {
			return fmt.Errorf("load widget config: %w", err) // want-not: duplicate-string-literal
		}
		if _, err := os.ReadFile(p); err != nil {
			return fmt.Errorf("load widget config: %w", err)
		}
		if err := os.Chmod(p, 0o600); err != nil {
			return fmt.Errorf("load widget config: %w", err)
		}
	}
	return nil
}

// Review moves an item through the same status text three times.
func Review(state string) string {
	if state == "awaiting manual review" { // want: duplicate-string-literal
		return "approved"
	}
	if state == "" {
		state = "awaiting manual review"
	}
	fmt.Println("status:", "awaiting manual review")
	return state
}

// Clock repeats a SQL default expression whose %s is strftime's, not printf's.
func Clock() []string {
	return []string{
		"(strftime('%s', 'now'))", // want: duplicate-string-literal
		"(strftime('%s', 'now'))",
		"(strftime('%s', 'now'))",
	}
}

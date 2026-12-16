// Package style holds the import, error and goroutine shapes the Go rules judge.
package style

import (
	"errors"
	"example.com/parity/internal/pgx"
	"fmt" // want: import-organization
	"os"
	"strconv"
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

// Fire starts a goroutine and forgets it: it shares nothing, so nothing races.
func Fire(path string) { // want-not: concurrency
	go os.Remove(path)
}

// eachLine calls fn for every line of a file.
func eachLine(path string, fn func(string) error) error {
	data, err := os.ReadFile(path)
	if err != nil {
		return err
	}
	for _, line := range Split(string(data), "\n") {
		if err := fn(line); err != nil {
			return err
		}
	}
	return nil
}

// CountLines checks the closure's own error inside it and the outer one after.
func CountLines(path string) (int, error) { // want-not: error-handling
	n := 0
	err := eachLine(path, func(line string) error {
		if _, err := strconv.Atoi(line); err != nil {
			return err
		}
		n++
		return nil
	})
	return n, err
}

// Retry overwrites the error only on one branch; the first value is still read.
func Retry(path string, again bool) error { // want-not: error-handling
	_, err := os.Stat(path)
	if again {
		_, err = os.Stat(path + ".bak")
	}
	if err != nil {
		return fmt.Errorf("stat: %s", err.Error())
	}
	return nil
}

// Wrap reads the old error on the right-hand side of its overwrite.
func Wrap(path string) error { // want-not: error-handling
	err := os.Remove(path)
	err = errors.Join(err, os.Remove(path+".tmp"))
	return err
}

// Spawn drops an error inside a closure: the closure is reported by its Go name.
func Spawn(path string) func() {
	return func() { // want: error-handling
		_, err := os.Stat(path)
		_, err = os.Stat(path + ".bak")
		_ = err
	}
}

// Pick sets the error on exactly one case, then checks it after the switch.
func Pick(kind, path string) (int, error) { // want-not: error-handling
	var n int
	var err error
	switch kind {
	case "size":
		n, err = strconv.Atoi(path)
	case "mode":
		n, err = strconv.Atoi(path + "0")
	default:
		return 0, nil
	}
	if err != nil {
		return 0, err
	}
	return n, nil
}

// Clean wraps its named result in a deferred closure that captures it.
func Clean(path string) (err error) {
	defer func() { // want-not: error-handling
		if err != nil {
			err = fmt.Errorf("clean %s: %w", path, err)
		}
	}()
	return os.Remove(path)
}

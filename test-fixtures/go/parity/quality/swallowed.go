package quality

import (
	"bytes"
	"crypto/rand"
	"encoding/hex"
	"fmt"
	"strconv"
	"strings"
)

// PortOr parses a port, falling back to a default on a bad value; the
// discarded error is still the defect (the bad value goes unreported).
func PortOr(s string, def int) int {
	n, _ := strconv.Atoi(s) // want: error-handling
	if n == 0 {
		return def
	}
	return n
}

// Render writes into a buffer, which cannot fail.
func Render(name string) string {
	var buf bytes.Buffer
	_, _ = fmt.Fprintf(&buf, "hello %s", name) // want-not: error-handling
	b := &strings.Builder{}
	_, _ = fmt.Fprintln(b, name) // want-not: error-handling
	return buf.String() + b.String()
}

type sink interface{ Write(p []byte) (int, error) }

// Emit writes through an interface whose concrete type is unknown here.
func Emit(w sink, p []byte) {
	_, _ = w.Write(p) // want-not: error-handling
}

func parseLevel(s string) (int, error) {
	if s == "" {
		return 0, fmt.Errorf("empty level")
	}
	return len(s), nil
}

// Level drops a same-package function's error.
func Level(s string) int {
	n, _ := parseLevel(s) // want: error-handling
	return n
}

// Limit parses a limit; the author reviewed and suppressed the discard.
func Limit(q string) int {
	n, _ := strconv.Atoi(q) //nolint:errcheck // bad input falls through to the default below // want-not: error-handling
	//nolint:errcheck // same, on its own line
	m, _ := strconv.Atoi(q + "0") // want-not: error-handling
	if n <= 0 {
		return m
	}
	return n
}

// Token reads random bytes; crypto/rand.Read never returns an error.
func Token() string {
	b := make([]byte, 16)
	_, _ = rand.Read(b) // want-not: error-handling
	return hex.EncodeToString(b)
}

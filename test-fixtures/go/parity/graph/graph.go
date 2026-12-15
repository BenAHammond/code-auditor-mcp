// Package graph holds call-graph shapes: a cycle, an orphan, and a hub.
package graph

// Even reports whether n is even, by mutual recursion with odd.
func Even(n int) bool {
	if n == 0 {
		return true
	}
	return odd(n - 1)
}

func odd(n int) bool {
	if n == 0 {
		return false
	}
	return Even(n - 1)
}

// neverCalled is unexported and nothing calls it.
func neverCalled() int { return 42 } // want: orphaned-nodes

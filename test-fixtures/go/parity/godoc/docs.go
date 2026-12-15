// Package godoc holds documented and undocumented exported Go symbols.
package godoc

func Undocumented(n int) int {
	return n + 1
}

// Documented adds one to n.
func Documented(n int) int {
	return n + unexportedTiny()
}

func unexportedTiny() int { return 1 }

type Bare struct{ n int }

func (b *Bare) Run() int {
	return b.n
}

// Described is a documented struct.
type Described struct{ n int }

// Run returns the stored value.
func (d *Described) Run() int {
	return d.n
}

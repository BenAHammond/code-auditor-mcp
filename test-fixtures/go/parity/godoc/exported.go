package godoc

type Store interface{ Get() int } // want: class-documentation

type Mode int // want: class-documentation

// Op names an operation.
type Op string // want-not: class-documentation

// A Widget holds parts; a leading article is allowed.
type Widget struct{ parts int } // want-not: class-documentation

// holds gadgets, but does not start with the name.
type Gadget struct{ n int } // want: class-documentation

type (
	// Kind is a kind, documented on its own spec.
	Kind int // want-not: class-documentation
)

// returns the user
func Lookup() int { return 1 } // want: function-documentation

// Find returns the user.
func Find() int { return 1 } // want-not: function-documentation

// stops it.
func (w *Widget) Halt() int { return w.parts } // want: method-documentation

// Count returns the number of parts.
func (w *Widget) Count() int { return w.parts } // want-not: method-documentation

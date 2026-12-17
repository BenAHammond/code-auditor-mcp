package godoc

import "errors"

var ErrNotFound = errors.New("not found") // want: value-documentation

// ErrClosed is returned once the store is closed.
var ErrClosed = errors.New("closed") // want-not: value-documentation

// Limits bound requests.
const (
	Max = 10 // want-not: value-documentation
	Min = 1  // want-not: value-documentation
)

const (
	Low  = 1 // want: value-documentation
	High = 9 // want-not: value-documentation
)

// the default page size.
const PageSize = 50 // want: value-documentation

var internalOnly = 3 // want-not: value-documentation

func use() int { return internalOnly }

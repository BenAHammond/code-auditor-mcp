package godoc

// hidden is unexported; its methods are not public API, wherever they live.
type hidden struct{ n int }

// Level is an exported non-struct type.
type Level int

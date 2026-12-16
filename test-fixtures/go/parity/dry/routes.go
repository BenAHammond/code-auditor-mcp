package dry

// Mux registers handlers by method and path.
type Mux interface {
	Handle(method, path string, h func())
}

// Routes registers one route path under three methods.
func Routes(m Mux, get, put, del func()) {
	m.Handle("GET", "/api/v1/items/{id}", get) // want-not: duplicate-string-literal
	m.Handle("PUT", "/api/v1/items/{id}", put)
	m.Handle("DELETE", "/api/v1/items/{id}", del)
}

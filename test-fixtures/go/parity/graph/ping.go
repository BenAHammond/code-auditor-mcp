package graph

// Ping bounces to Pong in another file of the same package.
func Ping(n int) int { // want: circular-dependency
	if n <= 0 {
		return 0
	}
	return Pong(n - 1)
}

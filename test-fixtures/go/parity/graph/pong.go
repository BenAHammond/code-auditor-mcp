package graph

// Pong bounces back to Ping.
func Pong(n int) int {
	if n <= 0 {
		return 1
	}
	return Ping(n - 1)
}

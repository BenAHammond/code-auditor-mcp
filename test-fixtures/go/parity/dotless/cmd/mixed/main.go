// Command mixed imports a local package ahead of the standard library.
package main

import (
	"platform-tools/internal/greet"

	"fmt" // want: import-organization
)

func main() { fmt.Println(greet.Hello("again")) }

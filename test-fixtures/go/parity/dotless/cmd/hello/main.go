// Command hello prints a greeting. Its module path (platform-tools) has no dot,
// so its own packages are local imports, not the standard library.
package main

import (
	"fmt"
	"os"

	"golang.org/x/text/cases"

	"platform-tools/internal/greet" // want-not: import-organization
)

func main() {
	_ = cases.Title
	fmt.Fprintln(os.Stdout, greet.Hello("world"))
}

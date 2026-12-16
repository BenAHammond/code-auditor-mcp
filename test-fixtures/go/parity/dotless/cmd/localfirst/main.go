// Command localfirst groups its own packages ahead of third-party ones: a team
// choice goimports leaves alone.
package main

import (
	"fmt"

	"platform-tools/internal/greet"

	"golang.org/x/text/cases" // want-not: import-organization
)

func main() { fmt.Println(cases.Title, greet.Hello("local")) }

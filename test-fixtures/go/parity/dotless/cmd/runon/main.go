// Command runon runs the standard library straight into a third-party import.
package main

import (
	"fmt"
	"golang.org/x/text/cases" // want: import-organization

	"platform-tools/internal/greet"
)

func main() { fmt.Println(cases.Title, greet.Hello("run")) }

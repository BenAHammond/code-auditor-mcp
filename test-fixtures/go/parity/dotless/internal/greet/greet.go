// Package greet builds greetings for the dotless-module fixture.
package greet

import "strings"

// Hello greets a name.
func Hello(name string) string { return "hello " + strings.TrimSpace(name) }

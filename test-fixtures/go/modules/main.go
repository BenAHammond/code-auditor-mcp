// Package main is the app's executable; nothing imports it.
package main

import (
	"fmt"

	"example.com/app/pkg/store"
	"github.com/x/y"
)

// Version is exported from package main, which no Go file can import.
var Version = "1.0"

func main() {
	fmt.Println(y.Double(store.Open().Count()), Version)
}

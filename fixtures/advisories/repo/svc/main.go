package main

import (
	"fmt"

	"golang.org/x/textx/language"
)

func describe(s string) string {
	t, _ := language.Parse(s)
	return fmt.Sprint(t)
}

func main() {
	fmt.Println(describe("en"))
}

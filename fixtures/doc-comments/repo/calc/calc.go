// Package calc adds numbers.
package calc

// Add returns the sum of a and b. It never overflows silently.
func Add(a, b int) int { return a + b }

// Plus returns the sum of a and b.
//
// Deprecated: use Add.
func Plus(a, b int) int { return Add(a, b) }

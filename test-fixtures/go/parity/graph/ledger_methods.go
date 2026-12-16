package graph

// Add records an amount, rounding it with a helper declared in another file.
func (l *Ledger) Add(n int) { l.total += roundAmount(n) }

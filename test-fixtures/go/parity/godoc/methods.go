package godoc

// Stop is declared apart from its type, as Go allows.
func (b *Bare) Stop() int { return 0 }

func (b *Bare) Pause() int { return 1 } // want: method-documentation; want-not: function-documentation

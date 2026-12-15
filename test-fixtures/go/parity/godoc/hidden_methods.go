package godoc

func (h *hidden) Get() int { return h.n } // want-not: method-documentation

func (l Level) Name() string { return "level" } // want: method-documentation

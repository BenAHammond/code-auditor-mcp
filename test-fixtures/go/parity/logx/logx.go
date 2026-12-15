// Package logx is a small fluent logger.
package logx

// Event is one log line being built.
type Event struct{ msg string }

// Ctx starts an event for a request.
func Ctx(_ any) *Event { return &Event{} }

// Error marks the event as an error.
func (e *Event) Error() *Event { return e }

// Err attaches an error.
func (e *Event) Err(_ error) *Event { return e }

// Msg writes the event.
func (e *Event) Msg(m string) { e.msg = m }

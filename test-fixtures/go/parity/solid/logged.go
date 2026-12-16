package solid

import (
	"context"
	"io"
	"log"
	"log/slog"
)

// Ticket is one support ticket.
type Ticket struct{ ID string }

// TicketRepo reads tickets.
type TicketRepo struct{}

func (r *TicketRepo) fetch(ctx context.Context, id string) (*Ticket, error) {
	return &Ticket{ID: id}, nil
}

// Get reads one ticket, logging a failed lookup.
func (r *TicketRepo) Get(ctx context.Context, id string) (*Ticket, error) { // want-not: solid/single-responsibility
	t, err := r.fetch(ctx, id)
	if err != nil {
		log.Print("ticket lookup failed")
		return nil, err
	}
	return t, nil
}

// Find reads one ticket, logging a failed lookup with structured fields.
func (r *TicketRepo) Find(ctx context.Context, id string) (*Ticket, error) { // want-not: solid/single-responsibility
	t, err := r.fetch(ctx, id)
	if err != nil {
		slog.Error("ticket lookup failed", "id", id)
		return nil, err
	}
	return t, nil
}

// TicketView draws a ticket.
type TicketView interface {
	Render(w io.Writer, t *Ticket) error
}

// Show reads one ticket and renders it.
func (r *TicketRepo) Show(ctx context.Context, w io.Writer, view TicketView, id string) error { // want: solid/single-responsibility
	t, err := r.fetch(ctx, id)
	if err != nil {
		return err
	}
	return view.Render(w, t)
}

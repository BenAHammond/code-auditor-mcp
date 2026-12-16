package solid

import "context"

// Notify takes a context and six inputs: the context is ambient scope.
func Notify(ctx context.Context, to, cc, subject, body, footer string, urgent bool) error { // want-not: parameter-count
	_ = ctx
	_, _, _, _, _, _ = to, cc, subject, body, footer, urgent
	return nil
}

// Broadcast takes a context and seven inputs.
func Broadcast(ctx context.Context, to, cc, bcc, subject, body, footer string, urgent bool) error { // want: parameter-count
	_ = ctx
	_, _, _, _, _, _, _ = to, cc, bcc, subject, body, footer, urgent
	return nil
}

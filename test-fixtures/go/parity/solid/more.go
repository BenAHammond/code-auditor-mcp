// Package solid: the Go-only SOLID constructs and a mixed-concern function.
package solid

import "errors"

// Wide has 16 fields, over the 15-field default.
type Wide struct {
	F0  int
	F1  int
	F2  int
	F3  int
	F4  int
	F5  int
	F6  int
	F7  int
	F8  int
	F9  int
	F10 int
	F11 int
	F12 int
	F13 int
	F14 int
	F15 int
}

// MustGet panics instead of returning an error.
func (w *Wide) MustGet() int {
	if w.F0 < 0 {
		panic("negative")
	}
	return w.F0
}

// Pick has a 9-case switch, over the 8-case default.
func Pick(n int) string {
	switch n {
	case 0:
		return "0"
	case 1:
		return "1"
	case 2:
		return "2"
	case 3:
		return "3"
	case 4:
		return "4"
	case 5:
		return "5"
	case 6:
		return "6"
	case 7:
		return "7"
	default:
		return ""
	}
}

// Kitchen has 7 parameters, 3 results and complexity over 20.
func Kitchen(a, b, c, d, e, f, g int) (int, int, error) {
	if a == 0 {
		return b, c, nil
	}
	if a == 1 {
		return b, c, nil
	}
	if a == 2 {
		return b, c, nil
	}
	if a == 3 {
		return b, c, nil
	}
	if a == 4 {
		return b, c, nil
	}
	if a == 5 {
		return b, c, nil
	}
	if a == 6 {
		return b, c, nil
	}
	if a == 7 {
		return b, c, nil
	}
	if a == 8 {
		return b, c, nil
	}
	if a == 9 {
		return b, c, nil
	}
	if a == 10 {
		return b, c, nil
	}
	if a == 11 {
		return b, c, nil
	}
	if a == 12 {
		return b, c, nil
	}
	if a == 13 {
		return b, c, nil
	}
	if a == 14 {
		return b, c, nil
	}
	if a == 15 {
		return b, c, nil
	}
	if a == 16 {
		return b, c, nil
	}
	if a == 17 {
		return b, c, nil
	}
	if a == 18 {
		return b, c, nil
	}
	if a == 19 {
		return b, c, nil
	}
	if a == 20 {
		return b, c, nil
	}
	return d + e, f + g, errors.New("none")
}

// DB runs queries.
type DB struct{}

// Query runs one query.
func (DB) Query(q string) error { return nil }

// Mailer sends mail.
type Mailer struct{}

// SendEmail sends one message.
func (Mailer) SendEmail(to string) error { return nil }

// SaveAndNotify mixes data access with messaging.
func SaveAndNotify(db DB, m Mailer) error {
	if err := db.Query("insert"); err != nil {
		return err
	}
	return m.SendEmail("ops")
}

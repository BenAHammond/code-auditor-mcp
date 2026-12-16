// Package dry holds copied Go code for the duplication rules.
package dry

import (
	"errors"
	"strings"

	"example.com/parity/logx"
)

// Config is a connection's settings.
type Config struct{ Host, Port, User, Password, Name string }

// Primary is the main database's settings.
func Primary() Config {
	cfg := Config{Host: "db1", Port: "5432", User: "app", Password: "", Name: "main"}
	return cfg
}

// Replica copies Primary's shape field for field.
func Replica() Config {
	cfg := Config{Host: "db2", Port: "5432", User: "app", Password: "", Name: "main"} // want: dry/similar-expression
	return cfg
}

// NormalizeEmail cleans an address before it is stored.
func NormalizeEmail(raw string) (string, error) {
	value := strings.TrimSpace(raw)
	if value == "" {
		return "", errors.New("empty value")
	}
	value = strings.ToLower(value)
	if strings.Contains(value, " ") {
		return "", errors.New("contains a space")
	}
	if len(value) > 254 {
		return "", errors.New("too long")
	}
	if strings.HasPrefix(value, ".") {
		return "", errors.New("leading dot")
	}
	if strings.HasSuffix(value, ".") {
		return "", errors.New("trailing dot")
	}
	return value, nil
}

// ParseHeaders reads "key: value" lines.
func ParseHeaders(lines []string) map[string]string {
	out := map[string]string{}
	for _, line := range lines { // want-not: dry/duplicate
		line = strings.TrimSpace(line)
		if line == "" {
			continue
		}
		if strings.HasPrefix(line, "#") {
			continue
		}
		key, value, found := strings.Cut(line, ":")
		if !found {
			continue
		}
		key = strings.ToLower(strings.TrimSpace(key))
		value = strings.TrimSpace(value)
		if key == "" {
			continue
		}
		out[key] = value
	}
	return out
}

// ParseTrailers pastes ParseHeaders' loop.
func ParseTrailers(lines []string, out map[string]string) {
	for _, line := range lines { // want: dry/duplicate
		line = strings.TrimSpace(line)
		if line == "" {
			continue
		}
		if strings.HasPrefix(line, "#") {
			continue
		}
		key, value, found := strings.Cut(line, ":")
		if !found {
			continue
		}
		key = strings.ToLower(strings.TrimSpace(key))
		value = strings.TrimSpace(value)
		if key == "" {
			continue
		}
		out[key] = value
	}
}

// CleanSlug has NormalizeEmail's structure with every name and message changed.
func CleanSlug(input string) (string, error) { // want: dry/structural-similarity
	slug := strings.TrimSpace(input)
	if slug == "" {
		return "", errors.New("slug is required")
	}
	slug = strings.ToUpper(slug)
	if strings.Contains(slug, "/") {
		return "", errors.New("slug has a slash")
	}
	if len(slug) > 64 {
		return "", errors.New("slug over 64")
	}
	if strings.HasPrefix(slug, "-") {
		return "", errors.New("slug starts with a dash")
	}
	if strings.HasSuffix(slug, "-") {
		return "", errors.New("slug ends with a dash")
	}
	return slug, nil
}

// LogLoadFailure reports a failed load through the logging library.
func LogLoadFailure(ctx any, err error) {
	logx.Ctx(ctx).Error().Err(err).Msg("load failed") // want-not: dry/similar-expression
}

// LogSaveFailure reports a failed save through the logging library.
func LogSaveFailure(ctx any, err error) {
	logx.Ctx(ctx).Error().Err(err).Msg("save failed") // want-not: dry/similar-expression
}

// UserRow is a users row.
type UserRow struct {
	Name string `json:"name,omitempty"` // want-not: duplicate-string-literal
}

// TeamRow is a teams row.
type TeamRow struct {
	Name string `json:"name,omitempty"` // want-not: duplicate-string-literal
}

// OrgRow is an orgs row.
type OrgRow struct {
	Name string `json:"name,omitempty"` // want-not: duplicate-string-literal
}

// PlanRow is a plans row.
type PlanRow struct {
	Name string `json:"name,omitempty"` // want-not: duplicate-string-literal
}

// Invoice is a billed amount; a field list, not code.
type Invoice struct {
	ID        string
	Customer  string
	Amount    int64
	Currency  string
	DueDate   string
	IssuedAt  string
	PaidAt    string
	Status    string
	TaxRate   float64
	Discount  int64
	Notes     string
	Reference string
	Terms     string
	Region    string
	Owner     string
}

// Shipment is a parcel in transit; it shares Invoice's shape, not its meaning.
type Shipment struct { // want-not: dry/structural-similarity
	ID          string
	Carrier     string
	Weight      int64
	Origin      string
	Arrival     string
	ShippedAt   string
	DeliveredAt string
	State       string
	Volume      float64
	Insured     int64
	Label       string
	Tracking    string
	Service     string
	Dock        string
	Driver      string
}

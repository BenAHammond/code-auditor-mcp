package data

// TaggedAccount is a row whose struct tags repeat across row types.
type TaggedAccount struct {
	TenantID string `json:"tenant_id" db:"tenant_id"` // want-not: duplicate-string-literal
	Name     string `json:"name"`
}

// TaggedInvoice repeats the tenant tag.
type TaggedInvoice struct {
	TenantID string `json:"tenant_id" db:"tenant_id"` // want-not: duplicate-string-literal
	Total    int    `json:"total"`
}

// TaggedPayment repeats it again.
type TaggedPayment struct {
	TenantID string `json:"tenant_id" db:"tenant_id"` // want-not: duplicate-string-literal
	Amount   int    `json:"amount"`
}

// TaggedRefund repeats it a fourth time.
type TaggedRefund struct {
	TenantID string `json:"tenant_id" db:"tenant_id"` // want-not: duplicate-string-literal
	Reason   string `json:"reason"`
}

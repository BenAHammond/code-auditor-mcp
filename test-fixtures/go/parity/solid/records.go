package solid

// Shipment is a 16-field record: data only, no methods anywhere in the package.
type Shipment struct { // want-not: struct-size
	Field01 string
	Field02 string
	Field03 string
	Field04 string
	Field05 string
	Field06 string
	Field07 string
	Field08 string
	Field09 string
	Field10 string
	Field11 string
	Field12 string
	Field13 string
	Field14 string
	Field15 string
	Field16 string
}

// Engine holds sixteen pieces of state and carries behavior (see engine_run.go).
type Engine struct { // want: struct-size
	Part01 string
	Part02 string
	Part03 string
	Part04 string
	Part05 string
	Part06 string
	Part07 string
	Part08 string
	Part09 string
	Part10 string
	Part11 string
	Part12 string
	Part13 string
	Part14 string
	Part15 string
	Part16 string
}

// Payload is a 17-field wire record with one small method: its size is the
// API body's, set by the tags, not by the type's design.
type Payload struct { // want-not: struct-size
	F01 string `json:"f01"`
	F02 string `json:"f02"`
	F03 string `json:"f03"`
	F04 string `json:"f04"`
	F05 string `json:"f05"`
	F06 string `json:"f06"`
	F07 string `json:"f07"`
	F08 string `json:"f08"`
	F09 string `json:"f09"`
	F10 string `json:"f10"`
	F11 string `json:"f11"`
	F12 string `json:"f12"`
	F13 string `json:"f13"`
	F14 string `json:"f14"`
	F15 string `json:"f15"`
	F16 string `json:"f16"`
	F17 string `json:"f17"`
}

// Validate reports whether the payload names itself.
func (p Payload) Validate() bool { return p.F01 != "" }

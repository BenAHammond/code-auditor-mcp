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

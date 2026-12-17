package conv

import "errors"

// ErrShort is a too-short input.
var ErrShort = errors.New("short")

// decode parses a value.
func decode(b []byte) (int, error) {
	if len(b) == 0 {
		return 0, ErrShort
	}
	return int(b[0]), nil
}

// ReadA treats a short input as zero.
func ReadA(b []byte) (int, error) {
	v, err := decode(b)
	if errors.Is(err, ErrShort) {
		return 0, nil
	}
	return v, err
}

// ReadB treats a short input as zero.
func ReadB(b []byte) (int, error) {
	v, err := decode(b)
	if errors.Is(err, ErrShort) {
		return 0, nil
	}
	return v, err
}

// ReadC treats a short input as zero.
func ReadC(b []byte) (int, error) {
	v, err := decode(b)
	if errors.Is(err, ErrShort) {
		return 0, nil
	}
	return v, err
}

// ReadD treats a short input as zero.
func ReadD(b []byte) (int, error) {
	v, err := decode(b)
	if errors.Is(err, ErrShort) {
		return 0, nil
	}
	return v, err
}

// ReadE treats a short input as zero.
func ReadE(b []byte) (int, error) {
	v, err := decode(b)
	if errors.Is(err, ErrShort) {
		return 0, nil
	}
	return v, err
}

// ReadRaw passes a short input's error on: checking it is the caller's choice.
func ReadRaw(b []byte) (int, error) { // want-not: conventions/usage-pair
	return decode(b)
}

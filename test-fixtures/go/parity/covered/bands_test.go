package covered

import "testing"

func TestGrade(t *testing.T) {
	if Grade(1) != "grade-1" {
		t.Fatal("grade 1")
	}
}

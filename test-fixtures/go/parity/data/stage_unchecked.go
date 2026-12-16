package data

// Rename points the store at another stage, unchecked.
func (s *RenamableStage) Rename(stage string) { s.stage = stage }

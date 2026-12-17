package solid

// Journal has exactly 20 methods across three files: at the limit, not over it.
type Journal struct{} // want-not: solid/class-size

func (x *Journal) step1() int { return 1 }

func (x *Journal) step2() int { return 2 }

func (x *Journal) step3() int { return 3 }

func (x *Journal) step4() int { return 4 }

func (x *Journal) step5() int { return 5 }

func (x *Journal) step6() int { return 6 }

func (x *Journal) step7() int { return 7 }

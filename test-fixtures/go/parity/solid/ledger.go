package solid

// Ledger has 21 methods: 7 here, 14 in sibling files.
type Ledger struct{} // want: solid/class-size

func (x *Ledger) step1() int { return 1 }

func (x *Ledger) step2() int { return 2 }

func (x *Ledger) step3() int { return 3 }

func (x *Ledger) step4() int { return 4 }

func (x *Ledger) step5() int { return 5 }

func (x *Ledger) step6() int { return 6 }

func (x *Ledger) step7() int { return 7 }

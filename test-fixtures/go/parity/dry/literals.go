package dry

// Endpoint names a remote service.
type Endpoint struct{ Host, Port, User, Password, Name string }

// Account is a login, with the same field names as Config but another type.
type Account struct{ Host, Port, User, Password, Name string }

// Remote builds an Endpoint.
func Remote() Endpoint {
	cfg := Endpoint{Host: "db1", Port: "5432", User: "app", Password: "", Name: "main"}
	return cfg
}

// Backup builds an Account with Remote's values: a different type, so nothing to share.
func Backup() Account {
	cfg := Account{Host: "db1", Port: "5432", User: "app", Password: "", Name: "main"} // want-not: dry/similar-expression
	return cfg
}

// Login builds two Accounts that share the type and none of the values.
func Login(host, port string) (Account, Account) {
	acct := Account{Host: host, Port: port, User: "reader", Password: "r", Name: "reports"}
	_ = acct
	acct = Account{Host: "localhost", Port: "6543", User: "writer", Password: "w", Name: "ledger"} // want-not: dry/similar-expression
	return acct, acct
}

// Settings builds untyped maps; repeated keys are the shared shape.
func Settings() (map[string]string, map[string]string) {
	opts := map[string]string{"host": "a", "port": "1", "user": "u", "name": "n"}
	first := opts
	opts = map[string]string{"host": "b", "port": "2", "user": "v", "name": "m"} // want: dry/similar-expression
	return first, opts
}

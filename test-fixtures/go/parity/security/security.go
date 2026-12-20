// Package security holds the shapes the security and secret rules must judge.
package security

import (
	"html/template"
	"os/exec"
)

// A random password assigned to a credential name.
const dbPassword = "Rk4v9QzL2xT7mWp3" // want: hardcoded-secret

// AWS's documented example key ID: a real credential format, but published as
// an example, so it is not a secret.
const awsKeyID = "AKIAIOSFODNN7EXAMPLE" // want-not: hardcoded-secret

const dsn = "postgres://admin:s3cret@db.internal:5432/app" // want: hardcoded-connection

// Run runs a user-chosen script through a shell.
func Run(script string) error {
	return exec.Command("sh", "-c", script).Run() // want: command-injection-risk
}

// RunTool runs a fixed program with separate arguments: no shell.
func RunTool(path string) error {
	return exec.Command("gofmt", "-l", path).Run() // want-not: command-injection-risk
}

// Render marks a caller's string as trusted HTML.
func Render(bio string) template.HTML {
	return template.HTML(bio) // want: unescaped-html-interpolation
}

// Banner marks constant markup as trusted HTML.
func Banner() template.HTML {
	return template.HTML("<b>maintenance tonight</b>") // want-not: unescaped-html-interpolation
}

// Connect returns the connection string.
func Connect() string { return dsn }

// Key returns the key.
func Key() string { return awsKeyID }

// Password returns the password.
func Password() string { return dbPassword }

const gitBin = "git"

// Status runs a program named by a package constant, with no shell.
func Status() error {
	return exec.Command(gitBin, "status", "--porcelain").Run() // want-not: command-injection-risk
}

// Extract runs a login shell (-lc) on a script built from a caller value.
func Extract(path string) error {
	return exec.Command("bash", "-lc", "tar xf "+path).Run() // want: command-injection-risk
}

// Cleanup runs a shell script assembled only from constants.
func Cleanup() error {
	return exec.Command("sh", "-ec", "rm -rf "+"/tmp/cache").Run() // want-not: command-injection-risk
}

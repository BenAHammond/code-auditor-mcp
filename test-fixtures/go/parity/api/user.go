// Package api holds the wire types the TypeScript client mirrors.
package api

// User is the user resource as the API serves it.
type User struct {
	ID    string `json:"id"`
	Email string `json:"email"`
	Age   int    `json:"age"`
	Admin bool   `json:"admin"`
}

// CreateUserRequest is the body the API decodes to create a user.
type CreateUserRequest struct {
	Email string  `json:"email"`
	Role  string  `json:"role"`
	Note  *string `json:"note"`
}

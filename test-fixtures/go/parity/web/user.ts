/** The user resource as the client reads it (mirrors api.User). It leaves out
 *  `admin`, which a reader may: TS cannot read an undeclared field. */
export interface User { // want: schema-field-mismatch, extra-field
  id: string;
  email: string;
  age: string;
  nickname: string;
}

/** The body the client sends to create a user: it never sets `role`, which
 *  the API requires, so the server sees an empty role. */
export interface CreateUserRequest { // want: missing-field
  email: string;
  note?: string;
}

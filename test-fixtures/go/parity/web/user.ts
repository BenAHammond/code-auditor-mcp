/** The user resource as the client reads it (mirrors api.User). */
export interface User { // want: schema-field-mismatch, missing-field, extra-field
  id: string;
  email: string;
  age: string;
  nickname: string;
}

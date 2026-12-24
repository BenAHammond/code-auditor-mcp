/**
 * Where a JSON schema finding points: at the token it judges, read from the
 * JSON adapter's positioned tree — the value for a wrong value, the object for
 * a missing field, the key for an unexpected one — not line 1, column 1.
 */
import type { CaseSamples } from './types.js';

const SERVER_SCHEMA = `{
  "$schema": "http://json-schema.org/draft-07/schema#",
  "type": "object",
  "properties": {
    "name": { "type": "string" },
    "host": { "type": "string" },
    "port": { "type": "number" }
  }
}
`;

const DB_SCHEMA = `{
  "$schema": "http://json-schema.org/draft-07/schema#",
  "type": "object",
  "properties": {
    "db": {
      "type": "object",
      "required": ["host", "port"],
      "properties": { "host": { "type": "string" }, "port": { "type": "number" } }
    }
  }
}
`;

const CLOSED_SCHEMA = `{
  "$schema": "http://json-schema.org/draft-07/schema#",
  "type": "object",
  "additionalProperties": false,
  "properties": { "name": { "type": "string" } }
}
`;

/** JSON schema findings, each anchored where the offending token is written. */
export const JSON_PLACEMENT_CASES: CaseSamples = {
  'type-mismatch': {
    invalid: [{
      name: 'a wrong-typed value is located at the value',
      path: 'placed-server.data.json',
      code: '{\n  "name": "api",\n  "host": "x",\n  "port": "8080"\n}\n',
      files: { 'placed-server.schema.json': SERVER_SCHEMA },
      count: 1, at: { line: 4, column: 11 },
    }],
  },
  'missing-required-field': {
    invalid: [{
      name: 'a missing field is located at the object that lacks it',
      path: 'placed-db.data.json',
      code: '{\n  "db": {\n    "host": "x"\n  }\n}\n',
      files: { 'placed-db.schema.json': DB_SCHEMA },
      count: 1, at: { line: 2, column: 9 },
    }],
  },
  'unexpected-property': {
    invalid: [{
      name: 'an unexpected property is located at its key',
      path: 'placed-closed.data.json',
      code: '{\n  "name": "api",\n  "nmae": "typo"\n}\n',
      files: { 'placed-closed.schema.json': CLOSED_SCHEMA },
      count: 1, at: { line: 3, column: 3 },
    }],
  },
  'invalid-range': {
    invalid: [{
      name: 'an impossible range in a schema is located at its minimum',
      path: 'placed-range.schema.json',
      code: '{\n  "$schema": "http://json-schema.org/draft-07/schema#",\n  "type": "object",\n  "properties": {\n    "age": {\n      "type": "integer",\n      "minimum": 200,\n      "maximum": 100\n    }\n  }\n}\n',
      count: 1, at: { line: 7, column: 18 },
    }],
  },
};

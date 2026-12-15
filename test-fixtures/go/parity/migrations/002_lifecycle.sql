-- Lifecycle tables for the Go parity fixture.
CREATE TABLE events (
  id INTEGER PRIMARY KEY,
  org_id TEXT NOT NULL,
  kind TEXT NOT NULL
);

CREATE TABLE ledger (
  id INTEGER PRIMARY KEY,
  org_id TEXT NOT NULL,
  amount INTEGER NOT NULL
);

CREATE TABLE "UserSessions" (
  id INTEGER PRIMARY KEY,
  org_id TEXT NOT NULL
);

CREATE TABLE legacy_audit (
  id INTEGER PRIMARY KEY,
  org_id TEXT NOT NULL
);

CREATE TABLE widgets (
  id SERIAL PRIMARY KEY,
  name TEXT NOT NULL
);

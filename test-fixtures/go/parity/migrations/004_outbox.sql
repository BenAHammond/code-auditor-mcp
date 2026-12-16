CREATE TABLE outbox (
  id UUID PRIMARY KEY,
  org_id UUID NOT NULL,
  case_id TEXT NOT NULL,
  state TEXT NOT NULL
);

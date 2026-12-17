CREATE TABLE gizmo_log (
  org_id UUID NOT NULL,
  gizmo_id BIGINT NOT NULL,
  at TIMESTAMPTZ NOT NULL
);

CREATE TABLE gizmo_marks (
  org_id UUID NOT NULL,
  gizmo_id BIGINT NOT NULL,
  at TIMESTAMPTZ NOT NULL
);

CREATE TABLE gadget_log (
  org_id UUID NOT NULL,
  gizmo_id BIGINT NOT NULL,
  note TEXT NOT NULL
);

CREATE TABLE gizmo_queue (
  org_id UUID PRIMARY KEY
);

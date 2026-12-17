CREATE TABLE gizmo_log (
  org_id UUID NOT NULL,
  gizmo_id BIGINT NOT NULL,
  logged_at TIMESTAMPTZ NOT NULL
);

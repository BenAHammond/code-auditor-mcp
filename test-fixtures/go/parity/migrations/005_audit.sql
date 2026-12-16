CREATE TABLE project_audit (
  id BIGSERIAL PRIMARY KEY,
  org_id UUID NOT NULL,
  project_id UUID NOT NULL
);

CREATE TABLE project_tallies (
  org_id UUID PRIMARY KEY,
  n BIGINT NOT NULL
);

CREATE FUNCTION log_project() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.archived THEN
    RAISE NOTICE 'skip update of archived project';
    RETURN NEW;
  END IF;
  INSERT INTO project_audit (org_id, project_id) VALUES (NEW.org_id, NEW.id);
  RETURN NEW;
END;
$$;

CREATE TRIGGER project_audit_log AFTER INSERT ON projects FOR EACH ROW EXECUTE FUNCTION log_project();

CREATE TABLE project_links (
  project_id UUID NOT NULL REFERENCES projects (id),
  url TEXT NOT NULL
);

CREATE TABLE access_project_outbox (
  channel_key CHAR(64) NOT NULL,
  tenant_id INT NOT NULL,
  project_id INT NOT NULL,
  version INT NOT NULL,
  name VARCHAR(80) NOT NULL,
  queued_at TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  PRIMARY KEY (channel_key, tenant_id, project_id, version)
);
CREATE INDEX access_project_outbox_pending
  ON access_project_outbox (channel_key, queued_at, tenant_id, project_id, version);

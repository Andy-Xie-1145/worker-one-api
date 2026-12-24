-- Explicit opt-in for one channel/model pair. No channel is enabled by this migration.
CREATE TABLE model_probes (
  channel_id INTEGER NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
  model TEXT NOT NULL,
  enabled INTEGER NOT NULL CHECK (enabled IN (0,1)),
  config_json TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  target_signature TEXT NOT NULL DEFAULT '',
  next_run_at INTEGER NOT NULL DEFAULT 0,
  last_started_at INTEGER NOT NULL DEFAULT 0,
  run_token TEXT,
  last_result_json TEXT,
  failure_streak INTEGER NOT NULL DEFAULT 0,
  evidence_version TEXT,
  incident_id TEXT,
  mail_state TEXT,
  mail_first_at INTEGER NOT NULL DEFAULT 0,
  mail_next_at INTEGER NOT NULL DEFAULT 0,
  mail_payload TEXT,
  PRIMARY KEY (channel_id, model)
);
CREATE INDEX model_probes_due ON model_probes (next_run_at, channel_id, model) WHERE enabled = 1;
CREATE INDEX model_probes_mail_due ON model_probes (mail_next_at) WHERE enabled = 1 AND mail_state = 'pending';

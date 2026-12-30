ALTER TABLE model_probes ADD COLUMN blocked_until INTEGER NOT NULL DEFAULT 0;

-- Keep at most one event per channel/model/transport. A sent webhook alert is
-- also the receipt that authorizes its recovery. Never copy credentials or samples.
CREATE TABLE probe_notifications (
  channel_id INTEGER NOT NULL,
  model TEXT NOT NULL,
  transport TEXT NOT NULL CHECK (transport IN ('email','webhook')),
  phase TEXT NOT NULL CHECK (phase IN ('suspected','recovered')),
  incident_id TEXT NOT NULL,
  checked_at INTEGER NOT NULL,
  reason TEXT,
  primary_probability REAL,
  next_at INTEGER NOT NULL,
  sent INTEGER NOT NULL DEFAULT 0,
  payload TEXT,
  PRIMARY KEY(channel_id, model, transport),
  FOREIGN KEY(channel_id, model) REFERENCES model_probes(channel_id, model) ON DELETE CASCADE
);
CREATE INDEX probe_notifications_due ON probe_notifications(transport, next_at) WHERE sent = 0;

-- Disable, edited drafts or changed targets are resets,
-- not recoveries. Cancel outstanding deliveries and forget old receipts.
CREATE TRIGGER probe_notifications_reset AFTER UPDATE ON model_probes
WHEN NEW.enabled = 0 OR NEW.version != OLD.version OR NEW.config_json != OLD.config_json
  OR NEW.target_signature != OLD.target_signature
  OR (OLD.incident_id IS NOT NULL AND NEW.incident_id IS NULL AND json_extract(NEW.last_result_json, '$.status') IS NOT 'pass')
BEGIN
  DELETE FROM probe_notifications WHERE channel_id = NEW.channel_id AND model = NEW.model;
END;

CREATE TRIGGER probe_notifications_open AFTER UPDATE OF incident_id ON model_probes
WHEN NEW.enabled = 1 AND NEW.incident_id IS NOT NULL AND NEW.incident_id IS NOT OLD.incident_id
  AND NEW.version = OLD.version AND NEW.config_json = OLD.config_json AND NEW.target_signature = OLD.target_signature
  AND json_extract(NEW.last_result_json, '$.status') = 'suspected'
BEGIN
  DELETE FROM probe_notifications WHERE channel_id = NEW.channel_id AND model = NEW.model;
  INSERT INTO probe_notifications (channel_id, model, transport, phase, incident_id, checked_at, reason, primary_probability, next_at)
    SELECT NEW.channel_id, NEW.model, 'webhook', 'suspected', NEW.incident_id,
      json_extract(NEW.last_result_json, '$.checked_at'), json_extract(NEW.last_result_json, '$.reason'),
      json_extract(NEW.last_result_json, '$.primary_probability'), json_extract(NEW.last_result_json, '$.checked_at')
    WHERE EXISTS (SELECT 1 FROM json_each(NEW.config_json, '$.actions') WHERE value = 'webhook');
END;

CREATE TRIGGER probe_notifications_close AFTER UPDATE OF incident_id ON model_probes
WHEN NEW.enabled = 1 AND OLD.incident_id IS NOT NULL AND NEW.incident_id IS NULL
  AND NEW.version = OLD.version AND NEW.config_json = OLD.config_json AND NEW.target_signature = OLD.target_signature
  AND json_extract(NEW.last_result_json, '$.status') = 'pass'
BEGIN
  DELETE FROM probe_notifications WHERE channel_id = NEW.channel_id AND model = NEW.model AND sent = 0;
  UPDATE probe_notifications SET phase = 'recovered', sent = 0, payload = NULL,
    checked_at = json_extract(NEW.last_result_json, '$.checked_at'), next_at = json_extract(NEW.last_result_json, '$.checked_at'),
    reason = json_extract(NEW.last_result_json, '$.reason'), primary_probability = json_extract(NEW.last_result_json, '$.primary_probability')
    WHERE channel_id = NEW.channel_id AND model = NEW.model AND incident_id = OLD.incident_id AND transport = 'webhook' AND sent = 1;
  INSERT INTO probe_notifications (channel_id, model, transport, phase, incident_id, checked_at, next_at)
    SELECT NEW.channel_id, NEW.model, 'email', 'recovered', OLD.incident_id,
      json_extract(NEW.last_result_json, '$.checked_at'), json_extract(NEW.last_result_json, '$.checked_at')
    WHERE OLD.mail_state = 'sent' AND EXISTS (SELECT 1 FROM json_each(NEW.config_json, '$.actions') WHERE value = 'email');
END;

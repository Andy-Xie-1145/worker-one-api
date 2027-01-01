-- Optional correlation metadata; historical rows remain unchanged.
ALTER TABLE logs ADD COLUMN request_id TEXT;
ALTER TABLE logs ADD COLUMN trace_protocol TEXT;
ALTER TABLE logs ADD COLUMN trace_attempt INTEGER;
ALTER TABLE logs ADD COLUMN trace_outcome TEXT CHECK (trace_outcome IS NULL OR trace_outcome IN ('gateway_finished', 'stream_failed', 'client_cancelled'));
ALTER TABLE relay_events ADD COLUMN request_id TEXT;
ALTER TABLE relay_events ADD COLUMN trace_protocol TEXT;
ALTER TABLE relay_events ADD COLUMN trace_kind TEXT CHECK (trace_kind IS NULL OR trace_kind IN ('attempt', 'skip', 'terminal', 'stream'));
CREATE INDEX idx_logs_request_id ON logs(request_id) WHERE request_id IS NOT NULL;
CREATE INDEX idx_relay_events_request_id ON relay_events(request_id, attempt) WHERE request_id IS NOT NULL;

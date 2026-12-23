-- The migration runner applies this file transactionally.
ALTER TABLE quotes
  ADD COLUMN read_count bigint NOT NULL DEFAULT 0 CHECK (read_count >= 0);

-- Idempotency keys identify one browser article-page event, not a visitor.
-- Keep keys so a retry of an old event can never increment the counter twice.
CREATE TABLE quote_read_events (
  event_id uuid PRIMARY KEY,
  quote_id uuid NOT NULL REFERENCES quotes(id) ON DELETE CASCADE,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX quote_read_events_quote_created_idx
  ON quote_read_events(quote_id, created_at DESC);

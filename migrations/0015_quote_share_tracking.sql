ALTER TABLE quotes
  ADD COLUMN share_count bigint NOT NULL DEFAULT 0 CHECK (share_count >= 0);

CREATE TABLE quote_share_events (
  event_id uuid PRIMARY KEY,
  quote_id uuid NOT NULL REFERENCES quotes(id) ON DELETE CASCADE,
  platform text NOT NULL CHECK (platform IN ('facebook', 'telegram', 'whatsapp', 'copy_link')),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX quote_share_events_quote_created_idx
  ON quote_share_events(quote_id, created_at DESC);

CREATE TABLE news_reports (
  id text PRIMARY KEY,
  user_id text NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
  quote_id uuid NOT NULL REFERENCES quotes(id) ON DELETE CASCADE,
  reason text NOT NULL CHECK (reason IN (
    'misinformation',
    'misattribution',
    'unreliable_source',
    'fabricated_content',
    'inappropriate_content',
    'other_violation'
  )),
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','reviewed','dismissed')),
  reviewed_by text REFERENCES "user"(id) ON DELETE SET NULL,
  admin_note text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT news_reports_user_quote_unique UNIQUE (user_id, quote_id)
);

CREATE INDEX news_reports_status_created_id_idx ON news_reports(status, created_at DESC, id DESC);
CREATE INDEX news_reports_quote_id_idx ON news_reports(quote_id);
CREATE TRIGGER news_reports_set_updated_at BEFORE UPDATE ON news_reports
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

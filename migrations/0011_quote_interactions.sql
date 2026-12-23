-- News likes support either a signed anonymous browser identity or an account.
-- Saved news posts are account-only. The migration runner wraps this file in a transaction.

CREATE TABLE quote_likes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  quote_id uuid NOT NULL REFERENCES quotes(id) ON DELETE CASCADE,
  user_id text REFERENCES "user"(id) ON DELETE CASCADE,
  anonymous_id uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT quote_likes_one_identity_check CHECK ((user_id IS NOT NULL) <> (anonymous_id IS NOT NULL))
);
CREATE UNIQUE INDEX quote_likes_user_uidx ON quote_likes(quote_id,user_id) WHERE user_id IS NOT NULL;
CREATE UNIQUE INDEX quote_likes_anonymous_uidx ON quote_likes(quote_id,anonymous_id) WHERE anonymous_id IS NOT NULL;
CREATE INDEX quote_likes_quote_id_idx ON quote_likes(quote_id);
CREATE INDEX quote_likes_user_created_idx ON quote_likes(user_id,created_at DESC,quote_id) WHERE user_id IS NOT NULL;

CREATE TABLE quote_saves (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  quote_id uuid NOT NULL REFERENCES quotes(id) ON DELETE CASCADE,
  user_id text NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (user_id,quote_id)
);
CREATE INDEX quote_saves_user_created_idx ON quote_saves(user_id,created_at DESC,quote_id);
CREATE INDEX quote_saves_quote_id_idx ON quote_saves(quote_id);

CREATE TABLE post_comments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  quote_id uuid NOT NULL REFERENCES quotes(id) ON DELETE CASCADE,
  user_id text REFERENCES "user"(id) ON DELETE SET NULL,
  anonymous_id uuid,
  is_anonymized boolean NOT NULL DEFAULT false,
  text text NOT NULL CHECK (length(btrim(text)) BETWEEN 1 AND 2000),
  status text NOT NULL DEFAULT 'visible' CHECK (status IN ('visible','hidden')),
  is_reported boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT post_comments_one_identity CHECK (
    (is_anonymized AND user_id IS NULL AND anonymous_id IS NULL) OR
    (NOT is_anonymized AND ((user_id IS NOT NULL) <> (anonymous_id IS NOT NULL)))
  )
);
CREATE FUNCTION anonymize_post_comments_author() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM set_config('vector.anonymizing_post_comment_author', 'on', true);
  UPDATE post_comments SET user_id=NULL, is_anonymized=true WHERE user_id=OLD.id;
  RETURN OLD;
END;
$$;
CREATE FUNCTION guard_post_comment_anonymization() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' AND NEW.is_anonymized THEN
    RAISE EXCEPTION 'new post comments cannot be anonymized';
  END IF;
  IF TG_OP = 'UPDATE' AND NEW.is_anonymized AND NOT OLD.is_anonymized
     AND current_setting('vector.anonymizing_post_comment_author', true) IS DISTINCT FROM 'on' THEN
    RAISE EXCEPTION 'post comment anonymization is managed by account deletion';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER post_comments_guard_anonymization BEFORE INSERT OR UPDATE ON post_comments
  FOR EACH ROW EXECUTE FUNCTION guard_post_comment_anonymization();
CREATE TRIGGER post_comments_anonymize_author BEFORE DELETE ON "user"
  FOR EACH ROW EXECUTE FUNCTION anonymize_post_comments_author();
CREATE INDEX post_comments_quote_page_idx ON post_comments(quote_id, created_at DESC, id DESC);
CREATE INDEX post_comments_moderation_idx ON post_comments(status, is_reported, created_at DESC);
CREATE TABLE post_comment_loves (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  comment_id uuid NOT NULL REFERENCES post_comments(id) ON DELETE CASCADE,
  user_id text REFERENCES "user"(id) ON DELETE CASCADE,
  anonymous_id uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT post_comment_loves_one_identity CHECK ((user_id IS NOT NULL) <> (anonymous_id IS NOT NULL))
);
CREATE UNIQUE INDEX post_comment_loves_user_uidx ON post_comment_loves(comment_id,user_id) WHERE user_id IS NOT NULL;
CREATE UNIQUE INDEX post_comment_loves_anonymous_uidx ON post_comment_loves(comment_id,anonymous_id) WHERE anonymous_id IS NOT NULL;
CREATE INDEX post_comment_loves_comment_idx ON post_comment_loves(comment_id);

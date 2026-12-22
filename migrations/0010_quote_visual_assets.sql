ALTER TABLE quotes
  ADD COLUMN IF NOT EXISTS article_composite_layout text NOT NULL DEFAULT 'editorial-split'
    CHECK (article_composite_layout IN ('editorial-split','portrait-overlay','dual-frame')),
  ADD COLUMN IF NOT EXISTS feed_thumbnail_image_id uuid REFERENCES images(id) ON DELETE SET NULL;

CREATE TABLE IF NOT EXISTS quote_social_cards (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  quote_id uuid NOT NULL REFERENCES quotes(id) ON DELETE CASCADE,
  image_id uuid REFERENCES images(id) ON DELETE SET NULL,
  template_id text NOT NULL CHECK (template_id IN ('editorial-photograph','signature-design','layered-portrait','feed-thumbnail')),
  template_version integer NOT NULL DEFAULT 1 CHECK (template_version > 0),
  status text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','processing','ready','failed','stale')),
  progress integer NOT NULL DEFAULT 0 CHECK (progress BETWEEN 0 AND 100),
  queue_job_id text,
  width integer,
  height integer,
  source_fingerprint text NOT NULL,
  source_quote text,
  source_speaker_id uuid,
  source_speaker_name text,
  source_speaker_role text,
  source_context_image_id uuid,
  source_speaker_photo_id uuid,
  is_primary boolean NOT NULL DEFAULT false,
  error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (quote_id, template_id, source_fingerprint)
);
CREATE INDEX IF NOT EXISTS quote_social_cards_quote_idx ON quote_social_cards(quote_id, created_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS quote_social_cards_one_primary_idx ON quote_social_cards(quote_id) WHERE is_primary AND status='ready';

-- Existing card_image_id remains the backward-compatible primary card pointer.
CREATE OR REPLACE FUNCTION stale_quote_social_cards() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (OLD.quote_original, OLD.speaker_id, OLD.speaker_role, OLD.speaker_photo_id)
     IS DISTINCT FROM
     (NEW.quote_original, NEW.speaker_id, NEW.speaker_role, NEW.speaker_photo_id) THEN
    UPDATE quote_social_cards SET status='stale', is_primary=false, updated_at=now()
      WHERE quote_id=NEW.id AND template_id <> 'feed-thumbnail' AND status IN ('queued','processing','ready');
  END IF;
  IF (OLD.quote_original, OLD.speaker_id, OLD.speaker_role, OLD.context_image_id, OLD.speaker_photo_id)
     IS DISTINCT FROM
     (NEW.quote_original, NEW.speaker_id, NEW.speaker_role, NEW.context_image_id, NEW.speaker_photo_id) THEN
    IF NEW.card_image_id IS NOT DISTINCT FROM OLD.card_image_id AND EXISTS (
      SELECT 1 FROM quote_social_cards WHERE quote_id=NEW.id AND image_id=OLD.card_image_id
    ) THEN
      NEW.card_image_id := NULL;
    END IF;
  END IF;
  IF OLD.context_image_id IS DISTINCT FROM NEW.context_image_id THEN
    UPDATE quote_social_cards SET status='stale',is_primary=false,updated_at=now()
      WHERE quote_id=NEW.id AND template_id='feed-thumbnail' AND status IN ('queued','processing','ready');
    NEW.feed_thumbnail_image_id := NULL;
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS quotes_stale_social_cards ON quotes;
CREATE TRIGGER quotes_stale_social_cards BEFORE UPDATE ON quotes
  FOR EACH ROW EXECUTE FUNCTION stale_quote_social_cards();
CREATE OR REPLACE FUNCTION stale_speaker_social_cards() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (OLD.name,OLD.role) IS DISTINCT FROM (NEW.name,NEW.role) THEN
    UPDATE quote_social_cards sc SET status='stale',is_primary=false,updated_at=now()
      FROM quotes q WHERE q.id=sc.quote_id AND q.speaker_id=NEW.id AND sc.template_id <> 'feed-thumbnail' AND sc.status IN ('queued','processing','ready');
    UPDATE quotes q SET card_image_id=NULL WHERE q.speaker_id=NEW.id AND EXISTS (
      SELECT 1 FROM quote_social_cards sc WHERE sc.quote_id=q.id AND sc.image_id=q.card_image_id
    );
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS speakers_stale_social_cards ON speakers;
CREATE TRIGGER speakers_stale_social_cards AFTER UPDATE ON speakers
  FOR EACH ROW EXECUTE FUNCTION stale_speaker_social_cards();

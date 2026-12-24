ALTER TABLE quote_social_cards
  ADD COLUMN IF NOT EXISTS source_said_at timestamptz,
  ADD COLUMN IF NOT EXISTS source_said_where text,
  ADD COLUMN IF NOT EXISTS source_verification text,
  ADD COLUMN IF NOT EXISTS source_status text;

-- Pre-0014 rows cannot prove date/place/verification/retraction freshness.
-- Preserve their DB rows and image objects, but remove them from public-ready state.
UPDATE quote_social_cards SET status='stale',is_primary=false,updated_at=now()
  WHERE source_status IS NULL AND status IN ('queued','processing','ready');
-- The legacy pointer has no trustworthy source metadata. Detach pointers only;
-- the associated image rows and R2 objects remain intact for admin recovery.
UPDATE quotes SET card_image_id=NULL,feed_thumbnail_image_id=NULL
  WHERE card_image_id IS NOT NULL OR feed_thumbnail_image_id IS NOT NULL;

CREATE OR REPLACE FUNCTION stale_quote_social_cards() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  card_source_changed boolean;
BEGIN
  card_source_changed := (OLD.quote_original, OLD.speaker_id, OLD.speaker_role, OLD.speaker_photo_id,
                          OLD.context_image_id, OLD.said_at, OLD.said_where, OLD.verification,
                          OLD.status = 'retracted') IS DISTINCT FROM
                         (NEW.quote_original, NEW.speaker_id, NEW.speaker_role, NEW.speaker_photo_id,
                          NEW.context_image_id, NEW.said_at, NEW.said_where, NEW.verification,
                          NEW.status = 'retracted');
  IF card_source_changed THEN
    UPDATE quote_social_cards SET status='stale', is_primary=false, updated_at=now()
      WHERE quote_id=NEW.id
        AND status IN ('queued','processing','ready');
    NEW.card_image_id := NULL;
    NEW.feed_thumbnail_image_id := NULL;
  END IF;

  RETURN NEW;
END $$;

CREATE OR REPLACE FUNCTION stale_speaker_social_cards() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (OLD.name, OLD.role) IS DISTINCT FROM (NEW.name, NEW.role) THEN
    UPDATE quote_social_cards sc SET status='stale',is_primary=false,updated_at=now()
      FROM quotes q WHERE q.id=sc.quote_id AND q.speaker_id=NEW.id
        AND sc.status IN ('queued','processing','ready');
    UPDATE quotes SET card_image_id=NULL,feed_thumbnail_image_id=NULL WHERE speaker_id=NEW.id;
  END IF;
  RETURN NEW;
END $$;

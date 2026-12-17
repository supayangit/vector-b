-- News content is stored in PostgreSQL as quotes. The CREATE TABLE IF NOT
-- EXISTS statements make this migration safe for development databases where
-- these legacy tables were provisioned outside the checked-in migration set.
-- The migration runner wraps this file in a transaction.

CREATE TABLE IF NOT EXISTS speakers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  slug text NOT NULL UNIQUE,
  name text NOT NULL,
  name_bn text,
  role text,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS images (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  r2_key text NOT NULL UNIQUE,
  mime_type text NOT NULL,
  width integer NOT NULL CHECK (width > 0),
  height integer NOT NULL CHECK (height > 0),
  alt_text text NOT NULL DEFAULT '',
  credit text NOT NULL DEFAULT '',
  license text,
  created_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE images ALTER COLUMN alt_text SET DEFAULT '';
ALTER TABLE images ALTER COLUMN credit SET DEFAULT '';

CREATE TABLE IF NOT EXISTS speaker_photos (
  speaker_id uuid NOT NULL REFERENCES speakers(id),
  image_id uuid NOT NULL REFERENCES images(id),
  is_default boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (speaker_id, image_id)
);
ALTER TABLE speaker_photos ALTER COLUMN is_default SET DEFAULT false;
CREATE INDEX IF NOT EXISTS speaker_photos_image_id_idx ON speaker_photos(image_id);
CREATE UNIQUE INDEX IF NOT EXISTS speaker_photos_one_default_uidx
  ON speaker_photos(speaker_id) WHERE is_default;

CREATE TABLE IF NOT EXISTS quotes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  slug text NOT NULL UNIQUE,
  headline text,
  quote_original text,
  original_lang text DEFAULT 'bn',
  quote_translated text,
  context text,
  speaker_id uuid REFERENCES speakers(id),
  speaker_role text,
  category_id text REFERENCES categories(id),
  speaker_photo_id uuid,
  context_image_id uuid UNIQUE REFERENCES images(id),
  context_caption text,
  card_image_id uuid REFERENCES images(id),
  said_at timestamptz,
  said_where text,
  source_url text,
  source_type text CHECK (source_type IS NULL OR source_type IN ('video','audio','statement','social_post','interview','other_outlet')),
  archive_url text,
  verification text NOT NULL DEFAULT 'reported' CHECK (verification IN ('verified','reported','fake')),
  checked_by text,
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','review','published','retracted')),
  is_lead boolean NOT NULL DEFAULT false,
  published_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT quotes_speaker_id_speaker_photo_id_fkey
    FOREIGN KEY (speaker_id, speaker_photo_id) REFERENCES speaker_photos(speaker_id, image_id),
  CONSTRAINT quotes_published_required_fields_check
    CHECK (status <> 'published' OR (source_url IS NOT NULL AND checked_by IS NOT NULL AND published_at IS NOT NULL)),
  CONSTRAINT quotes_lead_not_fake_check CHECK (NOT is_lead OR verification <> 'fake')
);

CREATE TABLE IF NOT EXISTS quote_tags (
  quote_id uuid NOT NULL REFERENCES quotes(id) ON DELETE CASCADE,
  tag_id text NOT NULL REFERENCES tags(id) ON DELETE CASCADE,
  PRIMARY KEY (quote_id, tag_id)
);

-- These fields are required before publishing but nullable for incomplete drafts.
ALTER TABLE quotes ALTER COLUMN headline DROP NOT NULL;
ALTER TABLE quotes ALTER COLUMN quote_original DROP NOT NULL;
ALTER TABLE quotes ALTER COLUMN original_lang DROP NOT NULL;
ALTER TABLE quotes ALTER COLUMN context DROP NOT NULL;
ALTER TABLE quotes ALTER COLUMN speaker_id DROP NOT NULL;
ALTER TABLE quotes ALTER COLUMN category_id DROP NOT NULL;

CREATE TABLE IF NOT EXISTS corrections (
  id integer PRIMARY KEY,
  quote_id uuid NOT NULL REFERENCES quotes(id),
  note text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- Older development copies use an integer correction ID without a default.
-- Add a sequence only when needed, then seed it from current rows.
DO $$
DECLARE
  current_default text;
  identity_generation text;
  current_max bigint;
BEGIN
  SELECT column_default, is_identity INTO current_default, identity_generation
  FROM information_schema.columns
  WHERE table_schema = current_schema() AND table_name = 'corrections' AND column_name = 'id';
  IF current_default IS NULL AND identity_generation <> 'YES' THEN
    CREATE SEQUENCE IF NOT EXISTS corrections_id_seq;
    ALTER TABLE corrections ALTER COLUMN id SET DEFAULT nextval('corrections_id_seq');
    ALTER SEQUENCE corrections_id_seq OWNED BY corrections.id;
    SELECT COALESCE(MAX(id), 0) INTO current_max FROM corrections;
    PERFORM setval('corrections_id_seq', GREATEST(current_max, 1), current_max > 0);
  END IF;
END $$;

-- Retrofit constraints/indexes on the already-provisioned development schema.
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='quotes'::regclass AND conname='quotes_speaker_id_fkey') THEN
    ALTER TABLE quotes ADD CONSTRAINT quotes_speaker_id_fkey FOREIGN KEY (speaker_id) REFERENCES speakers(id);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='quotes'::regclass AND conname='quotes_speaker_id_speaker_photo_id_fkey') THEN
    ALTER TABLE quotes ADD CONSTRAINT quotes_speaker_id_speaker_photo_id_fkey FOREIGN KEY (speaker_id, speaker_photo_id) REFERENCES speaker_photos(speaker_id, image_id);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='quotes'::regclass AND conname='quotes_context_image_id_fkey') THEN
    ALTER TABLE quotes ADD CONSTRAINT quotes_context_image_id_fkey FOREIGN KEY (context_image_id) REFERENCES images(id);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='quotes'::regclass AND conname='quotes_card_image_id_fkey') THEN
    ALTER TABLE quotes ADD CONSTRAINT quotes_card_image_id_fkey FOREIGN KEY (card_image_id) REFERENCES images(id);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='quotes'::regclass AND conname='quotes_category_id_fkey') THEN
    ALTER TABLE quotes ADD CONSTRAINT quotes_category_id_fkey FOREIGN KEY (category_id) REFERENCES categories(id);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='quotes'::regclass AND conname='quotes_published_required_fields_check') THEN
    ALTER TABLE quotes ADD CONSTRAINT quotes_published_required_fields_check
      CHECK (status <> 'published' OR (source_url IS NOT NULL AND checked_by IS NOT NULL AND published_at IS NOT NULL));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='quotes'::regclass AND conname='quotes_lead_not_fake_check') THEN
    ALTER TABLE quotes ADD CONSTRAINT quotes_lead_not_fake_check CHECK (NOT is_lead OR verification <> 'fake');
  END IF;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS quotes_one_published_lead_uidx
  ON quotes ((true)) WHERE status = 'published' AND is_lead;
CREATE INDEX IF NOT EXISTS quotes_published_at_idx ON quotes(published_at DESC) WHERE status='published';
CREATE INDEX IF NOT EXISTS quote_tags_tag_id_idx ON quote_tags(tag_id);

ALTER TABLE videos ADD COLUMN IF NOT EXISTS quote_id uuid;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='videos'::regclass AND conname='videos_quote_id_fkey') THEN
    ALTER TABLE videos ADD CONSTRAINT videos_quote_id_fkey FOREIGN KEY (quote_id) REFERENCES quotes(id) ON DELETE SET NULL;
  END IF;
END $$;
CREATE UNIQUE INDEX IF NOT EXISTS videos_quote_id_uidx ON videos(quote_id) WHERE quote_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS videos_quote_id_idx ON videos(quote_id) WHERE quote_id IS NOT NULL;

CREATE OR REPLACE FUNCTION set_news_updated_at() RETURNS trigger
LANGUAGE plpgsql AS $$ BEGIN NEW.updated_at = now(); RETURN NEW; END $$;
DROP TRIGGER IF EXISTS quotes_set_updated_at ON quotes;
CREATE TRIGGER quotes_set_updated_at BEFORE UPDATE ON quotes
  FOR EACH ROW EXECUTE FUNCTION set_news_updated_at();

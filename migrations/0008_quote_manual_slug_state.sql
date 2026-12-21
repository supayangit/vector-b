ALTER TABLE quotes ADD COLUMN slug_manually_edited boolean NOT NULL DEFAULT false;

UPDATE quotes
SET slug_manually_edited = true
WHERE headline IS NOT NULL
  AND slug <> trim(both '-' from regexp_replace(lower(btrim(headline)), '[^a-z0-9]+', '-', 'g'));

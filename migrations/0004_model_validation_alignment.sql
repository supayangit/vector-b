-- Align constraints strictly with Mongoose validators/setters: age, duration,
-- and composite timestamps have no min validator in their source schemas.
ALTER TABLE "user" DROP CONSTRAINT user_age_check;
ALTER TABLE videos DROP CONSTRAINT videos_duration_check;
ALTER TABLE videos DROP CONSTRAINT videos_composite_timestamps_nonnegative;

ALTER TABLE reports DROP CONSTRAINT reports_description_check;
ALTER TABLE reports ADD CONSTRAINT reports_description_check
  CHECK (length(btrim(description)) <= 1000);

ALTER TABLE "user" ADD CONSTRAINT user_name_nonblank_check CHECK (length(btrim(name)) > 0);
ALTER TABLE "user" ADD CONSTRAINT user_email_normalized_check
  CHECK (email = lower(btrim(email)) AND length(email) > 0);
ALTER TABLE videos ADD CONSTRAINT videos_title_nonblank_check CHECK (length(btrim(title)) > 0);
ALTER TABLE videos ADD CONSTRAINT videos_slug_normalized_check
  CHECK (slug = lower(btrim(slug)) AND length(slug) > 0);
ALTER TABLE categories ADD CONSTRAINT categories_name_nonblank_check CHECK (length(btrim(name)) > 0);
ALTER TABLE categories ADD CONSTRAINT categories_slug_normalized_check
  CHECK (slug = lower(btrim(slug)) AND length(slug) > 0);
ALTER TABLE tags ADD CONSTRAINT tags_name_nonblank_check CHECK (length(btrim(name)) > 0);
ALTER TABLE tags ADD CONSTRAINT tags_slug_normalized_check
  CHECK (slug = lower(btrim(slug)) AND length(slug) > 0);

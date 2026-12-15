-- Align content relationship deletion with the application delete policy.
-- The migration runner wraps each file in a transaction.

ALTER TABLE comments DROP CONSTRAINT comments_video_id_fkey;
ALTER TABLE comments ADD CONSTRAINT comments_video_id_fkey
  FOREIGN KEY (video_id) REFERENCES videos(id) ON DELETE CASCADE;
ALTER TABLE comments DROP CONSTRAINT comments_user_id_fkey;
ALTER TABLE comments ADD CONSTRAINT comments_user_id_fkey
  FOREIGN KEY (user_id) REFERENCES "user"(id) ON DELETE CASCADE;

ALTER TABLE comment_likes DROP CONSTRAINT comment_likes_user_id_fkey;
ALTER TABLE comment_likes ADD CONSTRAINT comment_likes_user_id_fkey
  FOREIGN KEY (user_id) REFERENCES "user"(id) ON DELETE CASCADE;

ALTER TABLE interactions DROP CONSTRAINT interactions_user_id_fkey;
ALTER TABLE interactions ADD CONSTRAINT interactions_user_id_fkey
  FOREIGN KEY (user_id) REFERENCES "user"(id) ON DELETE CASCADE;
ALTER TABLE interactions DROP CONSTRAINT interactions_video_id_fkey;
ALTER TABLE interactions ADD CONSTRAINT interactions_video_id_fkey
  FOREIGN KEY (video_id) REFERENCES videos(id) ON DELETE CASCADE;

ALTER TABLE saves DROP CONSTRAINT saves_user_id_fkey;
ALTER TABLE saves ADD CONSTRAINT saves_user_id_fkey
  FOREIGN KEY (user_id) REFERENCES "user"(id) ON DELETE CASCADE;
ALTER TABLE saves DROP CONSTRAINT saves_video_id_fkey;
ALTER TABLE saves ADD CONSTRAINT saves_video_id_fkey
  FOREIGN KEY (video_id) REFERENCES videos(id) ON DELETE CASCADE;

ALTER TABLE reports DROP CONSTRAINT reports_user_id_fkey;
ALTER TABLE reports ADD CONSTRAINT reports_user_id_fkey
  FOREIGN KEY (user_id) REFERENCES "user"(id) ON DELETE CASCADE;
ALTER TABLE reports DROP CONSTRAINT reports_video_id_fkey;
ALTER TABLE reports ADD CONSTRAINT reports_video_id_fkey
  FOREIGN KEY (video_id) REFERENCES videos(id) ON DELETE CASCADE;

ALTER TABLE watch_history DROP CONSTRAINT watch_history_user_id_fkey;
ALTER TABLE watch_history ADD CONSTRAINT watch_history_user_id_fkey
  FOREIGN KEY (user_id) REFERENCES "user"(id) ON DELETE CASCADE;
ALTER TABLE watch_history DROP CONSTRAINT watch_history_video_id_fkey;
ALTER TABLE watch_history ADD CONSTRAINT watch_history_video_id_fkey
  FOREIGN KEY (video_id) REFERENCES videos(id) ON DELETE CASCADE;

ALTER TABLE telemetry DROP CONSTRAINT telemetry_video_id_fkey;
ALTER TABLE telemetry ADD CONSTRAINT telemetry_video_id_fkey
  FOREIGN KEY (video_id) REFERENCES videos(id) ON DELETE CASCADE;

ALTER TABLE site_appearance_settings
  ADD CONSTRAINT site_appearance_settings_updated_by_fkey
  FOREIGN KEY (updated_by) REFERENCES "user"(id) ON DELETE SET NULL;

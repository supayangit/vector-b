-- Application tables derived from the Mongoose schemas in src/models.
-- Better Auth owns the quoted user/session/account/verification tables from 0001.
CREATE EXTENSION IF NOT EXISTS pg_trgm;

-- Keep Mongoose defaults/nullable behavior that Better Auth's generated DDL
-- represents as required fields without SQL defaults.
ALTER TABLE "user"
  ALTER COLUMN "emailVerified" SET DEFAULT false,
  ALTER COLUMN role SET DEFAULT 'user',
  ALTER COLUMN age SET DEFAULT 18,
  ALTER COLUMN gender DROP NOT NULL,
  ALTER COLUMN gender SET DEFAULT NULL,
  ALTER COLUMN country DROP NOT NULL,
  ALTER COLUMN country SET DEFAULT NULL,
  ALTER COLUMN "isActive" SET DEFAULT true,
  ALTER COLUMN billing DROP NOT NULL,
  ALTER COLUMN billing SET DEFAULT '{"tier":"free","stripeCustomerId":null,"stripeSubscriptionId":null,"subscriptionStatus":null,"currentPeriodEnd":null,"cancelAtPeriodEnd":false}'::jsonb;

ALTER TABLE "user"
  ADD CONSTRAINT user_role_check CHECK (role IN ('user', 'admin', 'moderator', 'publisher')),
  ADD CONSTRAINT user_age_check CHECK (age >= 0),
  ADD CONSTRAINT user_gender_check CHECK (gender IS NULL OR gender IN ('male', 'female', 'other'));
CREATE UNIQUE INDEX user_billing_stripe_customer_uidx
  ON "user" ((billing->>'stripeCustomerId'))
  WHERE billing->>'stripeCustomerId' IS NOT NULL;
CREATE INDEX user_billing_tier_idx ON "user" ((billing->>'tier'));

CREATE OR REPLACE FUNCTION set_updated_at() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  NEW.updated_at = now();
  RETURN NEW;
END;
$$;

CREATE TABLE videos (
  id text PRIMARY KEY,
  title text NOT NULL,
  slug text NOT NULL,
  description text NOT NULL DEFAULT '',
  uploader_id text NOT NULL REFERENCES "user"(id) ON DELETE RESTRICT,
  raw_file_url text NOT NULL DEFAULT '',
  hls_master_url text NOT NULL DEFAULT '',
  thumbnail_url text NOT NULL DEFAULT '',
  generated_thumbnails text[] NOT NULL DEFAULT '{}',
  media_width integer,
  media_height integer,
  orientation text NOT NULL DEFAULT 'landscape' CHECK (orientation IN ('landscape','portrait')),
  thumbnail_kind text NOT NULL DEFAULT 'generated' CHECK (thumbnail_kind IN ('generated','composite','custom')),
  composite_left_timestamp numeric,
  composite_center_timestamp numeric,
  composite_right_timestamp numeric,
  sprite_sheet_url text NOT NULL DEFAULT '',
  vtt_url text NOT NULL DEFAULT '',
  duration numeric NOT NULL DEFAULT 0 CHECK (duration >= 0),
  resolutions_available text[] NOT NULL DEFAULT '{}',
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','processing','ready','published','archived','failed')),
  processing_error text NOT NULL DEFAULT '',
  is_featured boolean NOT NULL DEFAULT false,
  is_premium boolean NOT NULL DEFAULT false,
  processing_progress numeric NOT NULL DEFAULT 0 CHECK (processing_progress BETWEEN 0 AND 100),
  processing_job_id text NOT NULL DEFAULT '',
  processing_stage text NOT NULL DEFAULT 'queued' CHECK (processing_stage IN ('uploading','queued','processing','generating_thumbnails','processed','syncing','synced','failed')),
  stats_views_count integer NOT NULL DEFAULT 0 CHECK (stats_views_count >= 0),
  stats_likes_count integer NOT NULL DEFAULT 0 CHECK (stats_likes_count >= 0),
  stats_dislikes_count integer NOT NULL DEFAULT 0 CHECK (stats_dislikes_count >= 0),
  stats_comments_count integer NOT NULL DEFAULT 0 CHECK (stats_comments_count >= 0),
  deletion_status text CHECK (deletion_status IS NULL OR deletion_status IN ('purge_requested','purge_failed')),
  storage_cleanup_status text CHECK (storage_cleanup_status IS NULL OR storage_cleanup_status IN ('cleaned','partial')),
  storage_cleanup_at timestamptz,
  storage_cleanup_error text NOT NULL DEFAULT '',
  storage_cleanup_raw_files integer NOT NULL DEFAULT 0 CHECK (storage_cleanup_raw_files >= 0),
  storage_cleanup_hls_files integer NOT NULL DEFAULT 0 CHECK (storage_cleanup_hls_files >= 0),
  storage_cleanup_poster_files integer NOT NULL DEFAULT 0 CHECK (storage_cleanup_poster_files >= 0),
  storage_cleanup_cloud_objects integer NOT NULL DEFAULT 0 CHECK (storage_cleanup_cloud_objects >= 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT videos_slug_unique UNIQUE (slug),
  CONSTRAINT videos_composite_timestamps_nonnegative CHECK (
    (composite_left_timestamp IS NULL OR composite_left_timestamp >= 0) AND
    (composite_center_timestamp IS NULL OR composite_center_timestamp >= 0) AND
    (composite_right_timestamp IS NULL OR composite_right_timestamp >= 0)
  )
);
CREATE INDEX videos_uploader_id_idx ON videos(uploader_id);
CREATE INDEX videos_status_idx ON videos(status);
CREATE INDEX videos_popular_feed_idx ON videos(status, stats_views_count DESC, created_at DESC);
CREATE INDEX videos_stale_processing_idx ON videos(status, updated_at);

CREATE TABLE categories (
  id text PRIMARY KEY,
  name text NOT NULL,
  slug text NOT NULL UNIQUE,
  thumbnail_url text NOT NULL DEFAULT '',
  thumbnail_source text NOT NULL DEFAULT '' CHECK (thumbnail_source IN ('','upload','video')),
  thumbnail_key text NOT NULL DEFAULT '',
  thumbnail_video_id text REFERENCES videos(id) ON DELETE SET NULL,
  usage_count integer NOT NULL DEFAULT 0 CHECK (usage_count >= 0),
  is_active boolean NOT NULL DEFAULT true,
  priority_index integer NOT NULL DEFAULT 0,
  is_sticky boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX categories_rail_order_idx ON categories(is_sticky DESC, priority_index DESC, usage_count DESC);

CREATE TABLE tags (
  id text PRIMARY KEY,
  name text NOT NULL,
  slug text NOT NULL UNIQUE,
  usage_count integer NOT NULL DEFAULT 0 CHECK (usage_count >= 0),
  is_active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- Relationship arrays have no explicit sort operation in the model services;
-- position retains their stored/API order while composite keys prevent duplicates.
CREATE TABLE category_tags (
  category_id text NOT NULL REFERENCES categories(id) ON DELETE CASCADE,
  tag_id text NOT NULL REFERENCES tags(id) ON DELETE CASCADE,
  position integer NOT NULL CHECK (position >= 0),
  PRIMARY KEY (category_id, tag_id),
  UNIQUE (category_id, position)
);
CREATE INDEX category_tags_tag_id_idx ON category_tags(tag_id);

CREATE TABLE video_categories (
  video_id text NOT NULL REFERENCES videos(id) ON DELETE CASCADE,
  category_id text NOT NULL REFERENCES categories(id) ON DELETE CASCADE,
  position integer NOT NULL CHECK (position >= 0),
  PRIMARY KEY (video_id, category_id),
  UNIQUE (video_id, position)
);
CREATE INDEX video_categories_category_id_idx ON video_categories(category_id);

CREATE TABLE video_tags (
  video_id text NOT NULL REFERENCES videos(id) ON DELETE CASCADE,
  tag_id text NOT NULL REFERENCES tags(id) ON DELETE CASCADE,
  position integer NOT NULL CHECK (position >= 0),
  PRIMARY KEY (video_id, tag_id),
  UNIQUE (video_id, position)
);
CREATE INDEX video_tags_tag_id_idx ON video_tags(tag_id);

CREATE TABLE comments (
  id text PRIMARY KEY,
  video_id text NOT NULL REFERENCES videos(id) ON DELETE RESTRICT,
  user_id text NOT NULL REFERENCES "user"(id) ON DELETE RESTRICT,
  text text NOT NULL CHECK (length(btrim(text)) BETWEEN 1 AND 2000),
  likes integer NOT NULL DEFAULT 0 CHECK (likes >= 0),
  parent_id text REFERENCES comments(id) ON DELETE CASCADE,
  reply_count integer NOT NULL DEFAULT 0 CHECK (reply_count >= 0),
  status text NOT NULL DEFAULT 'visible' CHECK (status IN ('visible','hidden')),
  is_reported boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX comments_video_id_idx ON comments(video_id);
CREATE INDEX comments_user_id_idx ON comments(user_id);
CREATE INDEX comments_reply_count_idx ON comments(reply_count);
CREATE INDEX comments_status_idx ON comments(status);
CREATE INDEX comments_is_reported_idx ON comments(is_reported);
CREATE INDEX comments_video_parent_created_id_idx ON comments(video_id, parent_id, created_at DESC, id DESC);

CREATE TABLE comment_likes (
  id text PRIMARY KEY,
  comment_id text NOT NULL REFERENCES comments(id) ON DELETE CASCADE,
  user_id text NOT NULL REFERENCES "user"(id) ON DELETE RESTRICT,
  liked boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (comment_id, user_id)
);

CREATE TABLE interactions (
  id text PRIMARY KEY,
  user_id text NOT NULL REFERENCES "user"(id) ON DELETE RESTRICT,
  video_id text NOT NULL REFERENCES videos(id) ON DELETE RESTRICT,
  interaction text CHECK (interaction IS NULL OR interaction IN ('liked','disliked')),
  saved boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (user_id, video_id)
);

CREATE TABLE saves (
  id text PRIMARY KEY,
  user_id text NOT NULL REFERENCES "user"(id) ON DELETE RESTRICT,
  video_id text NOT NULL REFERENCES videos(id) ON DELETE RESTRICT,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (user_id, video_id)
);

CREATE TABLE reports (
  id text PRIMARY KEY,
  user_id text NOT NULL REFERENCES "user"(id) ON DELETE RESTRICT,
  video_id text NOT NULL REFERENCES videos(id) ON DELETE RESTRICT,
  reason text NOT NULL DEFAULT '',
  description text NOT NULL DEFAULT '' CHECK (length(description) <= 1000),
  reviewed_by text REFERENCES "user"(id) ON DELETE SET NULL,
  admin_note text NOT NULL DEFAULT '',
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','reviewed','dismissed')),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (user_id, video_id)
);

CREATE TABLE watch_history (
  id text PRIMARY KEY,
  user_id text NOT NULL REFERENCES "user"(id) ON DELETE RESTRICT,
  video_id text NOT NULL REFERENCES videos(id) ON DELETE RESTRICT,
  progress numeric NOT NULL DEFAULT 0 CHECK (progress >= 0),
  duration numeric NOT NULL DEFAULT 0 CHECK (duration >= 0),
  watched_at timestamptz NOT NULL DEFAULT now(),
  completed boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (user_id, video_id)
);
CREATE INDEX watch_history_user_id_idx ON watch_history(user_id);
CREATE INDEX watch_history_video_id_idx ON watch_history(video_id);
CREATE INDEX watch_history_user_watched_at_idx ON watch_history(user_id, watched_at DESC);

CREATE TABLE telemetry (
  id text PRIMARY KEY,
  video_id text NOT NULL REFERENCES videos(id) ON DELETE RESTRICT,
  user_id text REFERENCES "user"(id) ON DELETE SET NULL,
  session_token text NOT NULL,
  total_watch_time numeric NOT NULL DEFAULT 0 CHECK (total_watch_time >= 0),
  buffering_events_count integer NOT NULL DEFAULT 0 CHECK (buffering_events_count >= 0),
  max_resolution_reached text,
  heatmap_buckets jsonb NOT NULL DEFAULT '{}'::jsonb,
  device_type text NOT NULL DEFAULT 'desktop' CHECK (device_type IN ('desktop','mobile','tablet')),
  geo jsonb,
  session_started_at timestamptz,
  last_activity_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (video_id, session_token),
  CHECK (geo IS NULL OR (jsonb_typeof(geo) = 'object' AND geo ?& ARRAY['country','region']))
);
CREATE INDEX telemetry_video_id_idx ON telemetry(video_id);
CREATE INDEX telemetry_user_id_idx ON telemetry(user_id);
CREATE INDEX telemetry_last_activity_at_idx ON telemetry(last_activity_at);

CREATE TABLE site_appearance_settings (
  id text PRIMARY KEY DEFAULT 'global' CHECK (id = 'global'),
  color_group text NOT NULL DEFAULT 'coral' CHECK (color_group IN ('coral','tomato','red','ocean','violet','pink','purple','blue')),
  surface_mode text NOT NULL DEFAULT 'group' CHECK (surface_mode IN ('group','neutral','modern')),
  updated_by text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE subscriptions (
  id text PRIMARY KEY,
  user_id text NOT NULL UNIQUE REFERENCES "user"(id) ON DELETE RESTRICT,
  stripe_customer_id text NOT NULL,
  stripe_subscription_id text NOT NULL UNIQUE,
  stripe_price_id text,
  plan text NOT NULL DEFAULT 'premium' CHECK (plan = 'premium'),
  status text CHECK (status IS NULL OR status IN ('active','trialing','past_due','canceled','unpaid','incomplete','incomplete_expired','paused')),
  current_period_start timestamptz,
  current_period_end timestamptz,
  cancel_at_period_end boolean NOT NULL DEFAULT false,
  canceled_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX subscriptions_stripe_customer_id_idx ON subscriptions(stripe_customer_id);

CREATE TABLE webhook_events (
  id text PRIMARY KEY,
  stripe_event_id text NOT NULL UNIQUE,
  type text NOT NULL,
  processed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE admin_activities (
  id text PRIMARY KEY,
  actor_user_id text NOT NULL REFERENCES "user"(id) ON DELETE RESTRICT,
  actor_type text NOT NULL CHECK (actor_type IN ('user','admin')),
  action text NOT NULL,
  entity_type text NOT NULL,
  entity_id text NOT NULL,
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX admin_activities_created_at_idx ON admin_activities(created_at DESC);
CREATE INDEX admin_activities_actor_user_id_idx ON admin_activities(actor_user_id);
CREATE INDEX admin_activities_actor_type_idx ON admin_activities(actor_type);
CREATE INDEX admin_activities_action_idx ON admin_activities(action);

-- These are precisely the fields used by the case-insensitive substring search.
CREATE INDEX videos_title_trgm_idx ON videos USING gin (title gin_trgm_ops);
CREATE INDEX videos_description_trgm_idx ON videos USING gin (description gin_trgm_ops);
CREATE INDEX categories_name_trgm_idx ON categories USING gin (name gin_trgm_ops);
CREATE INDEX tags_name_trgm_idx ON tags USING gin (name gin_trgm_ops);

DO $$
DECLARE table_name text;
BEGIN
  FOREACH table_name IN ARRAY ARRAY[
    'videos','categories','tags','comments','interactions','saves','reports',
    'watch_history','telemetry','site_appearance_settings','subscriptions','webhook_events'
  ] LOOP
    EXECUTE format('CREATE TRIGGER %I_set_updated_at BEFORE UPDATE ON %I FOR EACH ROW EXECUTE FUNCTION set_updated_at()', table_name, table_name);
  END LOOP;
END;
$$;

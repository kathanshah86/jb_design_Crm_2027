-- ============================================================
-- 065_social_posts_video.sql — Allow video post_type on social_posts.
-- ============================================================

ALTER TABLE social_posts DROP CONSTRAINT IF EXISTS social_posts_post_type_check;
ALTER TABLE social_posts
  ADD CONSTRAINT social_posts_post_type_check
  CHECK (post_type IN ('text', 'photo', 'video'));

-- ============================================================
-- 064_broadcast_schedule_index.sql — Fast lookup for due scheduled broadcasts.
-- ============================================================

CREATE INDEX IF NOT EXISTS idx_broadcasts_scheduled_due
  ON broadcasts(status, scheduled_at)
  WHERE status = 'scheduled';

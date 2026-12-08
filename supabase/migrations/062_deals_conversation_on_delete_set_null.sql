-- ============================================================
-- Allow deleting contacts/conversations cleanly when a deal
-- references conversations.conversation_id.
--
-- migration 004 altered deals.contact_id to ON DELETE SET NULL,
-- but deals.conversation_id (migration 001) kept Postgres's default
-- NO ACTION. Deleting a contact cascades to conversations, which
-- would fail with 23503 on deals_conversation_id_fkey when any deal
-- references one of those conversations.
--
-- Idempotent — safe to run multiple times.
-- ============================================================

DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'deals_conversation_id_fkey'
      AND conrelid = 'deals'::regclass
  ) THEN
    ALTER TABLE deals
      DROP CONSTRAINT deals_conversation_id_fkey;
  END IF;
END $$;

ALTER TABLE deals
  ADD CONSTRAINT deals_conversation_id_fkey
    FOREIGN KEY (conversation_id) REFERENCES conversations(id)
    ON DELETE SET NULL;

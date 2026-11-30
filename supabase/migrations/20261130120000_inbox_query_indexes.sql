-- Additive indexes for the Inbox hot path.
-- Safe to re-run. Does not rewrite or delete rows.
-- Rollback: supabase/rollbacks/20261130120000_inbox_query_indexes_down.sql
--
-- Plain CREATE INDEX (not CONCURRENTLY) so this file can run inside a
-- transaction, which is how the Supabase CLI applies migrations. On a very
-- large live database, run the same statements with CONCURRENTLY by hand
-- outside a transaction instead.

CREATE INDEX IF NOT EXISTS idx_inbox_conversations_recent
  ON public.conversations (last_message_at DESC);

CREATE INDEX IF NOT EXISTS idx_inbox_conversations_status_recent
  ON public.conversations (status, last_message_at DESC);

CREATE INDEX IF NOT EXISTS idx_inbox_conversations_assigned_recent
  ON public.conversations (assigned_to, last_message_at DESC);

CREATE INDEX IF NOT EXISTS idx_inbox_conversations_contact_status
  ON public.conversations (contact_id, status, last_message_at DESC);

CREATE INDEX IF NOT EXISTS idx_inbox_conversations_session
  ON public.conversations (whatsapp_session_id);

CREATE INDEX IF NOT EXISTS idx_inbox_conversations_read_status
  ON public.conversations (read_status, last_message_at DESC);

CREATE INDEX IF NOT EXISTS idx_inbox_messages_conversation_created
  ON public.messages (conversation_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_inbox_messages_wa_id
  ON public.messages (whatsapp_message_id);

CREATE INDEX IF NOT EXISTS idx_inbox_messages_conversation_wa_id
  ON public.messages (conversation_id, whatsapp_message_id);

CREATE INDEX IF NOT EXISTS idx_inbox_contacts_phone
  ON public.contacts (phone_number);

CREATE INDEX IF NOT EXISTS idx_inbox_contacts_user_phone
  ON public.contacts (user_id, phone_number);

CREATE INDEX IF NOT EXISTS idx_inbox_conversation_labels_conversation
  ON public.conversation_labels (conversation_id);

CREATE INDEX IF NOT EXISTS idx_inbox_conversation_labels_pair
  ON public.conversation_labels (conversation_id, label_id);

-- Columns the app writes but that are absent from older generated types.
-- Created only when the column is actually present.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = 'conversations'
      AND column_name = 'workflow_status'
  ) THEN
    EXECUTE 'CREATE INDEX IF NOT EXISTS idx_inbox_conversations_workflow_recent ON public.conversations (workflow_status, last_message_at DESC)';
  END IF;

  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = 'conversations'
      AND column_name = 'tenant_id'
  ) THEN
    EXECUTE 'CREATE INDEX IF NOT EXISTS idx_inbox_conversations_tenant_recent ON public.conversations (tenant_id, last_message_at DESC)';
  END IF;

  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = 'conversations'
      AND column_name = 'unread_count'
  ) THEN
    EXECUTE 'CREATE INDEX IF NOT EXISTS idx_inbox_conversations_unread ON public.conversations (last_message_at DESC) WHERE unread_count > 0';
  END IF;
END $$;

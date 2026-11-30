-- Reverses supabase/migrations/20261130120000_inbox_query_indexes.sql
-- Drops only the indexes that migration created. No table or row changes.

DROP INDEX IF EXISTS public.idx_inbox_conversations_recent;
DROP INDEX IF EXISTS public.idx_inbox_conversations_status_recent;
DROP INDEX IF EXISTS public.idx_inbox_conversations_assigned_recent;
DROP INDEX IF EXISTS public.idx_inbox_conversations_contact_status;
DROP INDEX IF EXISTS public.idx_inbox_conversations_session;
DROP INDEX IF EXISTS public.idx_inbox_conversations_read_status;
DROP INDEX IF EXISTS public.idx_inbox_conversations_workflow_recent;
DROP INDEX IF EXISTS public.idx_inbox_conversations_tenant_recent;
DROP INDEX IF EXISTS public.idx_inbox_conversations_unread;
DROP INDEX IF EXISTS public.idx_inbox_messages_conversation_created;
DROP INDEX IF EXISTS public.idx_inbox_messages_wa_id;
DROP INDEX IF EXISTS public.idx_inbox_messages_conversation_wa_id;
DROP INDEX IF EXISTS public.idx_inbox_contacts_phone;
DROP INDEX IF EXISTS public.idx_inbox_contacts_user_phone;
DROP INDEX IF EXISTS public.idx_inbox_conversation_labels_conversation;
DROP INDEX IF EXISTS public.idx_inbox_conversation_labels_pair;

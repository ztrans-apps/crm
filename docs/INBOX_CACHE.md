# Inbox cache

The Inbox no longer depends on Redis. Chat list, unread counts, conversation pages, and search use a short in-process cache plus tighter queries. Postgres indexes for those queries are additive and reversible.

This repository is Next.js and Supabase (Postgres), with a separate `whatsapp-service` process. The steps below are for that stack on the Windows PC (Laragon or any terminal). They do not log WhatsApp out, delete `.baileys_auth`, or change reconnect behavior.

## What was slow

- The chat list selected every conversation with contacts, labels, sessions, and agents, and did not cap the result.
- Unread stats called that same list a second time.
- Opening a chat looked up each quoted message, and that quote's sender, one query at a time.
- Search loaded the full list and filtered it in memory.

## What this changes

- Recent chats default to 200 (`INBOX_LIST_LIMIT`, maximum 500). Search still queries older chats by contact name, phone, or last message.
- Unread stats read only `status`, `assigned_to`, `unread_count`, `workflow_status`, and `read_status`.
- Quoted messages on a page are loaded in at most two queries, then senders in one.
- Results are cached in memory for 3 seconds (hard cap 5 seconds). A new message, status, contact edit, read/assign/label change, or incoming webhook bumps a generation file so the next read misses. The WhatsApp service only bumps that file. It does not open, close, or reconnect a session.

Correctness wins over speed. After a write, the next Inbox read hits the database. If a bump is missed, the entry expires within 5 seconds.

## Measured on seeded data

400 conversations, 8 threads of 25 messages with 15 quotes each. There is no production database in this workspace, so the numbers come from `npm run bench:inbox` against an in-memory stand-in of the Supabase client. Each query waits 1.5ms plus 0.04ms per returned row, and embedded contact/label selects multiply the per-row cost by 4. Query counts are the service code the Inbox runs. This is not a Postgres `EXPLAIN`. Raw output: `docs/inbox-cache-benchmark.json`.

| Scenario | Before | After, cold | After, warm (inside TTL) |
| --- | --- | --- | --- |
| Chat list + unread stats | 2 queries, 800 rows, 131.8 ms | 2 queries, 600 rows, 52.4 ms | 0 queries, 0.2 ms |
| Open 8 quoted threads | 200 queries, 288 rows, 234.3 ms | 32 queries, 232 rows, 50.3 ms | 0 queries, 0.4 ms |
| Search "Zebediah" | 1 query, 400 rows, 66.7 ms | 2 queries, 2 rows, 6.3 ms | 0 queries, 0.1 ms |

A new message invalidates the list. The following load was 1 query, 200 rows, 33.7 ms.

## Turn the cache off

Either method works. Do both if you want the browser and the server off together.

1. In `.env.local` (or the environment the process was started with):

```
INBOX_CACHE_ENABLED=false
NEXT_PUBLIC_INBOX_CACHE_ENABLED=false
```

2. Or create an empty file named `DISABLED` inside the cache directory (`.inbox-cache\DISABLED` by default). The server sees this on the next read without a rebuild.

Then restart the Next.js process so the browser bundle picks up `NEXT_PUBLIC_INBOX_CACHE_ENABLED`, and reload the Inbox page. Creating `DISABLED` alone turns the server cache off immediately; the open tab picks that up from `/api/chat/inbox-cache/config` on reload.

TTL (seconds, capped at 5) and list size:

```
INBOX_CACHE_TTL_SECONDS=3
NEXT_PUBLIC_INBOX_CACHE_TTL_SECONDS=3
INBOX_LIST_LIMIT=200
NEXT_PUBLIC_INBOX_LIST_LIMIT=200
```

If Next.js and `whatsapp-service` are not both started from the repository root, set the same absolute directory for both:

```
INBOX_CACHE_DIR=C:\laragon\www\crm\.inbox-cache
```

## Deploy on the Windows PC

Do this in the directory where this repo is checked out. If that is Laragon, it is the folder you already serve (for example `C:\laragon\www\crm`). Keep the existing port (for example `http://localhost:8001`). Do not delete `.baileys_auth` and do not use the WhatsApp reconnect or logout buttons.

```powershell
cd C:\laragon\www\crm
git pull
npm install
npm run cache:clear-inbox
```

Apply the index migration. It only creates indexes and can be run again safely.

Supabase SQL editor: paste and run `supabase/migrations/20261130120000_inbox_query_indexes.sql`.

Or, when `DATABASE_URL` is a Postgres URL:

```powershell
psql "%DATABASE_URL%" -v ON_ERROR_STOP=1 -f supabase\migrations\20261130120000_inbox_query_indexes.sql
```

Add the Inbox cache variables from `.env.example` if you want a non-default TTL, list size, or directory. Leave them unset to enable the cache with a 3 second TTL and 200 recent chats.

Restart the Next.js process and the `whatsapp-service` process with the same commands you already use. Reload the Inbox.

Clear the cache again any time you want to drop the generation file:

```powershell
npm run cache:clear-inbox
```

That deletes `.inbox-cache` (or `INBOX_CACHE_DIR`). It does not touch WhatsApp auth files.

## Rollback

Immediate stop, without removing indexes or reverting code:

```powershell
cd C:\laragon\www\crm
ni .inbox-cache\DISABLED -ItemType File -Force
```

Set `INBOX_CACHE_ENABLED=false` and `NEXT_PUBLIC_INBOX_CACHE_ENABLED=false`, restart Next.js, and reload the Inbox. The app then reads the database on every Inbox request. Indexes can stay; they only speed up the same queries.

Full code rollback: check out the previous revision, run `npm install`, run `npm run cache:clear-inbox`, and restart Next.js and `whatsapp-service`. Do not delete `.baileys_auth`.

Drop the indexes only if you want the schema back to the previous revision:

```powershell
psql "%DATABASE_URL%" -v ON_ERROR_STOP=1 -f supabase\rollbacks\20261130120000_inbox_query_indexes_down.sql
```

The down script drops `idx_inbox_*` indexes only. It does not delete or rewrite rows.

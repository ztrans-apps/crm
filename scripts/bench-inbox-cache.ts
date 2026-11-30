/**
 * Before/after Inbox query count and timing on seeded data.
 *
 * This machine has no production Postgres, so the stand-in charges a small
 * delay per round-trip plus a per-row cost that is higher when the select
 * embeds contacts, labels, and agents. Query counts come from the same
 * service code the Inbox runs.
 */
import fs from 'fs'
import os from 'os'
import path from 'path'

process.env.NEXT_PUBLIC_SUPABASE_URL ||= 'http://127.0.0.1:54321'
process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ||= 'test-anon-key'
process.env.INBOX_CACHE_ENABLED = 'true'
delete process.env.NEXT_PUBLIC_INBOX_CACHE_ENABLED
process.env.INBOX_CACHE_TTL_SECONDS = '3'
process.env.INBOX_LIST_LIMIT = '200'
process.env.INBOX_CACHE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'inbox-bench-'))

const CONVERSATIONS = 400
const THREADS = 8
const MESSAGES_PER_THREAD = 25
const QUOTES_PER_THREAD = 15

function seed(createMemorySupabase: typeof import('../tests/helpers/memory-supabase').createMemorySupabase) {
  const contacts = []
  const conversations = []
  const messages = []
  const profiles = [{ id: 'agent-1', full_name: 'Agent', email: 'a@example.com', avatar_url: null }]

  for (let i = 0; i < CONVERSATIONS; i++) {
    const contactId = `contact-${i}`
    contacts.push({
      id: contactId,
      name: i === 37 ? 'Zebediah Prospect' : `Contact ${i}`,
      phone_number: `+6281000${i}`,
    })
    conversations.push({
      id: `conv-${i}`,
      contact_id: contactId,
      assigned_to: i % 5 === 0 ? 'agent-1' : null,
      status: i % 17 === 0 ? 'closed' : 'open',
      workflow_status: i % 4 === 0 ? 'incoming' : 'waiting',
      unread_count: i % 3 === 0 ? 1 : 0,
      read_status: i % 3 === 0 ? 'unread' : 'read',
      last_message: i === 37 ? 'price list please' : `hello ${i}`,
      last_message_at: new Date(Date.UTC(2026, 10, 30, 12, 0, 0) - i * 60_000).toISOString(),
    })
  }

  for (let thread = 0; thread < THREADS; thread++) {
    const conversationId = `conv-${thread}`
    for (let n = 0; n < MESSAGES_PER_THREAD; n++) {
      const index = thread * MESSAGES_PER_THREAD + n
      const quoted = n >= MESSAGES_PER_THREAD - QUOTES_PER_THREAD
      const useUuid = quoted && n % 2 === 0
      messages.push({
        id: `msg-${index}`,
        conversation_id: conversationId,
        sender_id: n % 2 === 0 ? 'agent-1' : null,
        content: `thread ${thread} message ${n}`,
        whatsapp_message_id: `wa-${index}`,
        quoted_message_id: !quoted ? null : useUuid ? `msg-${index - 1}` : `wa-${index - 1}`,
        sender_type: 'customer',
        is_from_me: false,
        message_type: 'text',
        media_url: null,
        created_at: new Date(Date.UTC(2026, 10, 30, 11, thread, n)).toISOString(),
      })
    }
  }

  return createMemorySupabase(
    {
      contacts,
      conversations,
      messages,
      profiles,
      conversation_labels: [],
      labels: [],
      whatsapp_sessions: [],
    },
    { latencyMs: 1.5, perRowMs: 0.04, joinWeight: 4 }
  )
}

async function legacyList(db: { from: (table: string) => any }) {
  const { data } = await db
    .from('conversations')
    .select('*, contact:contacts!inner(id, name, phone_number), labels:conversation_labels(id)')
    .order('last_message_at', { ascending: false })
  return data
}

async function legacyMessages(db: { from: (table: string) => any }, conversationId: string) {
  await db.from('conversations').select('contact:contacts(*)').eq('id', conversationId).single()
  const { data } = await db
    .from('messages')
    .select('*')
    .eq('conversation_id', conversationId)
    .order('created_at', { ascending: false })
    .range(0, 19)
  const page = [...(data || [])].reverse()
  const senderIds = [...new Set(page.map((message) => message.sender_id).filter(Boolean))]
  if (senderIds.length > 0) {
    await db.from('profiles').select('id, full_name, email, avatar_url').in('id', senderIds)
  }
  for (const message of page) {
    if (!message.quoted_message_id) continue
    const byWa = await db
      .from('messages')
      .select('id, content, sender_id, whatsapp_message_id')
      .eq('whatsapp_message_id', message.quoted_message_id)
      .eq('conversation_id', conversationId)
      .maybeSingle()
    let quoted = byWa.data
    const isUuid = /^[0-9a-f-]{36}$/i.test(message.quoted_message_id)
    if (!quoted && isUuid) {
      const byId = await db
        .from('messages')
        .select('id, content, sender_id, whatsapp_message_id')
        .eq('id', message.quoted_message_id)
        .eq('conversation_id', conversationId)
        .maybeSingle()
      quoted = byId.data
    }
    if (quoted?.sender_id) {
      await db.from('profiles').select('id, full_name').eq('id', quoted.sender_id).single()
    }
  }
  return page.length
}

async function measure(
  label: string,
  run: () => Promise<void>,
  db: { stats: { queryCount: number; rowsReturned: number; simulatedMs: number }; resetStats: () => void }
) {
  db.resetStats()
  const started = performance.now()
  await run()
  const elapsedMs = performance.now() - started
  return {
    label,
    queries: db.stats.queryCount,
    rowsReturned: db.stats.rowsReturned,
    elapsedMs: Math.round(elapsedMs * 10) / 10,
    simulatedMs: Math.round(db.stats.simulatedMs * 10) / 10,
  }
}

async function main() {
  const { ConversationService } = await import('../features/chat/services/conversation.service')
  const { MessageService } = await import('../features/chat/services/message.service')
  const { invalidateInboxCache, resetInboxCacheMemory, resetInboxCacheStats } = await import('../lib/cache/inbox-cache')
  const { createMemorySupabase } = await import('../tests/helpers/memory-supabase')

  resetInboxCacheMemory()
  resetInboxCacheStats()
  const db = seed(createMemorySupabase)
  const conversations = new ConversationService(db as any)
  const messages = new MessageService(db as any)
  const threadIds = Array.from({ length: THREADS }, (_, index) => `conv-${index}`)

  const before = []
  before.push(await measure('list + unread stats', async () => {
    await legacyList(db)
    await legacyList(db)
  }, db))
  before.push(await measure(`open ${THREADS} quoted threads`, async () => {
    for (const id of threadIds) await legacyMessages(db, id)
  }, db))
  before.push(await measure('search Zebediah', async () => {
    const rows = await legacyList(db)
    rows.filter((row: any) =>
      row.contact?.name?.toLowerCase().includes('zebediah') ||
      row.last_message?.toLowerCase().includes('zebediah')
    )
  }, db))

  const cold = []
  cold.push(await measure('list + unread stats', async () => {
    await conversations.getConversations('owner-1', 'owner')
    await conversations.getConversationStats('owner-1', 'owner')
  }, db))
  cold.push(await measure(`open ${THREADS} quoted threads`, async () => {
    for (const id of threadIds) await messages.getMessages(id, 20, 0)
  }, db))
  cold.push(await measure('search Zebediah', async () => {
    await conversations.getConversations('owner-1', 'owner', { searchQuery: 'Zebediah' })
  }, db))

  const warm = []
  warm.push(await measure('list + unread stats', async () => {
    await conversations.getConversations('owner-1', 'owner')
    await conversations.getConversationStats('owner-1', 'owner')
  }, db))
  warm.push(await measure(`open ${THREADS} quoted threads`, async () => {
    for (const id of threadIds) await messages.getMessages(id, 20, 0)
  }, db))
  warm.push(await measure('search Zebediah', async () => {
    await conversations.getConversations('owner-1', 'owner', { searchQuery: 'Zebediah' })
  }, db))

  invalidateInboxCache()
  const afterInvalidation = await measure('list after a new message invalidates the cache', async () => {
    await conversations.getConversations('owner-1', 'owner')
  }, db)

  const report = {
    measuredAt: new Date().toISOString(),
    dataset: {
      conversations: CONVERSATIONS,
      threadsOpened: THREADS,
      messagesPerThread: MESSAGES_PER_THREAD,
      quotesPerThread: QUOTES_PER_THREAD,
    },
    timingModel: {
      description:
        'Seeded in-memory stand-in for Supabase. Each query waits 1.5ms plus 0.04ms per returned row. Embedded contact/label selects multiply the per-row cost by 4. Not a production Postgres EXPLAIN.',
      latencyMs: 1.5,
      perRowMs: 0.04,
      joinWeight: 4,
    },
    before,
    afterColdCache: cold,
    afterWarmCache: warm,
    afterInvalidation,
  }

  const outDir = path.join(process.cwd(), 'docs')
  fs.mkdirSync(outDir, { recursive: true })
  const outFile = path.join(outDir, 'inbox-cache-benchmark.json')
  fs.writeFileSync(outFile, JSON.stringify(report, null, 2))

  const line = (row: { label: string; queries: number; rowsReturned: number; elapsedMs: number }) =>
    `${row.label.padEnd(42)} ${String(row.queries).padStart(6)} queries  ${String(row.rowsReturned).padStart(6)} rows  ${row.elapsedMs.toFixed(1).padStart(8)} ms`

  console.log('\nBefore (unbounded list, stats reload the list, per-quote lookups)')
  before.forEach((row) => console.log(line(row)))
  console.log('\nAfter, cold cache')
  cold.forEach((row) => console.log(line(row)))
  console.log('\nAfter, warm cache (same reads inside the TTL)')
  warm.forEach((row) => console.log(line(row)))
  console.log('\nAfter invalidation')
  console.log(line(afterInvalidation))
  console.log(`\nWrote ${outFile}`)
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})

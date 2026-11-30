import fs from 'fs'
import os from 'os'
import path from 'path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { ConversationService } from '@/features/chat/services/conversation.service'
import { MessageService } from '@/features/chat/services/message.service'
import { invalidateInboxCache, resetInboxCacheMemory } from '@/lib/cache/inbox-cache'
import { createMemorySupabase } from '../../helpers/memory-supabase'

const AGENT = 'agent-1'
const OTHER = 'agent-2'

function seedInbox() {
  const contacts = [
    { id: 'c-ana', name: 'Ana', phone_number: '+628111' },
    { id: 'c-zeb', name: 'Zebediah', phone_number: '+628222' },
    { id: 'c-old', name: 'Old Customer', phone_number: '+628333' },
    { id: 'c-closed', name: 'Closed Person', phone_number: '+628444' },
  ]
  const conversations = [
    {
      id: 'conv-new',
      contact_id: 'c-ana',
      assigned_to: AGENT,
      status: 'open',
      workflow_status: 'in_progress',
      unread_count: 2,
      last_message: 'latest from ana',
      last_message_at: '2026-11-30T10:00:00.000Z',
    },
    {
      id: 'conv-queue',
      contact_id: 'c-zeb',
      assigned_to: null,
      status: 'open',
      workflow_status: 'incoming',
      unread_count: 1,
      last_message: 'waiting',
      last_message_at: '2026-11-30T09:00:00.000Z',
    },
    {
      id: 'conv-other',
      contact_id: 'c-old',
      assigned_to: OTHER,
      status: 'open',
      workflow_status: 'waiting',
      unread_count: 4,
      last_message: 'someone else',
      last_message_at: '2026-11-30T08:00:00.000Z',
    },
    {
      id: 'conv-done',
      contact_id: 'c-closed',
      assigned_to: null,
      status: 'open',
      workflow_status: 'done',
      unread_count: 0,
      last_message: 'finished',
      last_message_at: '2026-11-30T07:00:00.000Z',
    },
  ]

  const profiles = [
    { id: AGENT, full_name: 'Agent One', email: 'a@example.com', avatar_url: null },
    { id: 'profile-quoted', full_name: 'Quoted Agent', email: 'q@example.com', avatar_url: null },
  ]

  const messages: Array<Record<string, any>> = []
  const uuidFor = (i: number) => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`
  for (let i = 0; i < 20; i++) {
    const quoted = i >= 5
    const useUuid = i >= 12
    messages.push({
      id: useUuid || i >= 11 ? uuidFor(i) : `msg-${i}`,
      conversation_id: 'conv-new',
      sender_id: i % 2 === 0 ? AGENT : null,
      content: `message ${i}`,
      whatsapp_message_id: `wa-${i}`,
      quoted_message_id: !quoted ? null : useUuid ? uuidFor(i - 1) : `wa-${i - 1}`,
      sender_type: 'customer',
      is_from_me: false,
      message_type: 'text',
      media_url: null,
      created_at: `2026-11-30T10:${String(i).padStart(2, '0')}:00.000Z`,
    })
  }
  messages.push({
    id: 'msg-quoted-sender',
    conversation_id: 'conv-new',
    sender_id: 'profile-quoted',
    content: 'quoted body',
    whatsapp_message_id: 'wa-quoted-sender',
    quoted_message_id: null,
    created_at: '2026-11-30T09:00:00.000Z',
  })

  return createMemorySupabase({
    contacts,
    conversations,
    profiles,
    messages,
    conversation_labels: [],
    labels: [],
    whatsapp_sessions: [],
  })
}

describe('inbox queries', () => {
  let dir: string

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'inbox-queries-'))
    process.env.INBOX_CACHE_DIR = dir
    process.env.INBOX_CACHE_ENABLED = 'true'
    delete process.env.NEXT_PUBLIC_INBOX_CACHE_ENABLED
    resetInboxCacheMemory()
  })

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true })
  })

  it('keeps agent visibility and still finds older chats by search', async () => {
    const db = seedInbox()
    const service = new ConversationService(db as any)

    const visible = await service.getConversations(AGENT, 'agent', { limit: 10 })
    expect(visible.map((row: { id: string }) => row.id).sort()).toEqual(['conv-new', 'conv-queue'])

    db.resetStats()
    const found = await service.getConversations('owner-1', 'owner', {
      searchQuery: 'Zebediah',
      limit: 1,
    })
    expect(found).toHaveLength(1)
    expect(found[0].id).toBe('conv-queue')
    expect(found[0].contact.name).toBe('Zebediah')
    expect(db.stats.queryCount).toBe(2)
  })

  it('counts unread from a slim query instead of the joined chat list', async () => {
    const db = seedInbox()
    const service = new ConversationService(db as any)

    const page = await service.getConversations('owner-1', 'owner', { limit: 1 })
    expect(page).toHaveLength(1)

    db.resetStats()
    const stats = await service.getConversationStats('owner-1', 'owner')
    expect(stats.unread).toBe(3)
    expect(stats.total).toBe(4)
    expect(db.stats.queryCount).toBe(1)

    db.resetStats()
    const again = await service.getConversationStats('owner-1', 'owner')
    expect(again.unread).toBe(3)
    expect(db.stats.queryCount).toBe(0)
  })

  it('loads a quoted thread in a handful of queries and then from cache', async () => {
    const db = seedInbox()
    const service = new MessageService(db as any)

    const first = await service.getMessages('conv-new', 20, 0)
    expect(first).toHaveLength(20)
    const quoted = first.filter((message: { quoted_message: unknown }) => message.quoted_message)
    expect(quoted.length).toBeGreaterThan(10)
    expect(quoted.some((message: any) => message.quoted_message?.content)).toBe(true)
    // conversation + page + wa quotes + uuid quotes + profiles
    expect(db.stats.queryCount).toBeLessThanOrEqual(5)

    const afterFirst = db.stats.queryCount
    db.resetStats()
    const second = await service.getMessages('conv-new', 20, 0)
    expect(second).toHaveLength(20)
    expect(db.stats.queryCount).toBe(0)

    invalidateInboxCache()
    await service.getMessages('conv-new', 20, 0)
    expect(db.stats.queryCount).toBe(afterFirst)
  })
})

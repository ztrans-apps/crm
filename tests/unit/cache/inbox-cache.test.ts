import fs from 'fs'
import os from 'os'
import path from 'path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { invalidateInboxCache as bumpFromWhatsappService } from '../../../whatsapp-service/src/services/inbox-cache-invalidate.js'
import {
  applyInboxCacheRuntimeConfig,
  getInboxCacheStats,
  inboxCacheTtlMs,
  inboxListLimit,
  invalidateInboxCache,
  isInboxCacheEnabled,
  resetInboxCacheMemory,
  resetInboxCacheStats,
  sanitizeInboxSearch,
  withInboxCache,
} from '@/lib/cache/inbox-cache'

describe('inbox cache', () => {
  let dir: string
  const previous: Record<string, string | undefined> = {}

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'inbox-cache-'))
    for (const key of [
      'INBOX_CACHE_DIR',
      'INBOX_CACHE_ENABLED',
      'NEXT_PUBLIC_INBOX_CACHE_ENABLED',
      'INBOX_CACHE_TTL_SECONDS',
      'NEXT_PUBLIC_INBOX_CACHE_TTL_SECONDS',
      'INBOX_LIST_LIMIT',
    ]) {
      previous[key] = process.env[key]
    }
    process.env.INBOX_CACHE_DIR = dir
    delete process.env.INBOX_CACHE_ENABLED
    delete process.env.NEXT_PUBLIC_INBOX_CACHE_ENABLED
    delete process.env.INBOX_CACHE_TTL_SECONDS
    delete process.env.NEXT_PUBLIC_INBOX_CACHE_TTL_SECONDS
    delete process.env.INBOX_LIST_LIMIT
    resetInboxCacheMemory()
    resetInboxCacheStats()
  })

  afterEach(() => {
    vi.useRealTimers()
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    fs.rmSync(dir, { recursive: true, force: true })
  })

  it('serves a repeated read from memory and drops it after invalidation', async () => {
    let calls = 0
    const load = () => withInboxCache('inbox:list|owner', async () => {
      calls++
      return ['chat']
    })

    await expect(load()).resolves.toEqual(['chat'])
    await expect(load()).resolves.toEqual(['chat'])
    expect(calls).toBe(1)
    expect(getInboxCacheStats().hits).toBe(1)

    invalidateInboxCache()
    await expect(load()).resolves.toEqual(['chat'])
    expect(calls).toBe(2)
  })

  it('expires entries within the hard cap of a few seconds', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-11-30T00:00:00Z'))
    process.env.INBOX_CACHE_TTL_SECONDS = '30'
    expect(inboxCacheTtlMs()).toBe(5000)

    let calls = 0
    const load = () => withInboxCache('inbox:thread|1', async () => {
      calls++
      return { id: calls }
    })

    await load()
    vi.setSystemTime(new Date('2026-11-30T00:00:04Z'))
    await load()
    expect(calls).toBe(1)

    vi.setSystemTime(new Date('2026-11-30T00:00:06Z'))
    await load()
    expect(calls).toBe(2)
  })

  it('does not store anything when the flag is off', async () => {
    process.env.INBOX_CACHE_ENABLED = 'false'
    expect(isInboxCacheEnabled()).toBe(false)

    let calls = 0
    const load = () => withInboxCache('inbox:unread|agent', async () => ++calls)

    expect(await load()).toBe(1)
    expect(await load()).toBe(2)
    expect(getInboxCacheStats().bypassed).toBe(2)
    expect(getInboxCacheStats().sets).toBe(0)
  })

  it('turns off immediately when the DISABLED file appears', async () => {
    let calls = 0
    await withInboxCache('inbox:list|flag', async () => {
      calls++
      return 'fresh'
    })
    expect(calls).toBe(1)

    fs.writeFileSync(path.join(dir, 'DISABLED'), '')
    expect(isInboxCacheEnabled()).toBe(false)
    await withInboxCache('inbox:list|flag', async () => {
      calls++
      return 'db'
    })
    expect(calls).toBe(2)
  })

  it('drops entries when the WhatsApp service bumps the shared generation file', async () => {
    let calls = 0
    const load = () => withInboxCache('inbox:list|shared', async () => {
      calls++
      return calls
    })

    expect(await load()).toBe(1)
    expect(await load()).toBe(1)

    bumpFromWhatsappService()
    expect(await load()).toBe(2)
  })

  it('applies the runtime flag used by an open browser tab', async () => {
    applyInboxCacheRuntimeConfig({ enabled: false, ttlMs: 3000 })
    expect(isInboxCacheEnabled()).toBe(false)
    let calls = 0
    await withInboxCache('inbox:list|runtime', async () => {
      calls++
      return true
    })
    await withInboxCache('inbox:list|runtime', async () => {
      calls++
      return true
    })
    expect(calls).toBe(2)
  })

  it('sanitizes search text and clamps the list size', () => {
    expect(sanitizeInboxSearch('  John Doe, (vip) ')).toBe('John%Doe%vip')
    expect(sanitizeInboxSearch('%%%')).toBe('')
    process.env.INBOX_LIST_LIMIT = '9999'
    expect(inboxListLimit()).toBe(500)
    process.env.INBOX_LIST_LIMIT = '0'
    expect(inboxListLimit()).toBe(1)
  })
})

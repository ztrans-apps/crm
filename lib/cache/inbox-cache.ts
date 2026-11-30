/**
 * In-process Inbox cache.
 *
 * No Redis and no other external service. Entries live in memory with a
 * short TTL (default 3s, hard cap 5s) so a missed invalidation cannot hide
 * a new message for more than a few seconds.
 *
 * Processes on the same machine (Next.js and the WhatsApp service) share a
 * generation file under INBOX_CACHE_DIR. Bumping that file drops every
 * other process's entries on the next read.
 *
 * Turn the cache off without a code change:
 *   INBOX_CACHE_ENABLED=false
 *   NEXT_PUBLIC_INBOX_CACHE_ENABLED=false
 * or create the file <INBOX_CACHE_DIR>/DISABLED (default .inbox-cache/DISABLED).
 * The disable file is checked on every server read. Reload the Inbox page
 * so an already-open browser tab picks the flag up.
 */

const DEFAULT_TTL_MS = 3_000
const MIN_TTL_MS = 500
const MAX_TTL_MS = 5_000
const MAX_ENTRIES = 500

export interface InboxCacheStats {
  hits: number
  misses: number
  sets: number
  invalidations: number
  bypassed: number
}

interface CacheEntry<T> {
  value: T
  expiresAt: number
  generation: number
}

const memory = new Map<string, CacheEntry<unknown>>()
const stats: InboxCacheStats = {
  hits: 0,
  misses: 0,
  sets: 0,
  invalidations: 0,
  bypassed: 0,
}

let generation = 0
let runtimeOverride: boolean | null = null
let runtimeTtlMs: number | null = null

function nodeRequire(name: string): any {
  if (typeof window !== 'undefined') return null
  try {
    const req = Function('return typeof require !== "undefined" ? require : null')()
    if (req) return req(name)
  } catch {
    // ESM bundles do not define require. Fall through.
  }
  try {
    const getBuiltin = (process as NodeJS.Process & { getBuiltinModule?: (id: string) => any }).getBuiltinModule
    if (typeof getBuiltin !== 'function') return null
    const { createRequire } = getBuiltin.call(process, 'module')
    return createRequire(`${process.cwd()}/package.json`)(name)
  } catch {
    return null
  }
}

export function inboxCacheDir(): string | null {
  if (typeof window !== 'undefined') return null
  if (process.env.INBOX_CACHE_DIR) return process.env.INBOX_CACHE_DIR
  const path = nodeRequire('path')
  if (!path || typeof process.cwd !== 'function') return null
  return path.join(process.cwd(), '.inbox-cache')
}

function generationFile(): string | null {
  const dir = inboxCacheDir()
  if (!dir) return null
  const path = nodeRequire('path')
  if (!path) return null
  return path.join(dir, 'generation')
}

function envSaysDisabled(): boolean {
  const raw = process.env.INBOX_CACHE_ENABLED ?? process.env.NEXT_PUBLIC_INBOX_CACHE_ENABLED
  if (raw == null || String(raw).trim() === '') return false
  return /^(0|false|off|no)$/i.test(String(raw).trim())
}

function disableFileExists(): boolean {
  const dir = inboxCacheDir()
  if (!dir) return false
  const fs = nodeRequire('fs')
  const path = nodeRequire('path')
  if (!fs || !path) return false
  try {
    return fs.existsSync(path.join(dir, 'DISABLED'))
  } catch {
    return false
  }
}

export function isInboxCacheEnabled(): boolean {
  // The browser applies this after reading /api/chat/inbox-cache/config.
  // Server code never sets it, so env and the DISABLED file still win there.
  if (runtimeOverride !== null) {
    return runtimeOverride
  }
  if (envSaysDisabled()) return false
  if (disableFileExists()) return false
  return true
}

function clampTtl(ms: number): number {
  if (!Number.isFinite(ms)) return DEFAULT_TTL_MS
  return Math.min(MAX_TTL_MS, Math.max(MIN_TTL_MS, ms))
}

export function inboxCacheTtlMs(): number {
  if (typeof window !== 'undefined' && runtimeTtlMs != null) {
    return clampTtl(runtimeTtlMs)
  }
  const raw = process.env.INBOX_CACHE_TTL_SECONDS ?? process.env.NEXT_PUBLIC_INBOX_CACHE_TTL_SECONDS
  if (raw == null || String(raw).trim() === '') return DEFAULT_TTL_MS
  const seconds = Number(raw)
  if (!Number.isFinite(seconds)) return DEFAULT_TTL_MS
  return clampTtl(seconds * 1000)
}

export function inboxListLimit(): number {
  const raw = process.env.INBOX_LIST_LIMIT ?? process.env.NEXT_PUBLIC_INBOX_LIST_LIMIT ?? '200'
  const n = Number(raw)
  if (!Number.isFinite(n)) return 200
  return Math.min(500, Math.max(1, Math.floor(n)))
}

/**
 * Collapse a user search into a PostgREST-safe ilike fragment.
 * Spaces become wildcards so "john doe" still matches. Empty means "no search".
 */
export function sanitizeInboxSearch(query?: string | null): string {
  if (!query) return ''
  const cleaned = query
    .trim()
    .slice(0, 80)
    .replace(/[%_\\,()"']/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  return cleaned.replace(/ /g, '%')
}

export function inboxCacheKey(scope: string, ...parts: Array<string | number | null | undefined>): string {
  const rest = parts.map((part) => String(part ?? '').trim().toLowerCase()).join('|')
  return `inbox:${scope}|${rest}`
}

export function getInboxCacheStats(): InboxCacheStats {
  return { ...stats }
}

export function resetInboxCacheStats(): void {
  stats.hits = 0
  stats.misses = 0
  stats.sets = 0
  stats.invalidations = 0
  stats.bypassed = 0
}

function readDiskGeneration(): number | null {
  const file = generationFile()
  if (!file) return null
  const fs = nodeRequire('fs')
  if (!fs) return null
  try {
    const raw = fs.readFileSync(file, 'utf8')
    const n = parseInt(String(raw).trim(), 10)
    return Number.isFinite(n) ? n : null
  } catch {
    return null
  }
}

function writeDiskGeneration(value: number): void {
  const file = generationFile()
  if (!file) return
  const fs = nodeRequire('fs')
  const path = nodeRequire('path')
  if (!fs || !path) return
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, String(value))
  } catch {
    // Cache must never break a message write.
  }
}

function syncFromDisk(): void {
  const disk = readDiskGeneration()
  if (disk == null) return
  if (disk !== generation) {
    memory.clear()
    generation = disk
  }
}

function pruneMemory(): void {
  if (memory.size <= MAX_ENTRIES) return
  const overflow = memory.size - MAX_ENTRIES
  const keys = memory.keys()
  for (let i = 0; i < overflow; i++) {
    const next = keys.next()
    if (next.done) break
    memory.delete(next.value)
  }
}

export function invalidateInboxCache(): void {
  memory.clear()
  stats.invalidations++
  if (!isInboxCacheEnabled()) return
  const disk = readDiskGeneration()
  if (disk != null && disk > generation) generation = disk
  generation += 1
  writeDiskGeneration(generation)
}

export function applyInboxCacheRuntimeConfig(config: { enabled: boolean; ttlMs?: number }): void {
  runtimeOverride = config.enabled
  if (typeof config.ttlMs === 'number') runtimeTtlMs = config.ttlMs
  if (!config.enabled) memory.clear()
}

export async function withInboxCache<T>(
  key: string,
  fetcher: () => Promise<T>,
  ttlMs?: number
): Promise<T> {
  if (!isInboxCacheEnabled()) {
    stats.bypassed++
    return fetcher()
  }

  syncFromDisk()
  const now = Date.now()
  const hit = memory.get(key)
  if (hit && hit.expiresAt > now && hit.generation === generation) {
    stats.hits++
    return hit.value as T
  }

  stats.misses++
  const generationAtStart = generation
  const value = await fetcher()

  if (!isInboxCacheEnabled()) return value
  syncFromDisk()
  const storeGeneration = generation === generationAtStart ? generation : generationAtStart
  memory.set(key, {
    value,
    expiresAt: Date.now() + (ttlMs ?? inboxCacheTtlMs()),
    generation: storeGeneration,
  })
  stats.sets++
  pruneMemory()
  return value
}

/** Test helper. Drops memory and the in-process generation. Does not delete the shared file. */
export function resetInboxCacheMemory(): void {
  memory.clear()
  generation = 0
  runtimeOverride = null
  runtimeTtlMs = null
}

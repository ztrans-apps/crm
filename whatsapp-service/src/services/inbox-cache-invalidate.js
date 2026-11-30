/**
 * Bump the shared Inbox cache generation.
 *
 * The WhatsApp service does not read the cache. It only tells the Next.js
 * process that messages, chats, contacts, or statuses changed. This file
 * never touches the WhatsApp socket, auth state, or reconnect path.
 * Failures are swallowed so a cache problem cannot drop a message.
 */
import fs from 'fs'
import path from 'path'
import { fileURLToPath } from 'url'
import { dirname } from 'path'

const __filename = fileURLToPath(import.meta.url)
const __dirname = dirname(__filename)

function cacheDir() {
  if (process.env.INBOX_CACHE_DIR) return process.env.INBOX_CACHE_DIR
  return path.join(__dirname, '..', '..', '..', '.inbox-cache')
}

function cacheDisabled() {
  const raw = process.env.INBOX_CACHE_ENABLED ?? process.env.NEXT_PUBLIC_INBOX_CACHE_ENABLED
  if (raw != null && /^(0|false|off|no)$/i.test(String(raw).trim())) return true
  try {
    return fs.existsSync(path.join(cacheDir(), 'DISABLED'))
  } catch {
    return false
  }
}

export function invalidateInboxCache() {
  try {
    if (cacheDisabled()) return
    const dir = cacheDir()
    const file = path.join(dir, 'generation')
    fs.mkdirSync(dir, { recursive: true })
    let next = 1
    try {
      const current = parseInt(fs.readFileSync(file, 'utf8'), 10)
      if (Number.isFinite(current)) next = current + 1
    } catch {
      // First bump on this machine.
    }
    fs.writeFileSync(file, String(next))
  } catch {
    // Never let cache invalidation affect message delivery.
  }
}

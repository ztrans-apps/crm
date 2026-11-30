'use client'

import { useEffect } from 'react'
import { applyInboxCacheRuntimeConfig } from '@/lib/cache/inbox-cache'

/**
 * Loads the Inbox cache flag once per page load.
 * An open tab picks up INBOX_CACHE_ENABLED or .inbox-cache/DISABLED after reload.
 */
export default function InboxCacheConfig() {
  useEffect(() => {
    let cancelled = false
    fetch('/api/chat/inbox-cache/config', { cache: 'no-store' })
      .then((response) => (response.ok ? response.json() : null))
      .then((config) => {
        if (cancelled || !config || typeof config.enabled !== 'boolean') return
        applyInboxCacheRuntimeConfig({
          enabled: config.enabled,
          ttlMs: typeof config.ttlMs === 'number' ? config.ttlMs : undefined,
        })
      })
      .catch(() => {
        // Keep the default. A failed config read must not break the Inbox.
      })
    return () => {
      cancelled = true
    }
  }, [])

  return null
}

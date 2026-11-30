import { NextResponse } from 'next/server'
import { inboxCacheTtlMs, isInboxCacheEnabled } from '@/lib/cache/inbox-cache'

export const dynamic = 'force-dynamic'
export const runtime = 'nodejs'

/**
 * Runtime Inbox cache switch. Read on each request so INBOX_CACHE_ENABLED
 * and the .inbox-cache/DISABLED file take effect without a rebuild.
 */
export function GET() {
  return NextResponse.json(
    {
      enabled: isInboxCacheEnabled(),
      ttlMs: inboxCacheTtlMs(),
    },
    {
      headers: {
        'Cache-Control': 'no-store',
      },
    }
  )
}

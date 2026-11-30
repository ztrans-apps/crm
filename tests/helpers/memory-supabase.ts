/**
 * Tiny Supabase stand-in for Inbox query tests.
 * Counts round-trips and can add a per-query delay so N+1 shows up in timings.
 */

export interface MemorySupabaseOptions {
  latencyMs?: number
  perRowMs?: number
  joinWeight?: number
}

export interface MemorySupabaseStats {
  queryCount: number
  rowsReturned: number
  simulatedMs: number
}

type Tables = Record<string, Array<Record<string, any>>>

function splitTop(expr: string): string[] {
  const parts: string[] = []
  let current = ''
  let depth = 0
  for (const char of expr) {
    if (char === '(') depth++
    if (char === ')' ) depth = Math.max(0, depth - 1)
    if (char === ',' && depth === 0) {
      parts.push(current)
      current = ''
      continue
    }
    current += char
  }
  if (current) parts.push(current)
  return parts
}

function matchPart(row: Record<string, any>, part: string): boolean {
  const trimmed = part.trim()
  if (trimmed.startsWith('and(') && trimmed.endsWith(')')) {
    return splitTop(trimmed.slice(4, -1)).every((piece) => matchPart(row, piece))
  }

  const ilike = trimmed.match(/^([A-Za-z0-9_]+)\.ilike\.%([\s\S]*)%$/)
  if (ilike) {
    const value = String(row[ilike[1]] ?? '').toLowerCase()
    const chunks = ilike[2].toLowerCase().split('%').filter(Boolean)
    return chunks.every((chunk) => value.includes(chunk))
  }

  const inn = trimmed.match(/^([A-Za-z0-9_]+)\.in\.\((.*)\)$/)
  if (inn) {
    const items = inn[2].split(',').filter(Boolean)
    return items.includes(String(row[inn[1]]))
  }

  const eq = trimmed.match(/^([A-Za-z0-9_]+)\.eq\.(.+)$/)
  if (eq) return String(row[eq[1]] ?? '') === eq[2]

  const isNull = trimmed.match(/^([A-Za-z0-9_]+)\.is\.null$/)
  if (isNull) return row[isNull[1]] == null

  return false
}

function matchOr(row: Record<string, any>, expr: string): boolean {
  return splitTop(expr).some((part) => matchPart(row, part))
}

function hydrateConversation(row: Record<string, any>, tables: Tables) {
  const contact = (tables.contacts || []).find((item) => item.id === row.contact_id) || null
  const labels = (tables.conversation_labels || [])
    .filter((item) => item.conversation_id === row.id)
    .map((item) => ({
      ...item,
      label: (tables.labels || []).find((label) => label.id === item.label_id) || null,
    }))
  const whatsappSession = (tables.whatsapp_sessions || []).find((item) => item.id === row.whatsapp_session_id) || null
  const assignedAgent = (tables.profiles || []).find((item) => item.id === row.assigned_to) || null
  return {
    ...row,
    contact,
    labels,
    whatsapp_session: whatsappSession,
    assigned_agent: assignedAgent,
  }
}

export function createMemorySupabase(tables: Tables, options: MemorySupabaseOptions = {}) {
  const stats: MemorySupabaseStats = {
    queryCount: 0,
    rowsReturned: 0,
    simulatedMs: 0,
  }
  const latencyMs = options.latencyMs ?? 0
  const perRowMs = options.perRowMs ?? 0
  const joinWeight = options.joinWeight ?? 4

  async function account(selectText: string, rowCount: number) {
    const weight = selectText.includes('contact:') || selectText.includes('labels:') ? joinWeight : 1
    const delay = latencyMs + rowCount * perRowMs * weight
    stats.queryCount++
    stats.rowsReturned += rowCount
    stats.simulatedMs += delay
    if (delay > 0) {
      await new Promise((resolve) => setTimeout(resolve, delay))
    }
  }

  function from(table: string) {
    const filters: Array<(row: Record<string, any>) => boolean> = []
    let selectText = '*'
    let orderCol: string | null = null
    let orderAsc = true
    let limitN: number | null = null
    let rangeBounds: [number, number] | null = null

    const builder: any = {
      select(columns?: string) {
        selectText = columns || '*'
        return builder
      },
      eq(column: string, value: unknown) {
        filters.push((row) => row[column] === value)
        return builder
      },
      in(column: string, values: unknown[]) {
        const allowed = new Set(values)
        filters.push((row) => allowed.has(row[column]))
        return builder
      },
      is(column: string, value: unknown) {
        filters.push((row) => (value === null ? row[column] == null : row[column] === value))
        return builder
      },
      or(expression: string) {
        filters.push((row) => matchOr(row, expression))
        return builder
      },
      ilike(column: string, pattern: string) {
        const needle = pattern.replace(/%/g, '').toLowerCase()
        filters.push((row) => String(row[column] ?? '').toLowerCase().includes(needle))
        return builder
      },
      order(column: string, opts?: { ascending?: boolean }) {
        orderCol = column
        orderAsc = opts?.ascending !== false
        return builder
      },
      limit(count: number) {
        limitN = count
        return builder
      },
      range(fromIndex: number, toIndex: number) {
        rangeBounds = [fromIndex, toIndex]
        return builder
      },
      gte() {
        return builder
      },
      lte() {
        return builder
      },
      gt(column: string, value: number) {
        filters.push((row) => Number(row[column] ?? 0) > value)
        return builder
      },
      like() {
        return builder
      },
      maybeSingle() {
        return finish(true)
      },
      single() {
        return finish(true)
      },
      then(resolve: (value: { data: any; error: null }) => void, reject?: (reason: unknown) => void) {
        return finish(false).then(resolve, reject)
      },
    }

    async function finish(single: boolean) {
      let rows = (tables[table] || []).filter((row) => filters.every((filter) => filter(row)))
      if (orderCol) {
        const column = orderCol
        rows = [...rows].sort((a, b) => {
          const av = a[column] ?? ''
          const bv = b[column] ?? ''
          if (av < bv) return orderAsc ? -1 : 1
          if (av > bv) return orderAsc ? 1 : -1
          return 0
        })
      }
      if (rangeBounds) rows = rows.slice(rangeBounds[0], rangeBounds[1] + 1)
      else if (limitN != null) rows = rows.slice(0, limitN)

      if (table === 'conversations' && (selectText.includes('contact:') || selectText.includes('contacts!'))) {
        rows = rows
          .map((row) => hydrateConversation(row, tables))
          .filter((row) => !selectText.includes('contacts!inner') || row.contact)
      }

      await account(selectText, single ? (rows[0] ? 1 : 0) : rows.length)
      return { data: single ? rows[0] ?? null : rows, error: null }
    }

    return builder
  }

  return {
    from,
    stats,
    resetStats() {
      stats.queryCount = 0
      stats.rowsReturned = 0
      stats.simulatedMs = 0
    },
  }
}

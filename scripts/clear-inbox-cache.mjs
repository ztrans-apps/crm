import fs from 'fs'
import path from 'path'

const dir = process.env.INBOX_CACHE_DIR || path.join(process.cwd(), '.inbox-cache')

fs.rmSync(dir, { recursive: true, force: true })
console.log(`Inbox cache cleared: ${dir}`)

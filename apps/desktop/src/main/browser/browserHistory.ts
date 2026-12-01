import { join } from 'path'
import { existsSync, mkdirSync, readFileSync, writeFileSync, unlinkSync } from 'fs'
import { createHash } from 'crypto'

export interface HistoryEntry {
  url: string
  title: string
  ts: number
}

export interface HistoryData {
  lastUrl?: string
  entries: HistoryEntry[]
}

const CAP = 200

/**
 * Generate collision-free key for bot history file.
 * Uses SHA256 hash to prevent collisions between similar botIds (e.g., bot-a:1 vs bot-a/1).
 * Format: slug-{sha256(id).slice(0,8)} where slug is sanitized ID (max 32 chars).
 */
function botHistoryKey(botId?: string | null): string {
  // Normalize: trim whitespace, fallback to 'default'
  const id = typeof botId === 'string' && botId.trim() ? botId.trim() : 'default'
  if (id === 'default') {
    return 'default'
  }
  // Create slug from sanitized ID (max 32 chars)
  const slug = id.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 32)
  // Add SHA256 hash suffix to prevent collisions
  const hash = createHash('sha256').update(id).digest('hex').slice(0, 8)
  return `${slug}-${hash}`
}

function historyPath(botId?: string | null): string | null {
  const root = process.env.FATIAO_DATA_ROOT
  if (!root) return null
  const key = botHistoryKey(botId)
  if (key === 'default') {
    return join(root, 'browser/history.json')
  }
  return join(root, `browser/history-${key}.json`)
}

function load(botId?: string | null): HistoryData {
  const p = historyPath(botId)
  if (!p) return { entries: [] }
  try {
    if (!existsSync(p)) return { entries: [] }
    const raw = JSON.parse(readFileSync(p, 'utf8')) as Partial<HistoryData>
    const entries = Array.isArray(raw.entries)
      ? raw.entries.filter(
          (e): e is HistoryEntry =>
            !!e && typeof e.url === 'string' && typeof e.title === 'string' && typeof e.ts === 'number'
        )
      : []
    return {
      lastUrl: typeof raw.lastUrl === 'string' ? raw.lastUrl : undefined,
      entries,
    }
  } catch {
    return { entries: [] }
  }
}

function save(data: HistoryData, botId?: string | null): void {
  const root = process.env.FATIAO_DATA_ROOT
  const p = historyPath(botId)
  if (!root || !p) return
  try {
    // mkdir jail: only ever create dataRoot/browser, never cwd or anything else
    mkdirSync(join(root, 'browser'), { recursive: true })
    writeFileSync(p, JSON.stringify(data), 'utf8')
  } catch {
    // history is best-effort; never throw into navigation
  }
}

export function upsert(entry: HistoryEntry & { botId?: string }): void {
  const botId = entry.botId ?? 'default'
  const data = load(botId)
  data.entries = [entry, ...data.entries.filter((e) => e.url !== entry.url)].slice(0, CAP)
  save(data, botId)
}

export function setLastUrl(url: string, botId?: string): void {
  const data = load(botId)
  data.lastUrl = url
  save(data, botId)
}

export function getLastUrl(botId?: string): string | null {
  return load(botId).lastUrl ?? null
}

export function listHistory(limit?: number, botId?: string): HistoryEntry[] {
  const data = load(botId)
  const entries = data.entries.slice(0, limit ?? data.entries.length)
  return entries
}

export function clearHistory(botId?: string): void {
  const p = historyPath(botId)
  if (!p) return
  try {
    const key = botHistoryKey(botId)
    if (key === 'default') {
      // For 'default', overwrite with empty entries
      writeFileSync(p, JSON.stringify({ entries: [] }), 'utf8')
    } else {
      // For non-default bots, delete the file entirely
      unlinkSync(p)
    }
  } catch {
    // ignore
  }
}

export const browserHistory = {
  historyPath,
  load,
  upsert,
  setLastUrl,
  getLastUrl,
}

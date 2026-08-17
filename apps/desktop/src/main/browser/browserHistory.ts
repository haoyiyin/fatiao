import { join } from 'path'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs'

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

function historyPath(): string | null {
  const root = process.env.FATIAO_DATA_ROOT
  if (!root) return null
  return join(root, 'browser/history.json')
}

function load(): HistoryData {
  const p = historyPath()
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

function save(data: HistoryData): void {
  const root = process.env.FATIAO_DATA_ROOT
  const p = historyPath()
  if (!root || !p) return
  try {
    // mkdir jail: only ever create dataRoot/browser, never cwd or anything else
    mkdirSync(join(root, 'browser'), { recursive: true })
    writeFileSync(p, JSON.stringify(data), 'utf8')
  } catch {
    // history is best-effort; never throw into navigation
  }
}

export function upsert(entry: HistoryEntry): void {
  const data = load()
  data.entries = [entry, ...data.entries.filter((e) => e.url !== entry.url)].slice(0, CAP)
  save(data)
}

export function setLastUrl(url: string): void {
  const data = load()
  data.lastUrl = url
  save(data)
}

export function getLastUrl(): string | null {
  return load().lastUrl ?? null
}

export const browserHistory = {
  historyPath,
  load,
  upsert,
  setLastUrl,
  getLastUrl,
}

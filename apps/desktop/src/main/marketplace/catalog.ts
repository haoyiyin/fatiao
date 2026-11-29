/**
 * catalog — which installed skills/plugins came from the shared Marketplace
 * (#265).
 *
 * The Marketplace page owns install/uninstall for BOTH kinds; a bot page owns
 * only that bot's on/off switches and may not delete what the catalog installed.
 * "In the catalog" therefore has to be answerable from disk without a network
 * round-trip, and has to be the SAME answer the two stores give elsewhere:
 *
 *  - `resources/workshop/catalog.json` (the bundled slug→itemId map) — anything
 *    we shipped or the workshop published for.
 * "Is in the catalog" is therefore a slug lookup in that bundled map, offline
 * and cheap. An installed copy whose slug never appears there (a local ./plugin
 * import, a hand-placed skill) belongs to whoever installed it and keeps its
 * delete button on the bot page.
 */
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'

export type CatalogLists = { skills: Set<string>; plugins: Set<string> }

let cache: CatalogLists | null = null

/** This file's dir under ESM (the repo builds main as ESM). */
const HERE: string = import.meta.dirname ?? process.cwd()

function parse(raw: string): CatalogLists | null {
  let json: unknown
  try {
    json = JSON.parse(raw)
  } catch {
    return null
  }
  if (json === null || typeof json !== 'object' || Array.isArray(json)) return null
  const obj = json as Record<string, unknown>
  if (obj.version !== 1) return null
  const out: CatalogLists = { skills: new Set(), plugins: new Set() }
  for (const kind of ['skills', 'plugins'] as const) {
    const bucket = obj[kind]
    if (bucket === null || typeof bucket !== 'object' || Array.isArray(bucket)) continue
    for (const slug of Object.keys(bucket as Record<string, unknown>)) out[kind].add(slug)
  }
  return out
}

/** Bundled catalog slugs, or empty sets when absent/corrupt startup, not fatal. */
export function bundledCatalog(
  read: { existsAt?: (p: string) => boolean; readTextAt?: (p: string) => string; resourcesPath?: string; selfDir?: string; cwd?: string } = {},
): CatalogLists {
  const existsAt = read.existsAt ?? existsSync
  const readTextAt = read.readTextAt ?? ((p: string) => readFileSync(p, 'utf-8'))
  const processResourcesPath = read.resourcesPath ?? process.resourcesPath
  const selfDir = read.selfDir ?? HERE
  const cwd = read.cwd ?? process.cwd()
  if (cache) return cache
  const candidates: string[] = []
  if (processResourcesPath) candidates.push(join(processResourcesPath, 'workshop', 'catalog.json'))
  for (const base of [cwd, selfDir]) {
    let cur = resolve(base)
    for (let i = 0; i < 12; i++) {
      candidates.push(join(cur, 'resources', 'workshop', 'catalog.json'))
      const parent = dirname(cur)
      if (parent === cur) break
      cur = parent
    }
  }
  for (const p of candidates) {
    if (!existsAt(p)) continue
    try {
      const parsed = parse(readTextAt(p))
      if (parsed) return (cache = parsed)
    } catch {
      // next candidate
    }
  }
  return (cache = { skills: new Set(), plugins: new Set() })
}

/** Test seam: forget the memoized read. */
export function __resetBundledCatalog(): void {
  cache = null
}

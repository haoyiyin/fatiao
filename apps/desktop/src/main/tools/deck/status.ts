/**
 * `deck.status` engine probe (L1). Cheap, idempotent, and — the whole point — it must NEVER throw:
 * if anything is off it returns `ok:true` with `degraded:true` and a `reason`, so the skill can
 * report once and stop instead of trying a different route (G2).
 *
 * Reports: engine availability (Electron hidden window), the resolved skillRoot, and the deck
 * catalog counts (themes / families comes from L3's `deckCatalog()` when present, else a directory
 * count fallback).
 */
import { existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { getCurrentAgentSessionId } from '../../agent/runContext'
import { resolveSessionCwd } from '../../session/store'
import { probeEngine } from './render'

export interface DeckStatus {
  ok: true
  degraded: boolean
  reason?: string
  engine: { available: boolean; reason?: string }
  dataRoot: string | null
  cwd: string | null
  skillRoot: string | null
  catalog: {
    themes: number
    families: number
    familySlots: number
    source: 'plan' | 'directory'
    themeNames?: string[]
  }
  assets: { baseCss: boolean; themeCss: boolean; fontsCss: boolean; runtimeJs: boolean }
}

function countFiles(dir: string, suffix: string): number {
  try {
    return readdirSync(dir).filter((n) => n.endsWith(suffix)).length
  } catch {
    return 0
  }
}

function listFiles(dir: string, suffix: string): string[] {
  try {
    return readdirSync(dir).filter((n) => n.endsWith(suffix))
  } catch {
    return []
  }
}

function hasSkill(skillRoot: string): boolean {
  try {
    return existsSync(join(skillRoot, 'SKILL.md'))
  } catch {
    return false
  }
}

/** Installed skill first (dataRoot), then the bundled copy that `seedBundledSkills` copied from. */
function findSkillRoot(dataRoot: string | null): string | null {
  const candidates: string[] = []
  if (dataRoot) candidates.push(join(dataRoot, 'agent', 'skills', 'fatiao-slides'))
  if (typeof process.resourcesPath === 'string') candidates.push(join(process.resourcesPath, 'skills', 'fatiao-slides'))
  if (typeof process.cwd === 'function') {
    candidates.push(join(process.cwd(), 'resources', 'skills', 'fatiao-slides'))
    candidates.push(join(process.cwd(), 'apps', 'desktop', 'resources', 'skills', 'fatiao-slides'))
  }
  // CJS-only: the packaged main bundle defines it, an ESM loader does not. Guarded because
  // deck.status promises never to throw — an unguarded __dirname would reject the whole call
  // in any ESM context (probe/selfcheck), which is exactly the failure the tool exists to avoid.
  let dir: string | null = null
  try {
    dir = __dirname
  } catch {
    /* no __dirname (ESM) — the dataRoot/resourcesPath/cwd candidates above already cover it */
  }
  while (dir != null) {
    candidates.push(join(dir, 'resources', 'skills', 'fatiao-slides'))
    const parent = join(dir, '..')
    if (parent === dir) break
    dir = parent
  }
  for (const c of candidates) {
    if (hasSkill(c)) return c
  }
  return null
}

export async function deckStatus(): Promise<DeckStatus> {
  const dataRoot = process.env['FATIAO_DATA_ROOT'] ?? null
  let cwd: string | null = null
  try {
    const sid = getCurrentAgentSessionId()
    if (sid && dataRoot) cwd = resolveSessionCwd(sid, dataRoot)
  } catch {
    cwd = null
  }

  const engine = await probeEngine()
  const skillRoot = findSkillRoot(dataRoot)
  const assets = {
    baseCss: false,
    themeCss: false,
    fontsCss: false,
    runtimeJs: false,
  }
  let catalog: DeckStatus['catalog'] = { themes: 0, families: 0, familySlots: 0, source: 'directory' }
  const reasons: string[] = []
  if (!engine.available) reasons.push(`engine unavailable: ${engine.reason ?? 'unknown'}`)

  if (!skillRoot) {
    reasons.push('fatiao-slides skill not found on disk')
  } else {
    assets.baseCss = existsSync(join(skillRoot, 'assets', 'base.css'))
    assets.fontsCss = existsSync(join(skillRoot, 'assets', 'fonts.css'))
    assets.runtimeJs = existsSync(join(skillRoot, 'assets', 'runtime.js'))
    const themeNames = listFiles(join(skillRoot, 'assets', 'themes'), '.css').map((n) => n.replace(/\.css$/, ''))
    assets.themeCss = themeNames.length > 0
    catalog = {
      themes: themeNames.length,
      families: countFiles(join(skillRoot, 'templates', 'single-page'), '.html'),
      familySlots: countFiles(join(skillRoot, 'templates', 'slots'), '.json'),
      source: 'directory',
      themeNames,
    }
    try {
      // L3 owns the catalog; when it is present it is the authority (themes 52 / families 37).
      const plan = (await import('./plan')) as { deckCatalog?: () => { themes: string[]; families: { slug: string }[] } }
      if (typeof plan.deckCatalog === 'function') {
        const cat = plan.deckCatalog()
        catalog = {
          themes: cat.themes.length,
          families: cat.families.length,
          familySlots: catalog.familySlots,
          source: 'plan',
          themeNames: cat.themes,
        }
      }
    } catch {
      /* catalog not on disk yet — the directory count above stands */
    }
  }

  return {
    ok: true,
    degraded: reasons.length > 0,
    ...(reasons.length > 0 ? { reason: reasons.join('; ') } : {}),
    engine,
    dataRoot,
    cwd,
    skillRoot,
    catalog,
    assets,
  }
}

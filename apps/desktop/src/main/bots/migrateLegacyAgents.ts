// bots/migrateLegacyAgents.ts — adopt a retired `agents` pack install (#251).
//
// The standalone `agents` pack owned its own bot registry
// (`<pack>/data/agents.json`), its own per-agent skill tree, its own memory and
// cron stores and its own channel bindings + credentials. #251 merged all of that
// into the HOST, so an install that used the pack has data the new UI cannot see
// until it is adopted. This module adopts it — ONCE, ADDITIVELY, WITHOUT MOVING OR
// DELETING A SINGLE LEGACY BYTE.
//
// THE RULES (each one is a way this could destroy user data if ignored):
//
//   1. IDEMPOTENT. A marker `<dataRoot>/bots/.legacy-agents-migrated.json` is
//      written only after a complete pass; a second call returns
//      `reason:'already-migrated'` and touches nothing.
//   2. NON-DESTRUCTIVE. The legacy tree is READ and COPIED. Nothing is renamed,
//      truncated or removed here — a user who rolls back to an older build still
//      finds their agents, skills, memory and channel tokens exactly where they
//      were.
//   3. NEVER OVERWRITES A HOST BOT. If `bots/<botId>` already exists in
//      `bots.json`, that agent is SKIPPED (`skipped[]`), full stop. The host
//      record is the truth; a stale legacy copy must not resurrect an old name.
//   4. NO FILE IS CLOBBERED ON COPY. Every copy is "write only when the
//      destination file does not exist", so a half-finished earlier pass (or a
//      marker that never got written) can be re-run safely.
//   5. `reuseFatiaoSkills` IS DROPPED. Per-bot skill resolution is fail-closed to
//      the bot's OWN `skills/` directory; the pack's "also load the global set"
//      switch has no equivalent and copying the factory tree in would be exactly
//      the silent fallback the merge removed. The legacy value is preserved in
//      the provenance record so support can see what the user had asked for.
//
// WHAT LANDS WHERE
//
//   <legacy>/data/agents.json
//     → one host bot per agent:  bots/<agentId>            (bots.json record)
//   <legacy>/data/agents/<id>/skills/**  + disabled.json
//     → bots/<botId>/skills/**                            (LIVE: the run reads this)
//   <legacy>/data/agents/<id>/memory.json
//     → bots/<botId>/memory/legacy-memory.json            (kept verbatim)
//   <legacy>/data/agents/<id>/jobs.json
//     → bots/<botId>/legacy/legacy-jobs.json              (kept verbatim)
//   <legacy>/data/agents/<id>/(the record)
//     → bots/<botId>/legacy/legacy-agent.json             (provenance)
//   <legacy>/data/bindings.json  [{agentId, channel, botId}]
//     → bots/channels/bindings.json [{botId, channel, accountId}]
//   <legacy>/data/channels/<channel>/bots.json
//     → bots/channels/<channel>/bots.json                 (account rows, merged)
//   <legacy>/data/channels/<channel>/accounts/<acc>/**
//     → bots/channels/<channel>/accounts/<acc>/**         (the credentials)
//
// Electron-free: the plain-node selfcheck drives this module directly.

import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

import { botMemoryDir, botSkillsDir, createBot, listBots, BOTS_DIR_NAME } from './store'
import { assertSafeBotId, BOT_NAME_MAX_CHARS, BOT_SOUL_MAX_CHARS } from './types'

// See `manager.ts`: the channel modules are plain-JS ports of the retired pack and
// intentionally untyped at this boundary. `channelStoreFile`/`writeBotShell` are
// re-used instead of rebuilding the `<channel>/bots.json` path a second time.
/* eslint-disable @typescript-eslint/no-explicit-any */
import * as channelsetModule from './channels/channelset.js'
import * as bindingsModule from './channels/bindings.js'

const { channelStoreFile, writeBotShell }: any = channelsetModule
const { isSafeAccountId, readBindings, writeBindings }: any = bindingsModule

export const LEGACY_MIGRATION_MARKER = '.legacy-agents-migrated.json'
export const LEGACY_MIGRATION_VERSION = 1

/** Where a retired pack's `data/` may live, newest layout first. */
export function legacyAgentsRoots(dataRoot: string): string[] {
  if (typeof dataRoot !== 'string' || !dataRoot.trim()) return []
  const pluginRoots = [join(dataRoot, 'agent', 'plugins'), join(dataRoot, 'plugins')]
  const out: string[] = []
  for (const pluginRoot of pluginRoots) {
    out.push(join(pluginRoot, 'agents'))
    // `seedPlugins.retireBundledSlugs` parks the installed dir as
    // `agents.retired`, `agents.retired-2`, … — the data rides along, so the
    // adoption must find it there too (retirement runs BEFORE the channel boot).
    try {
      for (const entry of readdirSync(pluginRoot)) {
        if (entry === 'agents') continue
        if (!entry.startsWith('agents.retired')) continue
        out.push(join(pluginRoot, entry))
      }
    } catch {
      /* no plugin root yet */
    }
  }
  // De-duplicate while keeping the order (a root can be listed twice).
  return [...new Set(out)]
}

export interface LegacyMigrationResult {
  /** True only when THIS call created at least one host bot. */
  migrated: boolean
  /** `no-legacy` | `already-migrated` | `migrated` | `partial` */
  reason: string
  /** Legacy dir actually read ('' when none). */
  source: string
  /** Host bot ids created by this call. */
  bots: string[]
  /** Legacy agent ids skipped because the host bot already existed. */
  skipped: string[]
  /** Channel ids whose bindings/credentials were adopted. */
  channels: string[]
  marker: string
  /** Non-fatal problems, one line each (never thrown). */
  warnings: string[]
}

function str(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

function readJson(file: string): unknown {
  try {
    return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : null
  } catch {
    return null
  }
}

/** Marker path for a data root. */
export function migrationMarkerPath(dataRoot: string): string {
  return join(dataRoot, BOTS_DIR_NAME, LEGACY_MIGRATION_MARKER)
}

function writeMarker(dataRoot: string, payload: Record<string, unknown>): string {
  const file = migrationMarkerPath(dataRoot)
  try {
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(
      file,
      JSON.stringify({ version: LEGACY_MIGRATION_VERSION, at: Date.now(), ...payload }, null, 2),
      'utf8',
    )
  } catch {
    /* best-effort: a read-only root simply re-runs the (idempotent) pass */
  }
  return file
}

/**
 * Copy `src` → `dest` recursively, NEVER overwriting an existing destination
 * file. Returns the number of files written (0 for an already-complete copy).
 */
function copyTreeNoClobber(src: string, dest: string): number {
  let written = 0
  let entries: string[]
  try {
    entries = readdirSync(src)
  } catch {
    return 0
  }
  try {
    mkdirSync(dest, { recursive: true })
  } catch {
    return 0
  }
  for (const name of entries) {
    const from = join(src, name)
    const to = join(dest, name)
    let isDir = false
    try {
      isDir = statSync(from).isDirectory()
    } catch {
      continue
    }
    if (isDir) {
      written += copyTreeNoClobber(from, to)
      continue
    }
    if (existsSync(to)) continue
    try {
      copyFileSync(from, to)
      written++
    } catch {
      /* a locked file is skipped; the next boot retries (nothing is deleted) */
    }
  }
  return written
}

/** Writes `dest` from `value` only when `dest` does not exist yet. */
function writeJsonNoClobber(dest: string, value: unknown): boolean {
  if (existsSync(dest)) return false
  try {
    mkdirSync(dirname(dest), { recursive: true })
    writeFileSync(dest, JSON.stringify(value, null, 2), 'utf8')
    return true
  } catch {
    return false
  }
}

const SAFE_SLUG = /^[a-z0-9]+(-[a-z0-9]+)*$/

/** Skills the bot may actually load: a directory carrying a `SKILL.md`. */
function skillSlugs(skillsRoot: string): string[] {
  try {
    return readdirSync(skillsRoot, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && SAFE_SLUG.test(entry.name))
      .filter((entry) => existsSync(join(skillsRoot, entry.name, 'SKILL.md')))
      .map((entry) => entry.name)
  } catch {
    return []
  }
}

/** One legacy agent record, normalized to what this migration will use. */
interface LegacyAgent {
  id: string
  name: string
  persona: string
  reuseFatiaoSkills: boolean
  replyProgress: string
  locale: string
  createdAt: number
  raw: Record<string, unknown>
}

function normalizeLegacyAgent(raw: unknown): LegacyAgent | null {
  if (!raw || typeof raw !== 'object') return null
  const r = raw as Record<string, unknown>
  const id = str(r.id).trim()
  if (!id) return null
  return {
    id,
    name: str(r.name).trim(),
    persona: str(r.persona),
    reuseFatiaoSkills: r.reuseFatiaoSkills === true,
    replyProgress: str(r.replyProgress) || 'verbose',
    locale: str(r.locale) || 'zh',
    createdAt: Number(r.createdAt) || 0,
    raw: r,
  }
}

function legacyAgents(dataDir: string): LegacyAgent[] {
  const doc = readJson(join(dataDir, 'agents.json')) as { agents?: unknown[] } | null
  const list = Array.isArray(doc?.agents) ? (doc?.agents as unknown[]) : []
  const seen = new Set<string>()
  const out: LegacyAgent[] = []
  for (const entry of list) {
    const agent = normalizeLegacyAgent(entry)
    if (!agent || seen.has(agent.id)) continue
    seen.add(agent.id)
    out.push(agent)
  }
  return out
}

function legacyBindings(dataDir: string): Array<{ agentId: string; channel: string; accountId: string }> {
  const doc = readJson(join(dataDir, 'bindings.json')) as { bindings?: unknown[] } | null
  const list = Array.isArray(doc?.bindings) ? (doc?.bindings as unknown[]) : []
  const out: Array<{ agentId: string; channel: string; accountId: string }> = []
  for (const entry of list) {
    if (!entry || typeof entry !== 'object') continue
    const row = entry as Record<string, unknown>
    const agentId = str(row.agentId).trim()
    const channel = str(row.channel).trim()
    const accountId = str(row.accountId).trim() || str(row.botId).trim()
    if (!agentId || !channel || !accountId) continue
    out.push({ agentId, channel, accountId })
  }
  return out
}

/** The data dir of the first candidate root that actually carries agents.json. */
export function findLegacyDataRoot(dataRoot: string): string {
  for (const root of legacyAgentsRoots(dataRoot)) {
    if (existsSync(join(root, 'data', 'agents.json'))) return join(root, 'data')
  }
  return ''
}

/**
 * Adopts a retired `agents` pack install into the host bot store.
 *
 * Never throws for legacy-data reasons (a corrupt `agents.json` reads as "no
 * agents"); a caller may `await` it during boot without a try/catch.
 */
export async function migrateLegacyAgents(dataRoot: string): Promise<LegacyMigrationResult> {
  const marker = migrationMarkerPath(dataRoot)
  const empty = (reason: string, source = ''): LegacyMigrationResult => ({
    migrated: false,
    reason,
    source,
    bots: [],
    skipped: [],
    channels: [],
    marker,
    warnings: [],
  })
  if (typeof dataRoot !== 'string' || !dataRoot.trim()) return empty('no-legacy')
  if (existsSync(marker)) return empty('already-migrated')

  const dataDir = findLegacyDataRoot(dataRoot)
  if (!dataDir) return empty('no-legacy')

  const agents = legacyAgents(dataDir)
  const bindings = legacyBindings(dataDir)
  if (agents.length === 0 && bindings.length === 0) {
    // Nothing to adopt. The marker is NOT written: a legacy dir that only holds a
    // config.json today may be filled by a rollback tomorrow.
    return empty('no-legacy', dataDir)
  }

  const result: LegacyMigrationResult = {
    migrated: false,
    reason: 'migrated',
    source: dataDir,
    bots: [],
    skipped: [],
    channels: [],
    marker,
    warnings: [],
  }
  const existing = new Set(listBots(dataRoot).map((bot) => bot.id))

  // ── 1. agents → host bots (+ their own skills / memory / jobs) ──
  for (const agent of agents) {
    let botId = ''
    try {
      botId = assertSafeBotId(agent.id)
    } catch {
      result.warnings.push(`legacy agent '${agent.id}' has an id the host cannot use; skipped`)
      continue
    }
    if (existing.has(botId)) {
      // RULE 3: never overwrite a host bot.
      result.skipped.push(agent.id)
      continue
    }
    const name = (agent.name || `Agent ${agent.id}`).slice(0, BOT_NAME_MAX_CHARS)
    try {
      createBot(dataRoot, {
        id: botId,
        name,
        // The pack's `persona` IS the host's `soul` — same meaning, same field.
        ...(agent.persona ? { soul: agent.persona.slice(0, BOT_SOUL_MAX_CHARS) } : {}),
      })
    } catch (error) {
      result.warnings.push(
        `legacy agent '${agent.id}' could not be created: ${error instanceof Error ? error.message : String(error)}`,
      )
      continue
    }
    existing.add(botId)
    result.bots.push(botId)

    const legacyAgentDir = join(dataDir, 'agents', agent.id)
    // Skills → the LIVE per-bot skill root (fail-closed: only this agent's own).
    try {
      const from = join(legacyAgentDir, 'skills')
      const to = botSkillsDir(dataRoot, botId)
      copyTreeNoClobber(from, to)
      const disabled = join(legacyAgentDir, 'disabled.json')
      if (existsSync(disabled)) {
        const target = join(to, 'disabled.json')
        if (!existsSync(target)) {
          try {
            copyFileSync(disabled, target)
          } catch {
            /* best-effort */
          }
        }
      }
      if (skillSlugs(to).length === 0 && agent.reuseFatiaoSkills) {
        result.warnings.push(
          `agent '${agent.id}' relied on reuseFatiaoSkills; only its own skills were kept (per-bot skill resolution is fail-closed)`,
        )
      }
    } catch (error) {
      result.warnings.push(`agent '${agent.id}' skills copy failed: ${String(error)}`)
    }
    // Memory / jobs / provenance → the bot's own dirs, verbatim.
    const memoryFile = join(legacyAgentDir, 'memory.json')
    if (existsSync(memoryFile)) {
      const memory = readJson(memoryFile)
      writeJsonNoClobber(join(botMemoryDir(dataRoot, botId), 'legacy-memory.json'), memory)
    }
    const jobsFile = join(legacyAgentDir, 'jobs.json')
    if (existsSync(jobsFile)) {
      const jobs = readJson(jobsFile)
      writeJsonNoClobber(join(dataRoot, BOTS_DIR_NAME, botId, 'legacy', 'legacy-jobs.json'), jobs)
    }
    writeJsonNoClobber(join(dataRoot, BOTS_DIR_NAME, botId, 'legacy', 'legacy-agent.json'), {
      ...agent.raw,
      // Provenance only — nothing reads these back.
      _migratedFrom: { pack: 'agents', dataDir, at: Date.now() },
      _dropped: { reuseFatiaoSkills: agent.reuseFatiaoSkills, replyProgress: agent.replyProgress, locale: agent.locale },
    })
  }

  // ── 2. channel bindings + account credentials → the host channel root ──
  if (bindings.length > 0) {
    await adoptChannelState(dataRoot, dataDir, bindings, existing, result)
  }

  // ── 3. the marker (only now, and only if the pass got somewhere) ──
  result.migrated = result.bots.length > 0
  result.reason = result.migrated ? 'migrated' : result.skipped.length > 0 ? 'partial' : 'no-legacy'
  if (result.migrated || result.skipped.length > 0) {
    writeMarker(dataRoot, {
      source: dataDir,
      bots: result.bots,
      skipped: result.skipped,
      channels: result.channels,
      warnings: result.warnings,
    })
  }
  return result
}

/**
 * Copies the legacy channel state (bindings, account rows, credential dirs) into
 * `<dataRoot>/bots/channels/`, adding rows only — an existing host binding for a
 * bot is left alone (RULE 3/4).
 */
async function adoptChannelState(
  dataRoot: string,
  dataDir: string,
  bindings: Array<{ agentId: string; channel: string; accountId: string }>,
  knownBots: Set<string>,
  result: LegacyMigrationResult,
): Promise<void> {
  const channelsRoot = join(dataRoot, BOTS_DIR_NAME, 'channels')
  const legacyChannelRoot = join(dataDir, 'channels')
  const current = readBindings(channelsRoot) as Array<{ botId: string; channel: string; accountId: string }>
  const ownedBots = new Set(current.map((row) => row.botId))
  const next = [...current]
  const adoptedChannels = new Set<string>()

  for (const row of bindings) {
    let botId = ''
    try {
      botId = assertSafeBotId(row.agentId)
    } catch {
      continue
    }
    // Only a bot the host actually has may own a channel — a binding whose agent
    // was skipped for having an unusable id would point at nothing.
    if (!knownBots.has(botId)) continue
    if (ownedBots.has(botId)) continue // one channel per bot: the host row wins
    if (!isSafeAccountId(row.accountId)) {
      result.warnings.push(`channel '${row.channel}' account '${row.accountId}' is not a usable id; skipped`)
      continue
    }
    next.push({ botId, channel: row.channel, accountId: row.accountId })
    ownedBots.add(botId)
    adoptedChannels.add(row.channel)
  }
  if (next.length === current.length) return

  try {
    writeBindings(channelsRoot, next)
  } catch (error) {
    result.warnings.push(`channel bindings could not be written: ${String(error)}`)
    return
  }

  // Per adopted channel: merge the account ROWS (so the adapter knows the account
  // exists) and copy the credential directory tree (write-only-when-absent).
  for (const channel of adoptedChannels) {
    result.channels.push(channel)
    const legacyStore = readJson(channelStoreFile(legacyChannelRoot, channel)) as
      | { bots?: unknown[] }
      | unknown[]
      | null
    const rows = Array.isArray(legacyStore)
      ? (legacyStore as unknown[])
      : Array.isArray((legacyStore as { bots?: unknown[] } | null)?.bots)
        ? ((legacyStore as { bots: unknown[] }).bots as unknown[])
        : []
    for (const raw of rows) {
      if (!raw || typeof raw !== 'object') continue
      const shell = raw as Record<string, unknown>
      const id = str(shell.id)
      if (!isSafeAccountId(id)) continue
      try {
        writeBotShell(channelsRoot, channel, shell)
      } catch (error) {
        result.warnings.push(`channel '${channel}' account row '${id}' could not be merged: ${String(error)}`)
      }
    }
    // The credentials themselves.
    for (const accountId of rows.map((raw) => str((raw as Record<string, unknown>)?.id)).filter(Boolean)) {
      if (!isSafeAccountId(accountId)) continue
      const from = join(legacyChannelRoot, channel, 'accounts', accountId)
      const to = join(channelsRoot, channel, 'accounts', accountId)
      if (!existsSync(from)) continue
      copyTreeNoClobber(from, to)
    }
  }
}
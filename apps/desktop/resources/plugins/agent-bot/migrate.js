// migrate.js — one-shot import of the five standalone channel packs.
//
// The five packs (wechat-channel / telegram-channel / qq-channel / feishu-channel
// / signal-channel) were replaced by this pack's channels/*. An upgrading user
// has their data under `<dataRoot>/agent/plugins/<pack>/{config.json,data/*}`;
// this module moves it into `<packDir>/data/channels/<channel>/`, creates ONE
// AGENT PER OLD BOT (v2: one agent owns one channel, so a pack that ran several
// bots splits into several agents named `「QQ 助手」「QQ 助手 2」…`), binds each
// agent to its own bot id, preserves the sticky session ids so old conversations
// keep their history, and then deletes the old pack folders.
//
// FROZEN INTERFACE (backend.js calls it once per bindRoot):
//
//   migrateLegacyChannels({ dataRoot, dataDir, log }) → {
//     migrated: boolean,                      // true when state changed on disk
//     marker: string,                         // path of data/migrated.json
//     channels: { [channel]: { bots, bound } } // per imported channel summary
//   }
//
// Idempotence rules:
//   * `<dataDir>/migrated.json` = "everything is done"; when present the module
//     only retries a pending old-folder cleanup and returns early. Its `version`
//     is the contract: a v1 marker (or one without a version) on an install
//     migrated by the old one-agent-per-pack code gets the one-shot SPLIT patch
//     below (extra agents for the extra bots), then the marker becomes v2; a
//     marker below 3 additionally gets the idempotent v3 patch (the single
//     wechat / signal account becomes its first bot record), then becomes v3;
//   * `<dataDir>/migration-progress.json` records per-channel completion so a
//     crash mid-run resumes instead of re-binding (or re-creating agents);
//   * every copy is copy-if-absent: existing agent-bot data is never overwritten;
//   * existing bindings are never moved; only unbound migrated bots are bound.

import { copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

import { addAgent, getAgent, listAgents, updateAgent } from './agents.js'
import { bind, listBindings } from './bindings.js'

export const LEGACY_CHANNEL_PACKS = [
  { pack: 'wechat-channel', channel: 'wechat', agent: '微信助手' },
  { pack: 'telegram-channel', channel: 'telegram', agent: 'Telegram 助手' },
  { pack: 'qq-channel', channel: 'qq', agent: 'QQ 助手' },
  { pack: 'feishu-channel', channel: 'feishu', agent: '飞书助手' },
  { pack: 'signal-channel', channel: 'signal', agent: 'Signal 助手' },
]

/**
 * Current marker contract: one agent per bot + the v1→v2 split patch ran + the
 * v2→v3 patch gave the single wechat/signal account a real bot record.
 */
export const MIGRATION_VERSION = 3

/** Files copied verbatim from `<pack>/data/` into `data/channels/<channel>/`. */
const DATA_FILES = ['bots.json', 'rooms.json', 'session-ids.json', 'outbox.json', 'delivered.json']
/** Per-channel extras (old pack data dir). */
const EXTRA_DATA = { wechat: ['account.json'] }
/** Old pack config lives at the pack ROOT; it holds the channel switch + credentials. */
const ROOT_FILES = ['config.json']
/** Single-account channels: the synthetic bot id used for bindings + room keys. */
const FIXED_BOT = { wechat: 'account', signal: 'default' }
const PROGRESS_LEVELS = ['off', 'chat', 'verbose']

function str(v) {
  return typeof v === 'string' ? v : ''
}

function readJson(file, fallback) {
  try {
    if (!existsSync(file)) return fallback
    const parsed = JSON.parse(readFileSync(file, 'utf8'))
    return parsed && typeof parsed === 'object' ? parsed : fallback
  } catch {
    return fallback
  }
}

function writeJsonAtomic(file, value) {
  mkdirSync(dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.tmp`
  writeFileSync(tmp, JSON.stringify(value, null, 2), 'utf8')
  renameSync(tmp, file)
}

/** Copy only when the destination is absent (never overwrite agent-bot data).
 *  FATIAO_MIGRATE_OVERWRITE=1 is the mutation-testing seam for the selfcheck. */
function copyIfAbsent(src, dst) {
  const overwrite = process.env.FATIAO_MIGRATE_OVERWRITE === '1'
  if (!existsSync(src)) return false
  if (existsSync(dst) && !overwrite) return false
  mkdirSync(dirname(dst), { recursive: true })
  copyFileSync(src, dst)
  return true
}

function readProgress(file) {  const raw = readJson(file, null)
  return {
    version: 1,
    agents: raw && typeof raw.agents === 'object' && !Array.isArray(raw.agents) ? raw.agents : {},
    done: Array.isArray(raw?.done) ? raw.done.filter((x) => typeof x === 'string') : [],
    pendingCleanup: Array.isArray(raw?.pendingCleanup) ? raw.pendingCleanup.filter((x) => typeof x === 'string') : [],
  }
}

/** First non-empty persona across the old bots (or the old pack config). */
function legacyPackPersona(packDir) {
  const bots = readJson(join(packDir, 'data', 'bots.json'), null)
  for (const b of Array.isArray(bots?.bots) ? bots.bots : []) {
    const p = str(b?.persona).trim()
    if (p) return str(b.persona)
  }
  const cfg = readJson(join(packDir, 'config.json'), null)
  return str(cfg?.persona)
}

/**
 * The bots of one old pack, in order: `[{ id, persona }]`. Single-account
 * channels always have exactly the fixed bot; a multi-bot pack keeps its stored
 * ids verbatim (they are embedded in the sticky room keys, so renumbering would
 * orphan every old conversation). When bots.json is gone the room maps are the
 * last witness of which bots existed.
 */
function legacyBots(packDir, channel) {
  if (FIXED_BOT[channel]) return [{ id: FIXED_BOT[channel], persona: '' }]
  const doc = readJson(join(packDir, 'data', 'bots.json'), null)
  const stored = (Array.isArray(doc?.bots) ? doc.bots : [])
    .filter((b) => str(b?.id))
    .map((b) => ({ id: str(b.id), persona: str(b.persona).trim() }))
  if (stored.length > 0) return stored
  const ids = []
  for (const file of ['session-ids.json', 'rooms.json']) {
    const map = readJson(join(packDir, 'data', file), {})
    for (const key of Object.keys(map)) {
      const parsed = parseLegacyRoomKey(channel, key)
      if (parsed && !ids.includes(parsed.botId)) ids.push(parsed.botId)
    }
  }
  return ids.map((id) => ({ id, persona: '' }))
}

/** Old room key → `{ botId, peerKey, rot }`; null when it cannot be parsed. */
export function parseLegacyRoomKey(channel, rawKey) {
  let base = str(rawKey)
  let rot = 0
  const m = /^(.*)#([0-9]+)$/.exec(base)
  if (m && Number(m[2]) > 0) {
    base = m[1]
    rot = Number(m[2])
  }
  let botId = ''
  let peerKey = ''
  if (channel === 'wechat') {
    botId = FIXED_BOT.wechat
    peerKey = base
  } else if (channel === 'signal') {
    botId = FIXED_BOT.signal
    peerKey = base
  } else {
    const i = base.indexOf('|')
    if (i <= 0) return null
    botId = base.slice(0, i)
    peerKey = base.slice(i + 1)
  }
  if (!botId || !peerKey) return null
  return { botId, peerKey, rot }
}

/**
 * Rewrites the old sticky keys `<botId>|<peerKey>[#n]` (or a bare peer for the
 * single-account channels) to the new `<agentId>|<channel>|<botId>|<peerKey>`
 * room key, keeping every remembered session id and the `/new` rotation counter.
 */
function remapSticky({ packDir, chDir, channel, agentIdForBot }) {
  const srcIds = readJson(join(packDir, 'data', 'session-ids.json'), {})
  const srcRooms = readJson(join(packDir, 'data', 'rooms.json'), {})
  // The channel dir may already hold a copy of the OLD file (copyIfAbsent) or
  // the remapped keys of a partial run. Keep only new-shaped keys and rebuild.
  const marker = `|${channel}|`
  const dstIds = readJson(join(chDir, 'session-ids.json'), {})
  const dstRooms = readJson(join(chDir, 'rooms.json'), {})
  const ids = {}
  const rooms = {}
  let changed = false
  for (const [key, value] of Object.entries(dstIds)) {
    if (String(key).includes(marker)) ids[key] = value
    else changed = true
  }
  for (const [key, value] of Object.entries(dstRooms)) {
    if (String(key).includes(marker)) rooms[key] = value
    else changed = true
  }
  const agentFor = (botId) => str(agentIdForBot[botId])
  const best = new Map() // newKey -> { rot, sid }
  for (const [key, sid] of Object.entries(srcIds)) {
    if (typeof sid !== 'string' || !sid) continue
    const parsed = parseLegacyRoomKey(channel, key)
    if (!parsed) continue
    const agentId = agentFor(parsed.botId)
    if (!agentId) continue
    const newKey = [agentId, channel, parsed.botId, parsed.peerKey].join('|')
    const prev = best.get(newKey)
    if (!prev || parsed.rot > prev.rot) best.set(newKey, { rot: parsed.rot, sid })
  }
  for (const [newKey, entry] of best) {
    if (!(newKey in ids)) {
      ids[newKey] = entry.sid
      changed = true
    }
    if (entry.rot > 0 && !(Number(rooms[newKey]) >= entry.rot)) {
      rooms[newKey] = entry.rot
      changed = true
    }
  }
  for (const [key, n] of Object.entries(srcRooms)) {
    const rot = Math.trunc(Number(n))
    if (!Number.isFinite(rot) || rot <= 0) continue
    const parsed = parseLegacyRoomKey(channel, key)
    if (!parsed) continue
    const agentId = agentFor(parsed.botId)
    if (!agentId) continue
    const newKey = [agentId, channel, parsed.botId, parsed.peerKey].join('|')
    if (!(Number(rooms[newKey]) >= rot)) {
      rooms[newKey] = rot
      changed = true
    }
  }
  if (!changed) return false
  writeJsonAtomic(join(chDir, 'session-ids.json'), ids)
  writeJsonAtomic(join(chDir, 'rooms.json'), rooms)
  return true
}
function addTombstones(dataRoot, slugs) {
  const file = join(dataRoot, 'agent', 'plugins', 'uninstalled.json')
  const current = readJson(file, [])
  const list = Array.isArray(current) ? current.slice() : []
  let changed = false
  for (const slug of slugs) {
    if (typeof slug === 'string' && slug && !list.includes(slug)) {
      list.push(slug)
      changed = true
    }
  }
  if (changed) writeJsonAtomic(file, list)
}

function stripChromePins(dataRoot, slugs) {
  const file = join(dataRoot, 'agent', 'plugins', 'chrome.json')
  if (!existsSync(file)) return
  const chrome = readJson(file, {})
  let changed = false
  for (const slug of slugs) {
    if (chrome && typeof chrome === 'object' && Object.prototype.hasOwnProperty.call(chrome, slug)) {
      delete chrome[slug]
      changed = true
    }
  }
  if (changed) writeJsonAtomic(file, chrome)
}

/** Deletes the old pack folders; a locked folder (Windows) is retried next run.
 *  FATIAO_MIGRATE_COPY=keep is the mutation-testing seam for the selfcheck. */
function cleanupPackDirs(dataRoot, slugs, log) {
  if (process.env.FATIAO_MIGRATE_COPY === 'keep') return slugs.slice()
  const pending = []
  for (const slug of slugs) {
    const dir = join(dataRoot, 'agent', 'plugins', slug)
    if (!existsSync(dir)) continue
    try {
      rmSync(dir, { recursive: true, force: true })
      if (existsSync(dir)) pending.push(slug)
    } catch (e) {
      pending.push(slug)
      log?.(`migration: could not delete ${slug} (retry next start): ${e instanceof Error ? e.message : String(e)}`)
    }
  }
  return pending
}

/**
 * Reuses the agent recorded for this bot — progress keys are `channel:botId`,
 * and the legacy per-channel string is honoured for the pack's FIRST bot — or a
 * same-named one, else creates it.
 */
function agentForBot(dir, progress, { channel, botId, name, allowLegacyRecord }, log) {
  const agents = listAgents(dir)
  const recorded =
    str(progress.agents[`${channel}:${botId}`]) || (allowLegacyRecord ? str(progress.agents[channel]) : '')
  if (recorded) {
    const hit = agents.find((a) => a.id === recorded)
    if (hit) return { agent: hit, created: false }
  }
  const sameName = agents.find((a) => a.name === name)
  if (sameName) return { agent: sameName, created: false }
  const agent = addAgent(dir, { name, reuseFatiaoSkills: false })
  log?.(`migration: created agent ${agent.id} (${name})`)
  return { agent, created: true }
}

/** `base` for the first bot, `base 2`, `base 3`… for the rest of a pack. */
function uniqueAgentName(dir, base, index) {
  if (index <= 1) return base
  const taken = new Set(listAgents(dir).map((a) => a.name))
  for (let n = index; n < index + 100; n++) {
    const candidate = `${base} ${n}`
    if (!taken.has(candidate)) return candidate
  }
  return `${base} ${Date.now().toString(36)}`
}

/**
 * The binding rows exactly as the file stores them. `listBindings()` collapses
 * onto the v2 invariant (one channel per agent, one agent per bot) and therefore
 * HIDES the extra rows a v1 install wrote — the split patch must see the file.
 */
function rawBindingRows(dir) {
  const doc = readJson(join(dir, 'bindings.json'), null)
  const list = Array.isArray(doc?.bindings) ? doc.bindings : []
  return list
    .map((b) => ({ agentId: str(b?.agentId), channel: str(b?.channel), botId: str(b?.botId) }))
    .filter((b) => b.agentId && b.channel && b.botId)
}

/**
 * v1→v2 one-shot patch: v1 bound every bot of a pack to ONE agent, which the v2
 * invariant forbids. Keep the first binding on the original agent and move every
 * extra bot to a fresh agent (`name 2`, `name 3`, …). Channel data is never
 * touched: the moved bot starts under its new agent's room key, and the
 * orphaned sticky entries under the old agent's key simply stop being read.
 */
function splitMultiBindingAgents(dir, log) {
  let created = 0
  const byAgent = new Map()
  for (const row of rawBindingRows(dir)) {
    const list = byAgent.get(row.agentId) || []
    list.push(row)
    byAgent.set(row.agentId, list)
  }
  for (const [agentId, rows] of byAgent) {
    if (rows.length < 2) continue
    const agent = getAgent(dir, agentId)
    if (!agent) continue
    for (const [index, b] of rows.slice(1).entries()) {
      let moved
      try {
        moved = addAgent(dir, {
          name: uniqueAgentName(dir, agent.name, index + 2),
          persona: agent.persona,
          reuseFatiaoSkills: agent.reuseFatiaoSkills,
          replyProgress: agent.replyProgress,
        })
      } catch (e) {
        log?.(`migration: split stopped (${e instanceof Error ? e.message : String(e)})`)
        return created
      }
      bind(dir, { agentId: moved.id, channel: b.channel, botId: b.botId })
      created++
      log?.(`migration: split ${b.channel}/${b.botId} → ${moved.id} (${moved.name})`)
    }
  }
  return created
}

// ── v2→v3: the single wechat / signal account becomes a real bot record ──────

/**
 * Legacy single-account channels, and where their account identity lives.
 *
 * wechat keeps its historical bot id `account`, signal its `default` (D2) — the
 * id is hashed into every room key and session id, so renaming it would orphan
 * every existing conversation. `private` lists the account-private keys that
 * are cut out of the channel `config.json` (D3); `files`/`dirs` are the
 * per-account runtime files that move into `accounts/<id>/` (D3, D8 = MOVE).
 */
const V3_CHANNELS = {
  wechat: {
    id: 'account',
    labelKey: 'accountId',
    private: ['botToken', 'accountId', 'baseUrl', 'dmPolicy', 'allowedUserIds', 'userId'],
    // `userId` (the owner, always allowed) lived in account.json, not the channel
    // config — carry it into the per-account config.json the adapter reads.
    fromAccountFile: ['userId', 'accountId'],
    files: ['state.json', 'sync.json', 'delivered.json'],
    dirs: ['sessions'],
    accountFile: 'account.json',
  },
  signal: {
    id: 'default',
    labelKey: 'account',
    private: ['account', 'dmPolicy', 'allowedUserIds'],
    fromAccountFile: [],
    files: ['state.json', 'delivered.json'],
    dirs: [],
    accountFile: '',
  },
}

/** Read JSON while remembering whether it was readable — a corrupt file is
 *  tolerated as empty but must NOT be silently rewritten with `{}`. */
function readJsonResult(file) {
  try {
    if (!existsSync(file)) return { ok: false, exists: false, value: null }
    const parsed = JSON.parse(readFileSync(file, 'utf8'))
    return { ok: true, exists: true, value: parsed && typeof parsed === 'object' ? parsed : {} }
  } catch {
    return { ok: false, exists: existsSync(file), value: null }
  }
}

/** Move one file/dir, falling back to copy+delete across devices (EXDEV). */
function moveInto(src, dst) {
  mkdirSync(dirname(dst), { recursive: true })
  try {
    renameSync(src, dst)
    return true
  } catch (e) {
    if (!e || e.code !== 'EXDEV') throw e
  }
  if (statSync(src).isDirectory()) {
    cpSync(src, dst, { recursive: true })
    rmSync(src, { recursive: true, force: true })
  } else {
    copyFileSync(src, dst)
    rmSync(src, { force: true })
  }
  return true
}

/**
 * The v2→v3 patch. A user already on this pack has a `migrated.json` marker and
 * therefore never enters the import loop again — without this patch their single
 * wechat / signal account would have NO bot record (the multi-account adapter
 * reads `bots.json`), i.e. it would silently stop working.
 *
 * For each legacy channel, when `<ch>/bots.json` is absent and a legacy account
 * exists (`config.json` and/or `account.json`), it:
 *   1. writes `bots.json` = one record with the LEGACY id (`account`/`default`);
 *   2. cuts the account-private keys out of the channel `config.json` into
 *      `accounts/<legacyId>/config.json` (an empty object is still written so the
 *      account directory exists even when nothing was private), carrying the
 *      owner id that only lived in `account.json` (`userId`) across;
 *   3. MOVES `state.json` / `sync.json` / `delivered.json` / `sessions/` into it;
 *   4. drops `data/channels/<ch>/.migrated-v3.json` = `{at, legacyId, moved}` for
 *      diagnosis.
 *
 * Never touches `bindings.json`, `session-ids.json` or `rooms.json`: the legacy
 * id is preserved, so every <agentId>|<channel>|<botId>|<peer> key keeps
 * resolving. Idempotent (`bots.json` is the gate) and a no-op for fresh installs.
 * It NEVER throws — a broken file is treated as empty (a corrupt channel config
 * is left untouched) and logged once so startup is never blocked.
 */
export function migrateV3Channels({ dataDir, log } = {}) {
  const dir = str(dataDir)
  const out = {}
  let migrated = false
  if (!dir) return { migrated: false, channels: out }
  for (const [channel, spec] of Object.entries(V3_CHANNELS)) {
    try {
      const chDir = join(dir, 'channels', channel)
      const botsFile = join(chDir, 'bots.json')
      if (existsSync(botsFile)) {
        out[channel] = { migrated: false, skipped: true }
        continue
      }
      const cfgFile = join(chDir, 'config.json')
      const accountFile = spec.accountFile ? join(chDir, spec.accountFile) : ''
      const cfgRead = readJsonResult(cfgFile)
      const accountRead = accountFile ? readJsonResult(accountFile) : { ok: false, exists: false, value: null }
      if (!cfgRead.exists && !accountRead.exists) {
        // Fresh install (or this channel was never set up): nothing to adopt.
        out[channel] = { migrated: false, empty: true }
        continue
      }
      const cfg = cfgRead.value || {}
      const account = accountRead.value || {}
      // Mutation-testing seam: a renamed legacy id must break the selfcheck
      // (the id is hashed into every room key, so renaming orphans history).
      const renamed = process.env.FATIAO_MIGRATE_V3_RENAME === '1'
      const legacyId = renamed ? `${channel === 'wechat' ? 'w' : 's'}1` : spec.id
      const skipMoves = process.env.FATIAO_MIGRATE_V3_NOMOVE === '1'
      const identity = str(account[spec.labelKey]) || str(cfg[spec.labelKey])
      const accountDir = join(chDir, 'accounts', legacyId)

      // 1. split the account-private keys out of the channel config
      const accountCfg = {}
      const channelCfg = {}
      for (const [key, value] of Object.entries(cfg)) {
        if (spec.private.includes(key)) accountCfg[key] = value
        else channelCfg[key] = value
      }
      // Keys that only ever lived in account.json (wechat's owner id) are carried
      // into the per-account config.json too, so the adapter finds them there.
      for (const key of spec.fromAccountFile) {
        const value = account[key]
        if (value !== undefined && value !== null && String(value) !== '' && !str(accountCfg[key])) {
          accountCfg[key] = value
        }
      }
      mkdirSync(accountDir, { recursive: true })
      writeJsonAtomic(join(accountDir, 'config.json'), accountCfg)
      // A corrupt config was read as empty; leave the file alone rather than
      // clobbering it (the account dir already exists, the record is below).
      if (cfgRead.ok) writeJsonAtomic(cfgFile, channelCfg)

      // 2. move the per-account runtime files into accounts/<legacyId>/
      const moved = []
      const move = skipMoves ? () => {} : moveInto
      for (const file of spec.files) {
        const src = join(chDir, file)
        const dst = join(accountDir, file)
        if (!existsSync(src)) continue
        if (existsSync(dst)) {
          moved.push(`${file} (destination existed)`)
          continue
        }
        move(src, dst)
        moved.push(file)
      }
      for (const sub of spec.dirs) {
        const src = join(chDir, sub)
        const dst = join(accountDir, sub)
        if (!existsSync(src)) continue
        if (existsSync(dst)) {
          moved.push(`${sub}/ (destination existed)`)
          continue
        }
        move(src, dst)
        moved.push(`${sub}/`)
      }

      // 3. the ONE legacy record (legacy id preserved; next new id = w2/s2)
      writeJsonAtomic(botsFile, {
        version: 1,
        nextNum: 2,
        bots: [
          {
            id: legacyId,
            label: identity || '账号 1',
            enabled: cfg.enabled !== false,
            createdAt: Date.now(),
            [spec.labelKey]: identity,
          },
        ],
      })

      // 4. diagnosis marker — informational only, never blocks startup
      try {
        writeJsonAtomic(join(chDir, '.migrated-v3.json'), { at: Date.now(), legacyId, moved })
      } catch (e) {
        log?.(`migration v3: could not write ${channel} diagnosis marker: ${e instanceof Error ? e.message : String(e)}`)
      }

      migrated = true
      out[channel] = { migrated: true, legacyId, moved }
      log?.(`migration v3: ${channel} → account '${legacyId}' (${moved.length} file(s) moved)`)
    } catch (e) {
      out[channel] = { migrated: false, error: true }
      log?.(`migration v3: channel '${channel}' failed: ${e instanceof Error ? e.message : String(e)}`)
    }
  }
  return { migrated, channels: out }
}

/**
 * Imports every old pack that still exists on disk. Returns the per-channel
 * summary; never throws for one broken pack (that pack is skipped and retried
 * on the next start because the marker is only written when every channel that
 * was readable got imported).
 */
export function migrateLegacyChannels({ dataRoot, dataDir, log } = {}) {
  const root = str(dataRoot)
  const dir = str(dataDir)
  if (!root || !dir) return { migrated: false, marker: '', channels: {} }
  const marker = join(dir, 'migrated.json')
  const progressFile = join(dir, 'migration-progress.json')
  const progress = readProgress(progressFile)

  if (existsSync(marker)) {
    // Everything imported. A v1 marker (or one without a version) predates the
    // one-agent-per-bot invariant: run the one-shot split patch. A v2 marker
    // predates the per-account bot records: run the idempotent v3 patch. The v3
    // patch runs on every later start too — its gate is <channel>/bots.json, so
    // it is a cheap no-op once done and can heal a half-finished run. The split
    // only touches agents.json + bindings.json; channel data is never rewritten
    // there.
    const raw = readJson(marker, null)
    const version = Math.trunc(Number(raw?.version)) || 1
    let split = 0
    let changed = false
    if (version < 2) {
      split = splitMultiBindingAgents(dir, log)
      changed = true
      log?.(`migration: v1→v2 split patch — ${split} extra agent(s)`)
    }
    if (migrateV3Channels({ dataDir: dir, log }).migrated) changed = true
    // A marker older than the current contract is upgraded exactly once (a
    // monotonic bump), even when no patch had anything left to do.
    if (version < MIGRATION_VERSION) changed = true
    if (changed) writeJsonAtomic(marker, { version: MIGRATION_VERSION, at: Date.now(), channels: raw?.channels || {} })
    // Only a folder that was locked by Windows is retried.
    if (progress.pendingCleanup.length > 0) {
      progress.pendingCleanup = cleanupPackDirs(root, progress.pendingCleanup, log)
      writeJsonAtomic(progressFile, progress)
    }
    return { migrated: changed, marker, channels: {} }
  }

  const summary = {}
  let migrated = false

  for (const entry of LEGACY_CHANNEL_PACKS) {
    const { pack, channel, agent: agentName } = entry
    if (progress.done.includes(channel)) {
      summary[channel] = { bots: 0, bound: 0, already: true }
      continue
    }
    try {
      const packDir = join(root, 'agent', 'plugins', pack)
      const chDir = join(dir, 'channels', channel)
      const existed = existsSync(packDir)
      // A fresh install (or a user who deleted the pack folders before this ever
      // ran) has nothing to import: never invent empty agents for packs that
      // were not there. The repo ships no old packs anymore, so this is the
      // normal path for new users.
      if (!existed) {
        progress.done.push(channel)
        writeJsonAtomic(progressFile, progress)
        summary[channel] = { bots: 0, bound: 0, skipped: true }
        continue
      }
      const dataSrc = join(packDir, 'data')
      mkdirSync(chDir, { recursive: true })

      // 1. settings + credentials
      for (const file of ROOT_FILES) copyIfAbsent(join(packDir, file), join(chDir, file))
      for (const file of DATA_FILES) copyIfAbsent(join(dataSrc, file), join(chDir, file))
      for (const file of EXTRA_DATA[channel] || []) copyIfAbsent(join(dataSrc, file), join(chDir, file))

      // 2. one agent per old bot: own persona else the pack default, pack progress level
      const packPersona = legacyPackPersona(packDir)
      const oldConfig = readJson(join(packDir, 'config.json'), null)
      const replyProgress = PROGRESS_LEVELS.includes(str(oldConfig?.replyProgress)) ? str(oldConfig.replyProgress) : 'verbose'
      const bots = legacyBots(packDir, channel)
      let bound = 0
      for (const [index, bot] of bots.entries()) {
        const name = uniqueAgentName(dir, agentName, index + 1)
        const picked = agentForBot(
          dir,
          progress,
          { channel, botId: bot.id, name, allowLegacyRecord: index === 0 },
          log,
        )
        let agent = picked.agent
        const persona = bot.persona || packPersona
        const patch = {}
        if (!str(agent.persona).trim() && persona) patch.persona = persona
        if (picked.created || patch.persona) patch.replyProgress = replyProgress
        if (Object.keys(patch).length > 0) agent = updateAgent(dir, agent.id, patch)
        progress.agents[`${channel}:${bot.id}`] = agent.id

        // 3. bind this bot (never move a binding that already exists)
        const already = listBindings(dir).find((b) => b.channel === channel && b.botId === bot.id)
        if (!already) {
          bind(dir, { agentId: agent.id, channel, botId: bot.id })
          bound++
        }
      }

      // 4. preserve sticky session ids + `/new` rotation under the new room key
      //    (the binding decides the agent: a pre-existing binding is never moved)
      const agentIdForBot = {}
      for (const bot of bots) {
        const existing = listBindings(dir).find((x) => x.channel === channel && x.botId === bot.id)
        agentIdForBot[bot.id] = existing ? existing.agentId : str(progress.agents[`${channel}:${bot.id}`])
      }
      remapSticky({ packDir, chDir, channel, agentIdForBot })

      // 5. the old folder is gone for good
      const left = cleanupPackDirs(root, [pack], log)
      for (const slug of left) if (!progress.pendingCleanup.includes(slug)) progress.pendingCleanup.push(slug)

      progress.done.push(channel)
      writeJsonAtomic(progressFile, progress)
      summary[channel] = { bots: bots.length, bound, persona: packPersona ? 1 : 0 }
      migrated = true
    } catch (e) {
      log?.(`migration: channel '${channel}' failed: ${e instanceof Error ? e.message : String(e)}`)
      summary[channel] = { bots: 0, bound: 0, error: true }
    }
  }

  // Tombstones: seed/sync must never bring the old packs back (repo dirs are gone,
  // but a Steam sync or a stale catalog could still try).
  addTombstones(root, LEGACY_CHANNEL_PACKS.map((p) => p.pack))
  stripChromePins(root, LEGACY_CHANNEL_PACKS.map((p) => p.pack))

  // The five packs just imported may have left the wechat / signal channel with
  // a legacy single-account config and no bot record. Adopt it (idempotent).
  if (migrateV3Channels({ dataDir: dir, log }).migrated) migrated = true

  const failed = Object.values(summary).some((s) => s.error)
  if (!failed) writeJsonAtomic(marker, { version: MIGRATION_VERSION, at: Date.now(), channels: summary })
  return { migrated, marker, channels: summary }
}

// sessiontitle.js — the pack-side conversation titler: `<agent name> · <channel label>`.
//
// Every channel conversation of an agent carries the agent's own name, so a
// renamed agent keeps its sessions recognisable in the task list and every
// already-known conversation can be backfilled on boot. This module is the ONLY
// place a title string is composed: the backend (main seat) and the pack's
// extension (agent seat) each build ONE titler and share it through the channel
// deps, so a live rename and a boot backfill can never drift apart.
//
// Pure ESM + node builtins + pack modules: no Electron and no channel runtime.
// The host port `setSessionTitle` is the pack's allowlisted `hostCall`; an older
// host (or a missing service) may reject it, so every failure degrades to
// `{ ok:false }` and NEVER throws back into a run.
//
// The channel label is resolved from the channel module's OWN exports (never a
// duplicated table), falling back to DEFAULT_LABELS only when the module is
// missing / its store is broken. Later channels add themselves by shipping a
// module; nothing here has to change.

import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

import { getAgent } from './agents.js'
import { onboardLocale } from './onboarding.js'
import { discoverChannels } from './channels/registry.js'
import { listSessionContexts } from './sessionmap-core.js'

/** Host-side cap too; compose below never returns a longer title. */
export const TITLE_MAX = 60
/** `name · label` — the frozen joiner (spaces around the middle dot). */
export const TITLE_SEP = ' · '

/** Last-resort label table: ONLY the shipped channels, frozen values. */
export const DEFAULT_LABELS = Object.freeze({
  zh: Object.freeze({ wechat: '微信', telegram: 'Telegram', qq: 'QQ', feishu: '飞书', lark: 'Lark', signal: 'Signal' }),
  en: Object.freeze({ wechat: 'WeChat', telegram: 'Telegram', qq: 'QQ', feishu: 'Feishu', lark: 'Lark', signal: 'Signal' }),
})

function str(v) {
  return typeof v === 'string' ? v : ''
}

/** Unknown / missing locale reads as zh (the pack's default). */
function langOf(raw) {
  return onboardLocale(raw) === 'zh' ? 'zh' : 'en'
}

/**
 * Pure: `<name> · <label>`, capped at TITLE_MAX, one side alone when the other
 * is empty, '' when both are. On overflow the NAME gives way first so the
 * (usually short) channel label stays visible; a pathological label falls back
 * to a plain slice. Never returns something longer than TITLE_MAX, and never
 * returns '' unless both inputs were blank.
 */
export function composeSessionTitle(name, channelLabel) {
  const n = str(name).trim()
  const l = str(channelLabel).trim()
  if (!n && !l) return ''
  if (!n) return l.slice(0, TITLE_MAX)
  if (!l) return n.slice(0, TITLE_MAX)
  const full = `${n}${TITLE_SEP}${l}`
  if (full.length <= TITLE_MAX) return full
  const room = TITLE_MAX - TITLE_SEP.length - l.length
  return room >= 1 ? `${n.slice(0, room)}${TITLE_SEP}${l}` : full.slice(0, TITLE_MAX)
}

/** The default label of a channel in one language (LAST-resort fallback only). */
export function channelLabelOf(channel, lang) {
  const id = str(channel).trim().toLowerCase()
  const table = DEFAULT_LABELS[langOf(lang)]
  return table[id] || id
}

/** `data/channels/<channel>/bots.json` rows (bare array OR `{ version, bots:[…] }`). */
function readBots(dataDir, channel) {
  try {
    const file = join(String(dataDir), 'channels', str(channel), 'bots.json')
    if (!existsSync(file)) return []
    const raw = JSON.parse(readFileSync(file, 'utf8'))
    if (Array.isArray(raw)) return raw
    return Array.isArray(raw?.bots) ? raw.bots : []
  } catch {
    return []
  }
}

/** The session's own brand: passed inline by the caller when it knows it, else read from the bot record. */
function brandFor(dataDir, session) {
  const inline = str(session?.brand).trim()
  if (inline) return inline
  const id = str(session?.botId)
  if (!id) return ''
  const rows = readBots(dataDir, session?.channel)
  const rec = rows.find((b) => b && str(b.id) === id)
  return str(rec?.brand)
}

/**
 * Factory. `hostCall(name, args)` is the pack's allowlisted host port and MAY
 * throw/reject. The returned titler NEVER throws:
 *   titleFor(session)       → Promise<string>
 *   apply(session)          → Promise<{ ok, changed?, title?, message? }>
 *   backfillAgent(agentId)  → Promise<{ considered, changed, failed }>
 *   backfillAll()           → Promise<{ considered, changed, failed }>
 * `session` is a context record `{ sessionId, channel, botId, agentId, … }`;
 * extra keys are ignored.
 */
export function createTitler({ dataDir, packDir, hostCall, log } = {}) {
  const root = String(dataDir || '')
  const pack = String(packDir || '')
  const call = typeof hostCall === 'function' ? hostCall : async () => {
    throw new Error('agent-bot: host bridge unavailable')
  }
  const warn = typeof log === 'function' ? log : () => {}

  // discoverChannels is async + disk-touching: memoize the ONE promise so every
  // later title reuses the same module map (channels load at most once per
  // titler instance). A broken discovery degrades to "no module" (default labels).
  let channelsPromise = null
  function channels() {
    if (!channelsPromise) {
      channelsPromise = discoverChannels(pack, { log: (m) => warn(`[sessiontitle] ${m}`) }).catch(() => new Map())
    }
    return channelsPromise
  }

  function agentFor(session) {
    // Trigger #1 (ensureSession) hands the freshly created AGENT record inline;
    // the backfill paths (and #3) hand a stored context with only `agentId`.
    // An inline record is authoritative (it is the record just written); an id
    // is re-read so a DELETED agent can never rename its old rooms back.
    const inline = session?.agent
    if (inline && typeof inline === 'object' && str(inline.id)) return inline
    const id = str(session?.agentId)
    if (!id) return null
    try {
      return getAgent(root, id) || null
    } catch {
      return null
    }
  }

  /**
   * The conversation's OWN channel label, from the channel module's exports:
   * `labelForBrand(brand, lang)` when it exists and the brand is non-empty —
   * else `label[lang] ?? label.zh ?? label.en`. A module that fails to load (or
   * exports no label) falls back to the frozen DEFAULT_LABELS table.
   */
  async function labelFor(session, lang, brand) {
    let mod = null
    try {
      mod = (await channels()).get(str(session?.channel)) || null
    } catch {
      mod = null
    }
    const branded = brand && typeof mod?.labelForBrand === 'function' ? mod.labelForBrand(brand, lang) : ''
    const label = str(branded) || str(mod?.label?.[lang]) || str(mod?.label?.zh) || str(mod?.label?.en)
    return label || channelLabelOf(session?.channel, lang)
  }

  /** '' when the agent is gone (a deleted agent must never rename its rooms). */
  async function titleFor(session) {
    const agent = agentFor(session)
    if (!agent) return ''
    const lang = langOf(agent.locale)
    const label = await labelFor(session, lang, brandFor(root, session))
    return composeSessionTitle(agent.name, label)
  }

  // One warning per titler instance is enough: an older host without the
  // service must not spam the log on every message.
  let warned = false
  function warnOnce(message) {
    if (warned) return
    warned = true
    warn(`[sessiontitle] ${message}`)
  }

  /** Best-effort title write. Never throws; every failure becomes `{ ok:false }`. */
  async function apply(session) {
    const sessionId = str(session?.sessionId)
    const agent = agentFor(session)
    if (!agent) return { ok: false, message: 'agent not found' }
    let title = ''
    try {
      title = await titleFor(session)
    } catch (e) {
      return { ok: false, message: e instanceof Error ? e.message : String(e) }
    }
    if (!title) return { ok: false, message: 'empty title' }
    try {
      const res = await call('setSessionTitle', { sessionId, title })
      // The host answers the shared envelope `{ok, value:{changed,title}}`; a
      // missing service / older host may answer anything else — all treated as
      // a soft failure (the run must not care).
      if (!res || typeof res !== 'object' || res.ok !== true) {
        warnOnce(`setSessionTitle failed: ${str(res?.message) || 'unexpected host answer'}`)
        return { ok: false, message: str(res?.message) || 'unexpected host answer' }
      }
      const value = res.value && typeof res.value === 'object' ? res.value : {}
      return { ok: true, changed: value.changed === true, title: str(value.title) || title }
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e)
      warnOnce(`setSessionTitle threw: ${message}`)
      return { ok: false, message }
    }
  }

  /** Backfills every context of one agent; per-session failures are counted. */
  async function backfill(records) {
    let considered = 0
    let changed = 0
    let failed = 0
    for (const session of Array.isArray(records) ? records : []) {
      considered++
      const res = await apply(session)
      if (!res.ok) failed++
      else if (res.changed) changed++
    }
    return { considered, changed, failed }
  }

  function contextsFor(agentId) {
    try {
      const id = str(agentId)
      return listSessionContexts(root).filter((rec) => str(rec?.agentId) === id)
    } catch {
      return []
    }
  }

  return {
    titleFor,
    apply,
    backfillAgent: (agentId) => backfill(contextsFor(agentId)),
    backfillAll: () => {
      let records = []
      try {
        records = listSessionContexts(root)
      } catch {
        records = []
      }
      return backfill(records)
    },
  }
}

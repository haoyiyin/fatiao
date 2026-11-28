// sessiontitle.js — the host-side channel titler: `<bot name> · <channel label>`.
//
// (#251: moved from the retired `agents` pack. The pack asked `agents.json` for
// the display name and its `locale`; the host asks `bots.json` and takes the
// locale from the session context, defaulting to zh.)
//
// Every channel conversation of a bot carries the bot's own name, so a renamed
// bot keeps its sessions recognisable in the task list and every already-known
// conversation can be backfilled on boot. This module is the ONLY place a title
// string is composed: the channel manager and its IPC surface share ONE titler
// through the channel deps, so a live rename and a boot backfill can never drift
// apart.
//
// Pure ESM + node builtins: no Electron and no channel runtime. The title write
// is an injected `setSessionTitle({sessionId, title})` port; a host that rejects
// it degrades to `{ ok:false }` and NEVER throws back into a run.
//
// The channel label is resolved from the channel module's OWN exports (never a
// duplicated table), falling back to DEFAULT_LABELS only when the module is
// missing / its store is broken. Later channels add themselves by shipping a
// module; nothing here has to change.

import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

import { onboardLocale } from './onboarding.js'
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

/** Unknown / missing locale reads as zh (the host default). */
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

/** `<channelsRoot>/<channel>/bots.json` rows (bare array OR `{ version, bots:[…] }`). */
function readBots(channelsRoot, channel) {
  try {
    const file = join(String(channelsRoot), str(channel), 'bots.json')
    if (!existsSync(file)) return []
    const raw = JSON.parse(readFileSync(file, 'utf8'))
    if (Array.isArray(raw)) return raw
    return Array.isArray(raw?.bots) ? raw.bots : []
  } catch {
    return []
  }
}

/** The session's own brand: passed inline by the caller when it knows it, else read from the account record. */
function brandFor(channelsRoot, session) {
  const inline = str(session?.brand).trim()
  if (inline) return inline
  const id = str(session?.botId)
  if (!id) return ''
  const rows = readBots(channelsRoot, session?.channel)
  const rec = rows.find((b) => b && str(b.id) === id)
  return str(rec?.brand)
}

/**
 * Factory.
 *
 *   botStore        { getBot(botId) → { id, name, … } | null }  (bots/store.ts)
 *   setSessionTitle ({ sessionId, title }) → Promise<{ok, value:{changed,title}}>
 *   channels        () → Promise<Map<channel, module>>  (registry discovery)
 *   channelsRoot    <dataRoot>/bots/channels (session context registry)
 *
 * The returned titler NEVER throws:
 *   titleFor(session)       → Promise<string>
 *   apply(session)          → Promise<{ ok, changed?, title?, message? }>
 *   backfillBot(botId)      → Promise<{ considered, changed, failed }>
 *   backfillAll()           → Promise<{ considered, changed, failed }>
 * `session` is a context record `{ sessionId, channel, botId, agentId, … }`;
 * extra keys are ignored.
 */
export function createTitler({ channelsRoot, botStore, setSessionTitle, channels, log } = {}) {
  const root = String(channelsRoot || '')
  const store = botStore && typeof botStore.getBot === 'function' ? botStore : null
  const call = typeof setSessionTitle === 'function' ? setSessionTitle : async () => {
    throw new Error('channels: setSessionTitle unavailable')
  }
  const warn = typeof log === 'function' ? log : () => {}

  // Discovery is async + disk-touching: the CALLER memoizes (the manager owns
  // one module map for the whole process), so a later title reuses it. A missing
  // discovery degrades to "no module" (frozen default labels).
  const modulesOf = typeof channels === 'function' ? channels : async () => new Map()

  function botFor(session) {
    // Trigger #1 (ensureSession) hands the freshly created BOT record inline
    // under `agent` (the key the five adapters already use) or `bot`; the
    // backfill paths (and #3) hand a stored context with only `agentId`. An
    // inline record is authoritative (it is the record just written); an id is
    // re-read so a DELETED bot can never rename its old rooms back.
    const inline = session?.bot ?? session?.agent
    if (inline && typeof inline === 'object' && str(inline.id)) return inline
    const id = str(session?.agentId)
    if (!id || !store) return null
    try {
      return store.getBot(id) || null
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
      mod = (await modulesOf()).get(str(session?.channel)) || null
    } catch {
      mod = null
    }
    const branded = brand && typeof mod?.labelForBrand === 'function' ? mod.labelForBrand(brand, lang) : ''
    const label = str(branded) || str(mod?.label?.[lang]) || str(mod?.label?.zh) || str(mod?.label?.en)
    return label || channelLabelOf(session?.channel, lang)
  }

  /** '' when the bot is gone (a deleted bot must never rename its rooms). */
  async function titleFor(session) {
    const bot = botFor(session)
    if (!bot) return ''
    const lang = langOf(str(session?.locale))
    const label = await labelFor(session, lang, brandFor(root, session))
    return composeSessionTitle(bot.name, label)
  }

  // One warning per titler instance is enough: a host without the service must
  // not spam the log on every message.
  let warned = false
  function warnOnce(message) {
    if (warned) return
    warned = true
    warn(`[sessiontitle] ${message}`)
  }

  /** Best-effort title write. Never throws; every failure becomes `{ ok:false }`. */
  async function apply(session) {
    const sessionId = str(session?.sessionId)
    const bot = botFor(session)
    if (!bot) return { ok: false, message: 'bot not found' }
    let title = ''
    try {
      title = await titleFor(session)
    } catch (e) {
      return { ok: false, message: e instanceof Error ? e.message : String(e) }
    }
    if (!title) return { ok: false, message: 'empty title' }
    try {
      const res = await call({ sessionId, title })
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

  /** Backfills every context of one bot; per-session failures are counted. */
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

  function contextsFor(botId) {
    try {
      const id = str(botId)
      return listSessionContexts(root).filter((rec) => str(rec?.agentId) === id)
    } catch {
      return []
    }
  }

  return {
    titleFor,
    apply,
    backfillBot: (botId) => backfill(contextsFor(botId)),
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
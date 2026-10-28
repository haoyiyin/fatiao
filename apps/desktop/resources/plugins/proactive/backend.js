// backend.js — the proactive pack backend (main seat).
//
// #183 decision: proactive went back to being a PURE PLUGIN. The host owns no
// scheduler for it (`src/main/agent/proactive/**` is deleted), so this file owns
// the clock:
//
//   app-ready / plugin-enabled → first tick 60s later, then every hour
//   before-quit / plugin-disabled → stop
//   `bridge.seat === 'worker'` → never start (the sandbox worker replays
//                               app-ready; a timer there would double-dispatch)
//
// Product rules this file encodes:
//  1. **Silence is free.** Before any host/LLM call, read the local delta since
//     the last successful check (sessions/index.json, artifacts/index.json,
//     pluginJobs.json, logs/approvals.jsonl) and compare with `state.json`'s
//     last-seen watermarks. No new row ⇒ write `lastCheckAt` and return with
//     ZERO `host.call`s (spends no user tokens).
//  2. **A delta earns at most one agentRun** on the main chat (`sessionId:'main'`,
//     `hiddenUserTurn:true`, `permissionMode:{approvals:'skip'}`,
//     `callerSlug:'proactive'`). The run is told to reply with exactly `SILENT`
//     unless it truly deserves to interrupt, so "not worth it" costs no message:
//     the projection + the live event path drop that sentinel line.
//  3. **Never throw.** Every failure is `console.warn`; the tick resolves so one
//     bad hour cannot leak an unhandled rejection into the app. State advances
//     only after a successful dispatch (a failed one is retried next hour).
//  4. **No master switch of its own.** The pack being enabled IS the switch —
//     the legacy boolean left in old settings.json is never read here (it stays
//     parseable, with no reader, like the rest of the retired proactive knobs).
//     The pack's `options.json` (cadence / watched sources / quiet hours) is
//     read through `getPluginConfig` on every beat: the host does not reload a
//     pack on config save, so nothing here may be cached across beats.
//  5. **Every verdict is attributed.** Each tick appends one row to
//     `data/decisions.jsonl` saying what it decided AND who decided it
//     (`rule:baseline` / `rule:no-delta` / `rule:quiet-hours` = zero model calls,
//     `model:<provider>/<modelId>` = a real dispatch). Without that line there
//     is no way to answer "why did it never say anything useful" later. The log
//     is capped at the newest 200 rows and a failed write only warns.
//
// Pure ESM, node builtins only, no top-level await. The host calls register()
// once per (re)load and re-applies setDataRoot after every reload.

import { appendFileSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

const SLUG = 'proactive'

/** One tick per hour (user decision: 每小时一次, no daily cap). */
export const TICK_INTERVAL_MS = 60 * 60 * 1000
/** First tick after start: give the app a minute to finish booting. */
export const FIRST_TICK_DELAY_MS = 60 * 1000
/** The only cadences the settings page offers, in minutes (options.json `interval`). */
export const INTERVAL_CHOICES_MINUTES = [30, 60, 120, 240]
/** The four local fact sources, in `state.seen` / `delta` order. */
export const SOURCE_NAMES = ['sessions', 'artifacts', 'jobs', 'approvals']
/** options.json key per source — the mapping IS the "option is read" proof. */
export const SOURCE_OPTION_KEYS = {
  sessions: 'watchSessions',
  artifacts: 'watchArtifacts',
  jobs: 'watchJobs',
  approvals: 'watchApprovals',
}
/**
 * The silence sentinel. MUST stay byte-identical to
 * `packages/shared/src/sessionProjection.ts#SILENT_REPLY_MARKER` (the pack cannot
 * import shared — it is plain JS over the bridge); backend.selfcheck.mjs reads
 * that file and compares the literal so the two sides cannot drift.
 */
export const SILENT = 'SILENT'

// Digest bounds (ported from the deleted `main/agent/proactive/digest.ts`, whose
// caps are still live behaviour: the prompt must never grow with the data root).
export const MAX_DIGEST_CHARS = 4000
export const MAX_TITLE_CHARS = 120
export const MAX_MESSAGE_CHARS = 200
export const MAX_ITEMS_PER_SECTION = 8
export const MAX_SEEN_IDS = 200
export const MAX_GOAL_CHARS = 12000
/** Cap on `decisions.jsonl` rows (rewritten in place once exceeded). */
export const MAX_DECISION_ROWS = 200

let BRIDGE = null
let DATA_ROOT = ''
let _timer = null
let _firstTimer = null
/** Cadence the live `_timer` was armed with (follows options.json `interval`). */
let _intervalMs = TICK_INTERVAL_MS
/** Last config the tick ran on — `status` reports it without a second read. */
let _config = null
let _ticking = false

function str(v) {
  return typeof v === 'string' ? v : ''
}

function num(v) {
  return typeof v === 'number' && Number.isFinite(v) ? v : 0
}

function oneLine(value, max) {
  const s = str(value).replace(/\s+/g, ' ').trim()
  return s.length > max ? s.slice(0, max) : s
}

function warn(line) {
  console.warn(`[${SLUG}] ${line}`)
}

function isWorkerSeat() {
  return !!BRIDGE && BRIDGE.seat === 'worker'
}

// ── pack config (options.json, read through the host on every beat) ──

/**
 * What the tick runs on when the pack has no saved config (or a broken one).
 * `optionsContract.selfcheck.mjs` derives options.json's defaults from THIS
 * object — it is the single source of truth, never duplicated in the gate.
 */
export function defaultPackConfig() {
  return {
    intervalMs: TICK_INTERVAL_MS,
    sources: { sessions: true, artifacts: true, jobs: true, approvals: true },
    quietHours: '',
  }
}

/** Any JSON from `getPluginConfig` → a usable config. Never throws. */
export function normalizePackConfig(raw) {
  const base = defaultPackConfig()
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return base
  const o = raw
  // `interval` is a select of strings on the settings page; an unparseable or
  // out-of-set value falls back to the default rather than being trusted with
  // a timer.
  const minutes = Number(o.interval)
  if (INTERVAL_CHOICES_MINUTES.includes(minutes)) base.intervalMs = minutes * 60 * 1000
  for (const name of SOURCE_NAMES) {
    const value = o[SOURCE_OPTION_KEYS[name]]
    if (typeof value === 'boolean') base.sources[name] = value
  }
  if (typeof o.quietHours === 'string') base.quietHours = o.quietHours.trim()
  return base
}

/**
 * The pack's live config. The host does NOT reload a pack backend when its
 * settings are saved, so the tick reads this itself on every beat (a cached
 * value would need an app restart). Local host service, zero model calls; any
 * failure yields the defaults.
 */
export async function readPackConfig() {
  if (!BRIDGE || !BRIDGE.host || typeof BRIDGE.host.call !== 'function') return defaultPackConfig()
  try {
    return normalizePackConfig(await BRIDGE.host.call('getPluginConfig', {}))
  } catch (err) {
    warn(`getPluginConfig failed: ${err instanceof Error ? err.message : String(err)}`)
    return defaultPackConfig()
  }
}

/**
 * `HH:MM-HH:MM` (24h local) → {start,end} minutes-of-day, or null when the text
 * is not a usable window (empty string is the normal "always allowed" state).
 * A window wrapping past midnight is valid; a zero-length one is no window.
 */
export function parseQuietHours(value) {
  const m = /^(\d{1,2}):(\d{2})\s*-\s*(\d{1,2}):(\d{2})$/.exec(str(value).trim())
  if (!m) return null
  const [sh, sm, eh, em] = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])]
  if (sh > 23 || eh > 23 || sm > 59 || em > 59) return null
  const start = sh * 60 + sm
  const end = eh * 60 + em
  if (start === end) return null
  return { start, end }
}

/**
 * Is `now` inside the quiet window? Start minute is inclusive, end minute is
 * exclusive; garbage windows never suppress a tick.
 */
export function inQuietHours(value, now) {
  const window = parseQuietHours(value)
  if (!window) return false
  const at = new Date(num(now) || Date.now())
  const minutes = at.getHours() * 60 + at.getMinutes()
  return window.start < window.end
    ? minutes >= window.start && minutes < window.end
    : minutes >= window.start || minutes < window.end
}

// ── data root + state ──

function dataRoot() {
  if (DATA_ROOT) return DATA_ROOT
  const env = str(process.env['FATIAO_DATA_ROOT']).trim()
  if (env) DATA_ROOT = env
  return DATA_ROOT
}

/** `<dataRoot>/agent/plugins/proactive/data/state.json` (same layout as pluginsRoot). */
export function statePath(root) {
  return join(root, 'agent', 'plugins', SLUG, 'data', 'state.json')
}

function normalizeWatch(raw) {
  const o = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  return { sessions: o.sessions !== false, artifacts: o.artifacts !== false, jobs: o.jobs !== false, approvals: o.approvals !== false }
}

export function emptyState() {
  return {
    version: 1,
    initialized: false,
    lastCheckAt: 0,
    lastDispatchAt: 0,
    lastVerdict: 'never',
    lastDelta: '',
    checks: 0,
    decisions: 0,
    seen: { sessionIds: [], sessionsMaxAt: 0, artifactIds: [], artifactsMaxAt: 0, jobIds: [], jobsMaxAt: 0, approvalsMaxTs: 0, watch: normalizeWatch(null) },
  }
}

/** Any JSON → a usable state. Never throws (a corrupt file is just "no baseline"). */
export function normalizeState(raw) {
  const base = emptyState()
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return base
  const o = raw
  const seen = o.seen && typeof o.seen === 'object' && !Array.isArray(o.seen) ? o.seen : {}
  const ids = (v) => (Array.isArray(v) ? v.filter((x) => typeof x === 'string' && x !== '').slice(-MAX_SEEN_IDS) : [])
  return {
    version: 1,
    initialized: o.initialized === true,
    lastCheckAt: num(o.lastCheckAt),
    lastDispatchAt: num(o.lastDispatchAt),
    lastVerdict: typeof o.lastVerdict === 'string' ? o.lastVerdict : 'never',
    lastDelta: typeof o.lastDelta === 'string' ? o.lastDelta : '',
    checks: Math.max(0, Math.floor(num(o.checks))),
    decisions: Math.max(0, Math.floor(num(o.decisions))),
    seen: {
      sessionIds: ids(seen.sessionIds),
      sessionsMaxAt: num(seen.sessionsMaxAt),
      artifactIds: ids(seen.artifactIds),
      artifactsMaxAt: num(seen.artifactsMaxAt),
      jobIds: ids(seen.jobIds),
      jobsMaxAt: num(seen.jobsMaxAt),
      approvalsMaxTs: num(seen.approvalsMaxTs),
      watch: normalizeWatch(seen.watch),
    },
  }
}

function readState(root) {
  try {
    return normalizeState(JSON.parse(readFileSync(statePath(root), 'utf-8')))
  } catch {
    return emptyState()
  }
}

/** Same-dir tmp + rename: a half-written state would be read back as "no baseline". */
function writeState(root, state) {
  const file = statePath(root)
  mkdirSync(dirname(file), { recursive: true })
  const tmp = `${file}.tmp-${process.pid}`
  writeFileSync(tmp, JSON.stringify(state, null, 2))
  renameSync(tmp, file)
}

// ── decision log (attribution) ──

/** `<dataRoot>/agent/plugins/proactive/data/decisions.jsonl` (next to state.json). */
export function decisionsPath(root) {
  return join(root, 'agent', 'plugins', SLUG, 'data', 'decisions.jsonl')
}

/**
 * Append one verdict row, then trim to the newest MAX_DECISION_ROWS lines.
 * Returns false (after a warn) on any io error — a decision log is diagnostics,
 * never a reason to fail a tick.
 */
export function appendDecisionRow(root, entry) {
  const file = decisionsPath(root)
  try {
    mkdirSync(dirname(file), { recursive: true })
    appendFileSync(file, `${JSON.stringify(entry)}\n`)
    const lines = readFileSync(file, 'utf-8')
      .split('\n')
      .filter((line) => line.trim() !== '')
    if (lines.length > MAX_DECISION_ROWS) {
      writeFileSync(file, `${lines.slice(-MAX_DECISION_ROWS).join('\n')}\n`)
    }
    return true
  } catch (err) {
    warn(`decision write failed: ${err instanceof Error ? err.message : String(err)}`)
    return false
  }
}

function decisionEntry(fields) {
  const entry = { at: num(fields.at), verdict: str(fields.verdict), delta: str(fields.delta), decidedBy: str(fields.decidedBy) }
  if (fields.model) entry.model = fields.model
  return entry
}

/** Append + return the new `state.decisions` counter (only successful writes count). */
function bumpDecisions(root, state, fields) {
  const ok = appendDecisionRow(root, decisionEntry(fields))
  return Math.max(0, Math.floor(num(state && state.decisions))) + (ok ? 1 : 0)
}

/**
 * Who would decide this turn: the host's `agentRun` result when it names the
 * model, else the configured model in `<dataRoot>/settings.json`, else nothing
 * (the caller then writes `model:unknown`).
 */
export function resolveModelRef(root, result) {
  const res = result && typeof result === 'object' ? result : {}
  const resultProvider = str(res.providerId) || str(res.provider)
  const resultModel = str(res.modelId) || str(res.model)
  if (resultProvider && resultModel) return `${resultProvider}/${resultModel}`
  const settings = readJson(join(root, 'settings.json'))
  if (!settings || typeof settings !== 'object') return ''
  const customs = Array.isArray(settings.customModels) ? settings.customModels.filter((m) => m && typeof m === 'object') : []
  const providerId = str(settings.llmProvider) || (customs.length === 1 ? str(customs[0].id) : '')
  const meta = customs.find((m) => str(m.id) === providerId)
  const modelId = (meta ? str(meta.modelId) : '') || str(settings.llmModel)
  return providerId && modelId ? `${providerId}/${modelId}` : ''
}

function modelDecidedBy(modelRef) {
  return modelRef ? `model:${modelRef}` : 'model:unknown'
}

// ── local facts (read-only) ──

function readJson(file) {
  try {
    return JSON.parse(readFileSync(file, 'utf-8'))
  } catch {
    return null
  }
}

function readJsonl(file, limit) {
  try {
    const rows = []
    for (const line of readFileSync(file, 'utf-8').split('\n')) {
      const text = line.trim()
      if (!text) continue
      try {
        const row = JSON.parse(text)
        if (row && typeof row === 'object') rows.push(row)
      } catch {
        // A torn last line (the writer was mid-append) is normal; skip it.
      }
    }
    return rows.slice(-limit)
  } catch {
    return []
  }
}

function rows(value) {
  return Array.isArray(value) ? value.filter((r) => r && typeof r === 'object') : []
}

/**
 * The four local sources the delta is computed from. Read-only, every block
 * independently fail-open (a missing source is just "no rows") — losing one
 * source can only make the pack quieter, never louder. A source switched OFF on
 * the settings page contributes no rows; `snapshot()` deliberately keeps its old
 * watermark so re-enabling it cannot replay the whole back catalogue.
 */
export function readFacts(root, config) {
  const sources = (config && config.sources) || defaultPackConfig().sources
  const when = (on, read) => (on ? read() : [])
  const sessions = when(sources.sessions, () =>
    rows(readJson(join(root, 'sessions', 'index.json'))?.items).map((it) => ({
      id: str(it.sessionId),
      title: str(it.title) || str(it.firstMessage) || str(it.folderName),
      at: num(it.firstMessageAt) || num(it.createdAt),
    })),
  )
  const artifacts = when(sources.artifacts, () =>
    rows(readJson(join(root, 'artifacts', 'index.json'))?.items).map((it) => ({
      id: str(it.id),
      title: str(it.title),
      at: num(it.updatedAt) || num(it.createdAt),
    })),
  )
  // `pluginJobs.json` is `{version:1, items:[…]}` (automation's savePluginJobs);
  // `jobs` is read too because older fixtures/readers used that spelling — either
  // way an absent key is just "no rows".
  const jobsRaw = when(sources.jobs, () => readJson(join(root, 'pluginJobs.json')))
  const jobs = when(sources.jobs, () =>
    rows(Array.isArray(jobsRaw?.items) ? jobsRaw.items : jobsRaw?.jobs).map((it) => ({
      id: str(it.id),
      title: str(it.name),
      at: num(it.lastRunAt),
    })),
  )
  const approvals = when(sources.approvals, () =>
    readJsonl(join(root, 'logs', 'approvals.jsonl'), 500).map((row) => ({
      id: str(row.toolName),
      title: '',
      allow: row.allow === true,
      at: num(row.ts),
    })),
  )
  return { sessions, artifacts, jobs, approvals }
}

function newest(rowsIn, watermark, limit) {
  return rowsIn
    .filter((r) => r.id !== '' && r.at > watermark)
    .sort((a, b) => b.at - a.at)
    .slice(0, limit)
}

/**
 * What changed since the last check. Newness is decided by the per-source
 * watermark (`at > max seen`), NOT by id membership: an artifact edit bumps
 * `updatedAt`, and that is exactly the kind of thing worth mentioning. The id
 * lists in state stay as diagnostics (and to name rows in the digest).
 */
export function detectDelta(facts, state, sources) {
  const seen = state.seen
  const on = sources || defaultPackConfig().sources
  // A source that was OFF at the previous snapshot starts watching from NOW:
  // its first enabled beat is a private baseline (empty delta, fresh watermark),
  // so turning it back on cannot replay the whole back catalogue as one flood.
  const wasOff = (name) => ((seen && seen.watch) || {})[name] === false
  const active = (name) => on[name] !== false && !wasOff(name)
  const delta = {
    sessions: active('sessions') ? newest(facts.sessions, seen.sessionsMaxAt, MAX_ITEMS_PER_SECTION) : [],
    artifacts: active('artifacts') ? newest(facts.artifacts, seen.artifactsMaxAt, MAX_ITEMS_PER_SECTION) : [],
    jobs: active('jobs') ? newest(facts.jobs, seen.jobsMaxAt, MAX_ITEMS_PER_SECTION) : [],
    approvals: active('approvals') ? newest(facts.approvals, seen.approvalsMaxTs, MAX_ITEMS_PER_SECTION) : [],
  }
  const changed = delta.sessions.length + delta.artifacts.length + delta.jobs.length + delta.approvals.length > 0
  const counts = `${delta.sessions.length}/${delta.artifacts.length}/${delta.jobs.length}/${delta.approvals.length}`
  return { changed, delta, summary: `sessions/artifacts/jobs/approvals=${counts}` }
}

function maxAt(rowsIn) {
  let max = 0
  for (const r of rowsIn) if (r.at > max) max = r.at
  return max
}

function ids(rowsIn) {
  return rowsIn
    .map((r) => r.id)
    .filter((id) => id !== '')
    .slice(0, MAX_SEEN_IDS)
}

function snapshot(facts, config, prev) {
  const on = (config && config.sources) || defaultPackConfig().sources
  const was = (prev && prev.seen) || emptyState().seen
  // Watermarks only ever move forward: a source whose rows were deleted must not
  // drop its watermark (that would replay rows that are still there).
  const up = (current, previous) => Math.max(num(previous), current)
  const keepIds = (next, previous) => (next.length > 0 ? next : previous)
  return {
    sessionIds: on.sessions ? keepIds(ids(facts.sessions), was.sessionIds) : was.sessionIds,
    sessionsMaxAt: on.sessions ? up(maxAt(facts.sessions), was.sessionsMaxAt) : was.sessionsMaxAt,
    artifactIds: on.artifacts ? keepIds(ids(facts.artifacts), was.artifactIds) : was.artifactIds,
    artifactsMaxAt: on.artifacts ? up(maxAt(facts.artifacts), was.artifactsMaxAt) : was.artifactsMaxAt,
    jobIds: on.jobs ? keepIds(ids(facts.jobs), was.jobIds) : was.jobIds,
    jobsMaxAt: on.jobs ? up(maxAt(facts.jobs), was.jobsMaxAt) : was.jobsMaxAt,
    approvalsMaxTs: on.approvals ? up(maxAt(facts.approvals), was.approvalsMaxTs) : was.approvalsMaxTs,
    // Which sources were watched at this snapshot — the next beat needs it to
    // tell "nothing happened" from "we just started watching this source".
    watch: { sessions: on.sessions !== false, artifacts: on.artifacts !== false, jobs: on.jobs !== false, approvals: on.approvals !== false },
  }
}

// ── bounded digest (ported caps from the deleted digest.ts) ──

function age(at, now) {
  if (!(at > 0)) return 'unknown'
  const min = Math.max(0, Math.floor((now - at) / 60000))
  if (min < 1) return 'now'
  if (min < 60) return `${min}m ago`
  const hours = Math.floor(min / 60)
  return hours < 24 ? `${hours}h ago` : `${Math.floor(hours / 24)}d ago`
}

/**
 * Local delta → a bounded, deterministic digest. Truncation drops the OLDEST
 * line first and says so, so a huge data root can never bloat the prompt. Never
 * throws (bad shapes become empty sections).
 */
export function buildDeltaDigest(delta, opts = {}) {
  const now = num(opts.now) || Date.now()
  const maxChars = num(opts.maxChars) > 0 ? Math.floor(num(opts.maxChars)) : MAX_DIGEST_CHARS
  const sections = [
    {
      header: 'SESSIONS',
      lines: rows(delta.sessions).map((r) => ({
        at: r.at,
        text: `- [${age(r.at, now)}] session ${oneLine(r.id, 64)} · ${oneLine(r.title, MAX_TITLE_CHARS) || '(untitled)'}`,
      })),
    },
    {
      header: 'ARTIFACTS',
      lines: rows(delta.artifacts).map((r) => ({
        at: r.at,
        text: `- [${age(r.at, now)}] artifact ${oneLine(r.id, 64)} · ${oneLine(r.title, MAX_TITLE_CHARS) || '(untitled)'}`,
      })),
    },
    {
      header: 'SCHEDULED JOB RUNS',
      lines: rows(delta.jobs).map((r) => ({
        at: r.at,
        text: `- [${age(r.at, now)}] job ${oneLine(r.id, 64)} · ${oneLine(r.title, MAX_TITLE_CHARS) || '(unnamed)'}`,
      })),
    },
    {
      header: 'APPROVALS',
      lines: rows(delta.approvals).map((r) => ({
        at: r.at,
        text: `- [${age(r.at, now)}] ${oneLine(r.id, 64) || 'tool'} · ${r.allow ? 'allowed' : 'denied'}`,
      })),
    },
  ]
  const render = () => {
    const out = ['LOCAL DELTA (newest first; times are relative to NOW)', `NOW: ${new Date(now).toISOString()}`, '']
    for (const section of sections) {
      out.push(`${section.header} (${section.lines.length})`)
      if (section.lines.length === 0) out.push('- (none)')
      for (const line of section.lines) out.push(line.text)
      out.push('')
    }
    return out.join('\n').trimEnd()
  }
  let text = render()
  let dropped = 0
  while (text.length > maxChars) {
    let victim = null
    for (const section of sections) {
      for (let i = 0; i < section.lines.length; i += 1) {
        if (victim === null || section.lines[i].at < victim.line.at) victim = { section, index: i, line: section.lines[i] }
      }
    }
    if (victim === null) break
    victim.section.lines.splice(victim.index, 1)
    dropped += 1
    text = render()
  }
  if (dropped > 0) {
    text = `${text}\n…[truncated ${dropped} older item${dropped === 1 ? '' : 's'} to stay within ${maxChars} chars]`
  }
  return text.length > maxChars ? text.slice(0, maxChars) : text
}

// ── the judge/write goal ──

/** UI locale, same priority as the other packs (file → env → zh). */
export function readUiLocale(root) {
  try {
    const fromFile = readFileSync(join(root, 'ui-locale'), 'utf-8').trim()
    if (fromFile) return fromFile.toLowerCase()
  } catch {
    // no ui-locale file is the normal first-launch state
  }
  const env = str(process.env['FATIAO_UI_LOCALE']).trim()
  return env ? env.toLowerCase() : 'zh'
}

function languageName(locale) {
  return locale.startsWith('zh') ? 'Chinese (简体中文)' : 'English'
}

/**
 * The one prompt this pack sends. It must (a) name the job as the hourly
 * proactive check, (b) demand the exact `SILENT` sentinel otherwise, (c) name
 * the concrete session/artifact/job, and (d) stay bounded by the digest cap.
 */
export function buildGoal(digest, locale, now) {
  const lang = languageName(locale)
  const lines = [
    'This is the hourly proactive check of the desktop agent app. You are running unattended on the main chat.',
    '',
    'Decide whether anything in the local delta below genuinely deserves interrupting the user right now.',
    'Worth interrupting means: the user asked for something and it is ready, a scheduled job failed or produced something notable, a long task finished, or an approval was denied and blocks progress. Routine churn is NOT worth it.',
    '',
    'Rules:',
    `1. If and only if it is genuinely worth interrupting, reply with ONE short message of 1-3 sentences in ${lang}, naming the concrete session / artifact / job (use its id or title from the delta). Be specific and concrete; no preamble, no headings, no lists.`,
    `2. Otherwise reply with exactly ${SILENT} (five capital letters) and nothing else — no explanation, no punctuation, no code block. The check is \`reply.trim() === "${SILENT}"\`.`,
    '3. Never invent facts. Only reference rows that appear in the delta below.',
    '',
    `UI language: ${lang}`,
    '',
    digest,
  ]
  const goal = lines.join('\n')
  return goal.length > MAX_GOAL_CHARS ? goal.slice(0, MAX_GOAL_CHARS) : goal
}

// ── one tick ──

/**
 * One hourly beat. **Never throws** — every failure is a warn, and the state is
 * only advanced after a dispatch the host accepted.
 */
export async function tick(nowArg) {
  const now = num(nowArg) || Date.now()
  const busyRoot = _ticking ? dataRoot() : ''
  if (_ticking) {
    // A re-entrant beat is still a verdict worth attributing (when we have a root).
    if (busyRoot) appendDecisionRow(busyRoot, decisionEntry({ at: now, verdict: 'busy', delta: '', decidedBy: 'rule:busy' }))
    return { status: 'busy' }
  }
  const root = dataRoot()
  if (!root) return { status: 'no-data-root' }
  _ticking = true
  try {
    const config = await readPackConfig()
    _config = config
    reconfigureInterval(config.intervalMs)
    let state = readState(root)

    // Quiet hours: not a dispatch decision at all. The delta stays unconsumed
    // (`seen` / `lastDispatchAt` untouched), so it is retried as soon as the
    // window ends — exactly like a failed dispatch.
    if (inQuietHours(config.quietHours, now)) {
      state = {
        ...state,
        lastCheckAt: now,
        lastVerdict: 'quiet',
        checks: state.checks + 1,
        decisions: bumpDecisions(root, state, { at: now, verdict: 'quiet', delta: '', decidedBy: 'rule:quiet-hours' }),
      }
      try {
        writeState(root, state)
      } catch (err) {
        warn(`state write failed (quiet): ${err instanceof Error ? err.message : String(err)}`)
      }
      return { status: 'quiet' }
    }

    const facts = readFacts(root, config)

    // First ever run: take a baseline instead of dumping the whole history into
    // one "interrupt". Silence is free; the next hour only sees the new rows.
    if (!state.initialized) {
      // The baseline "decides" over the whole existing history; record what it
      // swallowed so a later reader can tell "nothing happened" from "we never
      // looked at the back catalogue".
      const baselineDelta = detectDelta(facts, emptyState(), config.sources).summary
      state = {
        ...state,
        initialized: true,
        lastCheckAt: now,
        lastVerdict: 'baseline',
        lastDelta: 'baseline',
        checks: state.checks + 1,
        seen: snapshot(facts, config, state),
        decisions: bumpDecisions(root, state, { at: now, verdict: 'baseline', delta: baselineDelta, decidedBy: 'rule:baseline' }),
      }
      try {
        writeState(root, state)
      } catch (err) {
        warn(`baseline state write failed: ${err instanceof Error ? err.message : String(err)}`)
      }
      return { status: 'baseline' }
    }

    const found = detectDelta(facts, state, config.sources)

    // Silence is free: nothing new ⇒ record the check, spend zero tokens. The
    // snapshot is still refreshed, because a source switched off/on becomes
    // "watched" here — that is what keeps its re-enable from flooding later.
    if (!found.changed) {
      state = {
        ...state,
        lastCheckAt: now,
        lastVerdict: 'silent-no-delta',
        lastDelta: found.summary,
        checks: state.checks + 1,
        seen: snapshot(facts, config, state),
        decisions: bumpDecisions(root, state, { at: now, verdict: 'silent-no-delta', delta: found.summary, decidedBy: 'rule:no-delta' }),
      }
      try {
        writeState(root, state)
      } catch (err) {
        warn(`state write failed (silent): ${err instanceof Error ? err.message : String(err)}`)
      }
      return { status: 'silent-no-delta' }
    }

    if (!BRIDGE || !BRIDGE.host || typeof BRIDGE.host.call !== 'function') {
      warn('bridge host port unavailable; skipping dispatch')
      bumpDecisions(root, state, { at: now, verdict: 'error', delta: found.summary, decidedBy: 'rule:no-host' })
      return { status: 'error', detail: 'no-host' }
    }

    const digest = buildDeltaDigest(found.delta, { now })
    const locale = readUiLocale(root)
    const goal = buildGoal(digest, locale, now)
    let result
    try {
      result = await BRIDGE.host.call('agentRun', {
        sessionId: 'main',
        goal,
        hiddenUserTurn: true,
        permissionMode: { approvals: 'skip' },
        callerSlug: SLUG,
      })
    } catch (err) {
      // Do NOT touch state: the same delta is retried on the next hourly beat.
      warn(`agentRun failed: ${err instanceof Error ? err.message : String(err)}`)
      const ref = resolveModelRef(root, null)
      bumpDecisions(root, state, { at: now, verdict: 'dispatch-failed', delta: found.summary, decidedBy: modelDecidedBy(ref), model: ref })
      return { status: 'dispatch-failed' }
    }
    if (!result || result.ok !== true) {
      const message = result && typeof result.message === 'string' ? result.message : 'agentRun returned not-ok'
      warn(`agentRun rejected: ${message}`)
      const ref = resolveModelRef(root, result)
      bumpDecisions(root, state, { at: now, verdict: 'dispatch-failed', delta: found.summary, decidedBy: modelDecidedBy(ref), model: ref })
      return { status: 'dispatch-failed', detail: message }
    }
    const modelRef = resolveModelRef(root, result)

    // Dispatch accepted ⇒ the delta is now "seen".
    state = {
      ...state,
      lastCheckAt: now,
      lastDispatchAt: now,
      lastVerdict: 'dispatched',
      lastDelta: found.summary,
      checks: state.checks + 1,
      seen: snapshot(facts, config, state),
      decisions: bumpDecisions(root, state, { at: now, verdict: 'dispatched', delta: found.summary, decidedBy: modelDecidedBy(modelRef), model: modelRef }),
    }
    try {
      writeState(root, state)
    } catch (err) {
      warn(`state write failed (dispatched): ${err instanceof Error ? err.message : String(err)}`)
    }
    return { status: 'dispatched' }
  } catch (err) {
    // Belt-and-suspenders: readFacts/readState are individually fail-open, so
    // this only catches the truly unexpected.
    warn(`tick failed: ${err instanceof Error ? err.message : String(err)}`)
    appendDecisionRow(root, decisionEntry({ at: now, verdict: 'error', delta: '', decidedBy: 'rule:error' }))
    return { status: 'error' }
  } finally {
    _ticking = false
  }
}

// ── timer ──

/**
 * Arm the live interval, replacing any previous one. Single handle by
 * construction: `_intervalMs` is only written here, and `_timer` is only ever
 * assigned via this function (start or re-arm), never a second one.
 */
function applyInterval(ms) {
  if (_timer) clearInterval(_timer)
  _timer = setInterval(() => tick(), ms)
  _timer.unref?.()
  _intervalMs = ms
}

/**
 * Follow the saved `interval` without an app restart. The host does not reload a
 * pack backend on config save, so the beat itself re-arms; `_firstTimer` is left
 * alone because the first beat has already fired by then.
 */
function reconfigureInterval(ms) {
  if (!_timer || ms === _intervalMs) return
  applyInterval(ms)
}

/** Guard double-start: a host that emits app-ready + plugin-enabled runs ONE timer. */
export function startTick() {
  if (_timer || _firstTimer) return false
  // The sandbox worker replays app-ready after load and has no main-chat run
  // port; a second timer there would double-dispatch and leak a rejection.
  if (isWorkerSeat()) return false
  _firstTimer = setTimeout(() => {
    _firstTimer = null
    return tick()
  }, FIRST_TICK_DELAY_MS)
  _firstTimer.unref?.()
  applyInterval(TICK_INTERVAL_MS)
  return true
}

export function stopTick() {
  if (_timer) {
    clearInterval(_timer)
    _timer = null
  }
  if (_firstTimer) {
    clearTimeout(_firstTimer)
    _firstTimer = null
  }
}

function statusReport() {
  const root = dataRoot()
  const state = root ? readState(root) : emptyState()
  const config = _config || defaultPackConfig()
  return {
    ok: true,
    slug: SLUG,
    dataRoot: root,
    seat: BRIDGE && BRIDGE.seat ? BRIDGE.seat : 'main',
    ticking: !!_timer,
    intervalMs: _intervalMs,
    firstDelayMs: FIRST_TICK_DELAY_MS,
    config: { intervalMs: config.intervalMs, sources: { ...config.sources }, quietHours: config.quietHours },
    lastCheckAt: state.lastCheckAt,
    lastDispatchAt: state.lastDispatchAt,
    lastVerdict: state.lastVerdict,
    lastDelta: state.lastDelta,
    checks: state.checks,
    decisions: state.decisions,
    seen: state.seen,
  }
}

// ── register ──

export function register(bridge) {
  BRIDGE = bridge
  const envRoot = str(process.env['FATIAO_DATA_ROOT']).trim()
  if (envRoot) DATA_ROOT = envRoot
  if (!DATA_ROOT && bridge && typeof bridge.dataRoot === 'string' && bridge.dataRoot.trim()) {
    DATA_ROOT = bridge.dataRoot.trim()
  }

  // The host re-applies this after every reload (fresh module state).
  bridge.registerService('setDataRoot', (args) => {
    const root = args && typeof args.root === 'string' ? args.root.trim() : ''
    if (root) DATA_ROOT = root
    return { ok: true }
  })

  // Troubleshooting surface (tools.json kind:'native', host seat).
  bridge.registerTool('status', () => statusReport())

  bridge.onLifecycle((event) => {
    const type = event && typeof event.type === 'string' ? event.type : ''
    if (type === 'app-ready' || type === 'plugin-enabled') startTick()
    if (type === 'before-quit' || type === 'plugin-disabled') stopTick()
  })

  return () => stopTick()
}

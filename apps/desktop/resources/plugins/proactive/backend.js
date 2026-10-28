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
//  5. **Every verdict is attributed.** Each tick appends one row to
//     `data/decisions.jsonl` saying what it decided AND who decided it
//     (`rule:baseline` / `rule:no-delta` = zero model calls,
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
    seen: { sessionIds: [], sessionsMaxAt: 0, artifactIds: [], artifactsMaxAt: 0, jobIds: [], jobsMaxAt: 0, approvalsMaxTs: 0 },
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
 * source can only make the pack quieter, never louder.
 */
export function readFacts(root) {
  const sessions = rows(readJson(join(root, 'sessions', 'index.json'))?.items).map((it) => ({
    id: str(it.sessionId),
    title: str(it.title) || str(it.firstMessage) || str(it.folderName),
    at: num(it.firstMessageAt) || num(it.createdAt),
  }))
  const artifacts = rows(readJson(join(root, 'artifacts', 'index.json'))?.items).map((it) => ({
    id: str(it.id),
    title: str(it.title),
    at: num(it.updatedAt) || num(it.createdAt),
  }))
  // `pluginJobs.json` is `{version:1, items:[…]}` (automation's savePluginJobs);
  // `jobs` is read too because older fixtures/readers used that spelling — either
  // way an absent key is just "no rows".
  const jobsRaw = readJson(join(root, 'pluginJobs.json'))
  const jobs = rows(Array.isArray(jobsRaw?.items) ? jobsRaw.items : jobsRaw?.jobs).map((it) => ({
    id: str(it.id),
    title: str(it.name),
    at: num(it.lastRunAt),
  }))
  const approvals = readJsonl(join(root, 'logs', 'approvals.jsonl'), 500).map((row) => ({
    id: str(row.toolName),
    title: '',
    allow: row.allow === true,
    at: num(row.ts),
  }))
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
export function detectDelta(facts, state) {
  const seen = state.seen
  const delta = {
    sessions: newest(facts.sessions, seen.sessionsMaxAt, MAX_ITEMS_PER_SECTION),
    artifacts: newest(facts.artifacts, seen.artifactsMaxAt, MAX_ITEMS_PER_SECTION),
    jobs: newest(facts.jobs, seen.jobsMaxAt, MAX_ITEMS_PER_SECTION),
    approvals: newest(facts.approvals, seen.approvalsMaxTs, MAX_ITEMS_PER_SECTION),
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

function snapshot(facts) {
  return {
    sessionIds: ids(facts.sessions),
    sessionsMaxAt: maxAt(facts.sessions),
    artifactIds: ids(facts.artifacts),
    artifactsMaxAt: maxAt(facts.artifacts),
    jobIds: ids(facts.jobs),
    jobsMaxAt: maxAt(facts.jobs),
    approvalsMaxTs: maxAt(facts.approvals),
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
    const facts = readFacts(root)
    let state = readState(root)

    // First ever run: take a baseline instead of dumping the whole history into
    // one "interrupt". Silence is free; the next hour only sees the new rows.
    if (!state.initialized) {
      // The baseline "decides" over the whole existing history; record what it
      // swallowed so a later reader can tell "nothing happened" from "we never
      // looked at the back catalogue".
      const baselineDelta = detectDelta(facts, emptyState()).summary
      state = {
        ...state,
        initialized: true,
        lastCheckAt: now,
        lastVerdict: 'baseline',
        lastDelta: 'baseline',
        checks: state.checks + 1,
        seen: snapshot(facts),
        decisions: bumpDecisions(root, state, { at: now, verdict: 'baseline', delta: baselineDelta, decidedBy: 'rule:baseline' }),
      }
      try {
        writeState(root, state)
      } catch (err) {
        warn(`baseline state write failed: ${err instanceof Error ? err.message : String(err)}`)
      }
      return { status: 'baseline' }
    }

    const found = detectDelta(facts, state)

    // Silence is free: nothing new ⇒ record the check, spend zero tokens.
    if (!found.changed) {
      state = {
        ...state,
        lastCheckAt: now,
        lastVerdict: 'silent-no-delta',
        lastDelta: found.summary,
        checks: state.checks + 1,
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
      seen: snapshot(facts),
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
  _timer = setInterval(() => tick(), TICK_INTERVAL_MS)
  _timer.unref?.()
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
  return {
    ok: true,
    slug: SLUG,
    dataRoot: root,
    seat: BRIDGE && BRIDGE.seat ? BRIDGE.seat : 'main',
    ticking: !!_timer,
    intervalMs: TICK_INTERVAL_MS,
    firstDelayMs: FIRST_TICK_DELAY_MS,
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

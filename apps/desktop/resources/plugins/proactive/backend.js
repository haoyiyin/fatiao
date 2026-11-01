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
//     the last successful check (sessions/index.json, artifacts/index.json) and
//     compare with `state.json`'s last-seen watermarks. No new row ⇒ write
//     `lastCheckAt` and return with ZERO `host.call`s (spends no user tokens).
//     QA-1028 (#3): the watched set is sessions + artifacts ONLY — the user's
//     own words. Scheduled job runs and approval rows are deliberately NOT
//     sources: they are noisy and the user never asked to be told about them.
//     Both files still exist on disk; this pack simply never reads them.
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
//     The pack's `options.json` (cadence / mode / quiet hours) is read through
//     `getPluginConfig` on every beat: the host does not reload a pack on config
//     save, so nothing here may be cached across beats.
//  5. **Every verdict is attributed.** Each tick appends one row to
//     `data/decisions.jsonl` saying what it decided AND who decided it
//     (`rule:baseline` / `rule:no-delta` / `rule:quiet-hours` = zero model calls,
//     `model:<provider>/<modelId>` = a real dispatch). Without that line there
//     is no way to answer "why did it never say anything useful" later. The log
//     is capped at the newest 200 rows and a failed write only warns.
//  6. **At most one dispatch per delta** (#221). A beat that is about to spend a
//     model call first writes a content-addressed `deltaId` (sha256 over the
//     delta rows) and an in-flight `pendingDispatch` marker, then appends a
//     `{verdict:'dispatching'}` trace row — all BEFORE the call. A beat whose
//     deltaId matches a dispatch from the last DISPATCH_DEDUPE_MS (or an
//     in-flight marker left behind by a beat whose state write was lost) is
//     `duplicate`: zero model calls, delta consumed.
//  7. **`mode:'observe'` is a dry run** (#219). In observe the judge is the
//     host's `completeOnce` port — a single-shot completion with NO chat surface,
//     so nothing can leak. The beat records what it *would* have said
//     (`wouldSay`) plus the rows it judged (`evidence`) and sends nothing.
//  8. **Muting is a first-class verdict input** (#223). The `mute` / `unmute`
//     tools drop `session:<id>` / `artifact:<id>` rows out of the delta for
//     MUTE_DEFAULT_MS days (or until `unmute`), so one noisy subject can be
//     silenced without silencing the pack.
//  9. **A proposal is a record, not a permission** (#226). A `would-dispatch`
//     beat also appends one row to `data/proposals.jsonl` saying what it WOULD
//     do (`action` from the closed `PROPOSAL_ACTIONS` vocabulary, a
//     `session:<id>` / `artifact:<id>` / `main` target — never a path, and
//     `grant:'mode:observe'`). NOTHING is executed: no new host service, no
//     allowlist change. `#228` is the issue that would add permission.
//
// Pure ESM, node builtins only, no top-level await. The host calls register()
// once per (re)load and re-applies setDataRoot after every reload.

import { createHash } from 'node:crypto'
import { appendFileSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

const SLUG = 'proactive'

/** One tick per hour (user decision: 每小时一次, no daily cap). */
export const TICK_INTERVAL_MS = 60 * 60 * 1000
/** First tick after start: give the app a minute to finish booting. */
export const FIRST_TICK_DELAY_MS = 60 * 1000
/** The only cadences the settings page offers, in minutes (options.json `interval`). */
export const INTERVAL_CHOICES_MINUTES = [30, 60, 120, 240]
/** The two local fact sources, in `state.seen` / `delta` order (QA-1028 §3). */
export const SOURCE_NAMES = ['sessions', 'artifacts']
/**
 * QA-1028 #3b (user round 2): both sources are ALWAYS on. They were per-source
 * switches on the settings page, and the user asked for them gone — a pack whose
 * whole point is "watch my local activity" should not offer to watch nothing.
 * `sources` stays in the config shape because `readFacts`/`detectDelta` take it,
 * but nothing can turn a source off any more.
 */
export const SOURCE_ALWAYS_ON = Object.freeze({ sessions: true, artifacts: true })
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
/**
 * Cap on `proposals.jsonl` rows (#226). Deliberately the SAME number and the
 * SAME trim-to-newest mechanism as decisions.jsonl — the spec forbids inventing
 * a second retention scheme, so the two logs age out identically.
 */
export const MAX_PROPOSAL_ROWS = MAX_DECISION_ROWS
/** Cap on one-line `why` text in a decision / proposal row. */
export const MAX_WHY_CHARS = 200
/** Cap on the one-line `scope` (claimed blast radius) in a proposal row (#226). */
export const MAX_SCOPE_CHARS = 120
/**
 * The closed proposal vocabulary (#226). A proposal row's `action` is exactly
 * one of these; anything else writes NOTHING (a free-form verb would make the
 * log unqueryable). Exported so `docsContract.selfcheck.mjs` can pin the docs
 * and the backend to the same list — there is no second copy anywhere.
 */
export const PROPOSAL_ACTIONS = [
  'todo.create', // write a todo row
  'artifact.rename', // tidy / rename an artifact
  'agent.produce', // start an agent run that produces an artifact
  'artifact.edit', // edit an artifact's content
]
/**
 * Who authorized a proposal. In this wave the only value is `mode:observe`: the
 * user turning the dry run on authorizes WRITING THE RECORD, nothing more.
 * `#228` adds the standing-rule values; a proposal is never a permission.
 */
export const PROPOSAL_GRANT = 'mode:observe'
/**
 * The exact verdict vocabulary, exported so the docs gate and the settings copy
 * cannot drift from what `tick()` actually writes (#219/#221/#223).
 */
export const VERDICTS = [
  'baseline', // first ever beat: take watermarks, stay silent
  'silent-no-delta', // nothing new: zero host calls
  'quiet', // inside quiet hours: delta kept for later
  'silent-judged', // observe only: the judge said it is not worth interrupting
  'would-dispatch', // observe only: the judge said it IS worth it; nothing sent
  'unattributed', // observe only: the judge reply could not be attributed to the delta
  'dispatched', // auto: agentRun accepted
  'duplicate', // this exact delta was already dispatched recently
  'dispatch-failed', // the host rejected / threw
  'busy', // a beat was already running
  'error', // truly unexpected
]
/** `mode` accepts exactly these two values; anything else falls back to `auto`. */
export const MODE_CHOICES = ['auto', 'observe']
/** A delta is dispatched at most once per this window (#221). */
export const DISPATCH_DEDUPE_MS = 6 * 60 * 60 * 1000
/** How long a `mute` lasts unless `permanent:true` (#223). */
export const MUTE_DEFAULT_MS = 7 * 24 * 60 * 60 * 1000
/** Cap on `state.muted`, newest kept. */
export const MAX_MUTED = 50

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
    sources: { ...SOURCE_ALWAYS_ON },
    quietHours: '',
    // #219: `auto` keeps today's behaviour for everyone who never touches the
    // settings page; `observe` is the opt-in dry run.
    mode: 'auto',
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
  // QA-1028 #3b: the sources are not configurable any more — a stale
  // `watchSessions:false` left in an old config.json must not silence the pack.
  base.sources = { ...SOURCE_ALWAYS_ON }
  if (typeof o.quietHours === 'string') base.quietHours = o.quietHours.trim()
  // #219: only the two known gears are accepted. An unparseable value must
  // NEVER silence the pack, so anything else is `auto` (the loud default).
  if (MODE_CHOICES.includes(str(o.mode).trim())) base.mode = str(o.mode).trim()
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
  return { sessions: o.sessions !== false, artifacts: o.artifacts !== false }
}

/** The in-flight dispatch marker: `{id, at}`, both empty when nothing is in flight. */
function normalizePending(raw) {
  const o = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  return { id: str(o.id), at: num(o.at) }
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
    // #221: at-most-one-dispatch-per-delta bookkeeping.
    lastDispatchId: '',
    pendingDispatch: { id: '', at: 0 },
    // #223: muted subjects (`session:<id>` / `artifact:<id>`).
    muted: [],
    seen: { sessionIds: [], sessionsMaxAt: 0, artifactIds: [], artifactsMaxAt: 0, watch: normalizeWatch(null) },
  }
}

/**
 * `[{key, at, note, until}]` → a usable mute list. A non-string / empty key can
 * never be matched to a row, so it is dropped rather than carried (a mute that
 * silences nothing is a lie in the record). `until` is 0 for permanent.
 */
export function normalizeMuted(raw) {
  if (!Array.isArray(raw)) return []
  const out = []
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue
    if (typeof entry.key !== 'string') continue
    const key = entry.key.trim()
    if (!key) continue
    out.push({ key, at: num(entry.at), note: oneLine(entry.note, MAX_WHY_CHARS), until: Math.max(0, num(entry.until)) })
  }
  // Newest kept: the cap must never evict the mute the user just set.
  return out.slice(-MAX_MUTED)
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
    // #221: an older state file has neither field — the defaults mean "nothing
    // has ever been dispatched", which is exactly right.
    lastDispatchId: str(o.lastDispatchId),
    pendingDispatch: normalizePending(o.pendingDispatch),
    // #223: a mute list from a newer version is kept; a corrupt one is dropped.
    muted: normalizeMuted(o.muted),
    seen: {
      sessionIds: ids(seen.sessionIds),
      sessionsMaxAt: num(seen.sessionsMaxAt),
      artifactIds: ids(seen.artifactIds),
      artifactsMaxAt: num(seen.artifactsMaxAt),
      // `jobIds` / `jobsMaxAt` / `approvalsMaxTs` from a pre-QA-1028 state file
      // are simply not read: the sources are gone, not disabled.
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
  // #223: expired mutes are pruned here — a successful state write is the only
  // thing that edits the file, so this is the one place pruning can happen
  // without a second read/modify/write race against the beat.
  const at = Date.now()
  const pruned = {
    ...state,
    muted: normalizeMuted(state && state.muted).filter((entry) => entry.until === 0 || entry.until > at),
  }
  writeFileSync(tmp, JSON.stringify(pruned, null, 2))
  renameSync(tmp, file)
}

// ── decision log (attribution) ──

/** `<dataRoot>/agent/plugins/proactive/data/decisions.jsonl` (next to state.json). */
export function decisionsPath(root) {
  return join(root, 'agent', 'plugins', SLUG, 'data', 'decisions.jsonl')
}

/** `<dataRoot>/agent/plugins/proactive/data/proposals.jsonl` (#226, next to state.json). */
export function proposalsPath(root) {
  return join(root, 'agent', 'plugins', SLUG, 'data', 'proposals.jsonl')
}

/**
 * Keys already warned about, so "a bad action ⇒ warn once" really is ONCE per
 * process instead of one line per hourly beat forever (the log is not a linter).
 */
const _warnedOnce = new Set()
function warnOnce(key, line) {
  if (_warnedOnce.has(key)) return
  _warnedOnce.add(key)
  warn(line)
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
  // #222: the rows this verdict judged. Only added when there is something to
  // name — the row must not grow `undefined` / empty fields (it is a log line
  // a human reads, and `JSON.stringify` would print `"evidence":[]` forever).
  const evidence = Array.isArray(fields.evidence) ? fields.evidence.filter((e) => e && str(e.id) !== '') : []
  if (evidence.length > 0) entry.evidence = evidence
  // Where those rows came from: the rule's digest (`auto`, and any observe beat
  // whose citation did not survive) or the ids the judge itself cited
  // (`would-dispatch`). A reader must be able to tell a model's claim from the
  // pack's own bookkeeping.
  const evidenceFrom = str(fields.evidenceFrom)
  if (evidence.length > 0 && (evidenceFrom === 'rule:digest' || evidenceFrom === 'model:cited')) entry.evidenceFrom = evidenceFrom
  const why = oneLine(fields.why, MAX_WHY_CHARS)
  if (why) entry.why = why
  // #219: observe mode records what it WOULD have said. Only present on a
  // `would-dispatch` row, and already capped by the caller.
  const wouldSay = oneLine(fields.wouldSay, MAX_MESSAGE_CHARS)
  if (wouldSay) entry.wouldSay = wouldSay
  // #221: the content-addressed delta identity, so a later reader can tell
  // "this exact delta was already handled" from "a new one arrived".
  const id = str(fields.deltaId)
  if (id) entry.deltaId = id
  // #226: the proposal this verdict cross-references (`proposals.jsonl` row id,
  // which IS the deltaId). Only present on a beat that actually proposed.
  const proposal = str(fields.proposal)
  if (proposal) entry.proposal = proposal
  return entry
}

// ── proposal log (#226: it records what it WOULD do, executes nothing) ──

/**
 * `session:<id>` / `artifact:<id>` / `main` — the ONLY accepted proposal
 * targets. Never a path: same rule as #223's mute keys, because the delta facts
 * carry no path, so a path in the record would be a claim the pack cannot back.
 * Returns '' for anything else (the caller then writes no row at all).
 */
export function proposalTargetFor(evidenceRows) {
  for (const row of Array.isArray(evidenceRows) ? evidenceRows : []) {
    if (!row || typeof row !== 'object') continue
    const id = str(row.id)
    if (id === '') continue
    if (row.source === 'sessions') return `session:${id}`
    if (row.source === 'artifacts') return `artifact:${id}`
  }
  return ''
}

/**
 * The `target` a proposal may name: exactly `main` or `<session|artifact>:<id>`,
 * and nothing that could be read as a filesystem path.
 */
export function validProposalTarget(value) {
  const target = str(value).trim()
  if (target === 'main') return target
  const m = /^(session|artifact):(.+)$/.exec(target)
  if (!m) return ''
  const id = m[2].trim()
  if (id === '') return ''
  // A path is never a valid id: the facts the pack reads carry ids only.
  if (/[/\\]/.test(id) || id === '.' || id === '..') return ''
  return `${m[1]}:${id}`
}

/**
 * Which of the four closed actions a beat's cited rows imply. Deterministic and
 * boring on purpose: the judge MAY name an action (it is then validated against
 * PROPOSAL_ACTIONS — anything else writes nothing, warn once); when it does not,
 * the pack derives one from the KIND of row that earned the interrupt — an
 * artifact row means "edit that artifact", a conversation row means "write a
 * todo row about it". `agent.produce` / `artifact.rename` stay in the vocabulary
 * for `#228`, where the judge carries an explicit action; nothing here invents one.
 */
export function proposalActionFor(evidenceRows) {
  const seen = new Set()
  for (const row of Array.isArray(evidenceRows) ? evidenceRows : []) {
    if (!row || typeof row !== 'object') continue
    if (str(row.id) === '') continue
    if (row.source === 'artifacts') return 'artifact.edit'
    if (row.source === 'sessions') seen.add('sessions')
  }
  return seen.has('sessions') ? 'todo.create' : ''
}

/**
 * The target a proposal names. `agent.produce` is the one action whose subject
 * is the main conversation (it starts a run that produces an artifact); every
 * other action names the row that earned the interrupt. Never a path.
 */
export function proposalTargetForAction(action, evidenceRows) {
  if (action === 'agent.produce') return 'main'
  return proposalTargetFor(evidenceRows)
}

/**
 * The claimed blast radius, one line, ≤ MAX_SCOPE_CHARS. A fixed mapping per
 * target kind rather than free text: a scope the pack cannot state is a scope it
 * cannot claim.
 */
export function proposalScopeFor(target) {
  const clean = validProposalTarget(target)
  if (clean === 'main') return 'one agent run on the main conversation'
  if (clean.startsWith('session:')) return 'one todo row about that conversation'
  if (clean.startsWith('artifact:')) return 'one artifact, its content only'
  return ''
}

/**
 * Any fields → a usable proposal row, or null when the row would lie. Pure, so
 * the gate can drive it directly. Rules:
 *  · `id` IS the content-addressed `deltaId` (one proposal per delta) — no second id;
 *  · `action` must be in `PROPOSAL_ACTIONS` (warn once, write nothing otherwise);
 *  · `target` must be `session:<id>` / `artifact:<id>` / `main`, never a path;
 *  · `grant` may only be `mode:observe` in this wave — a proposal is a record,
 *    not a permission, so a row claiming any other authority is refused.
 */
export function buildProposal(fields) {
  const f = fields && typeof fields === 'object' ? fields : {}
  const deltaIdValue = str(f.deltaId) || str(f.id)
  if (deltaIdValue === '') {
    warnOnce('proposal:no-delta-id', 'proposal skipped: no deltaId (a proposal needs the delta identity)')
    return null
  }
  // Exact membership, no normalisation: the vocabulary is closed, and the judge
  // path already trims before it gets here (so a padded valid action from the
  // model still lands, while a caller passing garbage writes nothing).
  const action = str(f.action)
  if (!PROPOSAL_ACTIONS.includes(action)) {
    warnOnce(`proposal:action:${action}`, `proposal skipped: ${JSON.stringify(action)} is not one of ${PROPOSAL_ACTIONS.join(', ')}`)
    return null
  }
  const target = validProposalTarget(f.target)
  if (target === '') {
    warnOnce(`proposal:target:${str(f.target)}`, `proposal skipped: target ${JSON.stringify(str(f.target))} is not session:<id> / artifact:<id> / main`)
    return null
  }
  const grant = str(f.grant) || PROPOSAL_GRANT
  if (grant !== PROPOSAL_GRANT) {
    warnOnce(`proposal:grant:${grant}`, `proposal skipped: grant ${JSON.stringify(grant)} is not ${PROPOSAL_GRANT} (a proposal is not a permission)`)
    return null
  }
  const evidence = (Array.isArray(f.evidence) ? f.evidence : [])
    .filter((e) => e && typeof e === 'object' && str(e.id) !== '')
    .map((e) => ({ source: str(e.source), id: str(e.id), at: num(e.at) }))
    .slice(0, MAX_ITEMS_PER_SECTION)
  const why = oneLine(f.why, MAX_WHY_CHARS) || 'judge: worth interrupting'
  const scope = oneLine(f.scope, MAX_SCOPE_CHARS) || proposalScopeFor(target)
  const row = { id: deltaIdValue, at: num(f.at), deltaId: deltaIdValue, action, target, why, scope, evidence, grant }
  return row
}

/**
 * Append one proposal row, then trim to the newest MAX_PROPOSAL_ROWS lines —
 * the exact mechanism `appendDecisionRow` uses (the spec forbids a second
 * retention scheme). Returns false (after a warn) on any io error: a proposal
 * log is a record, never a reason to fail a beat.
 */
export function appendProposalRow(root, entry) {
  const file = proposalsPath(root)
  try {
    mkdirSync(dirname(file), { recursive: true })
    appendFileSync(file, `${JSON.stringify(entry)}\n`)
    const lines = readFileSync(file, 'utf-8')
      .split('\n')
      .filter((line) => line.trim() !== '')
    if (lines.length > MAX_PROPOSAL_ROWS) {
      writeFileSync(file, `${lines.slice(-MAX_PROPOSAL_ROWS).join('\n')}\n`)
    }
    return true
  } catch (err) {
    warn(`proposal write failed: ${err instanceof Error ? err.message : String(err)}`)
    return false
  }
}

/**
 * Build + append. Returns the row that actually landed on disk, or null when
 * nothing was written (invalid action / target / grant, or an io error) — the
 * caller then omits the `proposal` cross-reference from its decision row, so
 * the two logs can never point at a row that does not exist.
 */
export function writeProposal(root, fields) {
  const row = buildProposal(fields)
  if (row === null) return null
  return appendProposalRow(root, row) ? row : null
}

/**
 * `proposals.jsonl` → rows, newest last. Never throws: a corrupt line is
 * skipped, a missing file is an empty log. The `status` tool reports
 * `{count, newest}` from this, so what it says is what is on disk.
 */
export function readProposals(root) {
  try {
    return readFileSync(proposalsPath(root), 'utf-8')
      .split('\n')
      .filter((line) => line.trim() !== '')
      .map((line) => {
        try {
          return JSON.parse(line)
        } catch {
          return null
        }
      })
      .filter((row) => row && typeof row === 'object' && !Array.isArray(row))
  } catch {
    return []
  }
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

function rows(value) {
  return Array.isArray(value) ? value.filter((r) => r && typeof r === 'object') : []
}

/**
 * The two local sources the delta is computed from (sessions + artifacts ONLY,
 * QA-1028 #3). Read-only, every block independently fail-open (a missing source
 * is just "no rows") — losing one source can only make the pack quieter, never
 * louder. A source switched OFF on the settings page contributes no rows;
 * `snapshot()` deliberately keeps its old watermark so re-enabling it cannot
 * replay the whole back catalogue.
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
  // `pluginJobs.json` (automation's runs) and `logs/approvals.jsonl` are NOT
  // read any more: QA-1028 #3 dropped both sources.
  return { sessions, artifacts }
}

function newest(rowsIn, watermark, limit) {
  return rowsIn
    .filter((r) => r.id !== '' && r.at > watermark)
    .sort((a, b) => b.at - a.at)
    .slice(0, limit)
}

/** `session:<id>` / `artifact:<id>` — the only two mute key forms (#223). */
export function muteKey(source, id) {
  const kind = source === 'sessions' ? 'session' : source === 'artifacts' ? 'artifact' : ''
  const value = str(id)
  if (!kind || !value) return ''
  return `${kind}:${value}`
}

/**
 * The mute keys that are live at `now`. An entry with `until === 0` is
 * permanent; an expired one is ignored (and pruned on the next state write), so
 * a mute can never outlive its window even if nothing ever prunes the file.
 */
export function liveMuteKeys(state, now) {
  const at = num(now) || Date.now()
  const keys = new Set()
  for (const entry of normalizeMuted(state && state.muted)) {
    if (entry.until === 0 || entry.until > at) keys.add(entry.key)
  }
  return keys
}

/**
 * What changed since the last check. Newness is decided by the per-source
 * watermark (`at > max seen`), NOT by id membership: an artifact edit bumps
 * `updatedAt`, and that is exactly the kind of thing worth mentioning. The id
 * lists in state stay as diagnostics (and to name rows in the digest).
 *
 * #223: a row whose `session:<id>` / `artifact:<id>` key is muted-and-live is
 * dropped here, before it can ever reach a judge. `now` is optional so a caller
 * with a clock of its own (a selfcheck) can test expiry; the 3-arg call sites
 * keep working.
 */
export function detectDelta(facts, state, sources, now) {
  const seen = state.seen
  const on = sources || defaultPackConfig().sources
  const muted = liveMuteKeys(state, now)
  // A source that was OFF at the previous snapshot starts watching from NOW:
  // its first enabled beat is a private baseline (empty delta, fresh watermark),
  // so turning it back on cannot replay the whole back catalogue as one flood.
  const wasOff = (name) => ((seen && seen.watch) || {})[name] === false
  const active = (name) => on[name] !== false && !wasOff(name)
  const notMuted = (source) => (r) => !muted.has(muteKey(source, r.id))
  const delta = {
    sessions: active('sessions')
      ? newest(facts.sessions, seen.sessionsMaxAt, MAX_ITEMS_PER_SECTION).filter(notMuted('sessions'))
      : [],
    artifacts: active('artifacts')
      ? newest(facts.artifacts, seen.artifactsMaxAt, MAX_ITEMS_PER_SECTION).filter(notMuted('artifacts'))
      : [],
  }
  const changed = delta.sessions.length + delta.artifacts.length > 0
  const counts = `${delta.sessions.length}/${delta.artifacts.length}`
  return { changed, delta, summary: `sessions/artifacts=${counts}` }
}

/**
 * Content-addressed identity of one delta (#221): sha256 over the sorted
 * `"<source>|<id>|<at>"` lines, first 16 hex chars. Two beats that see the SAME
 * rows get the SAME id (so the second is a `duplicate`); any new row or a newer
 * `at` on an existing row changes it (so the same session edited again is news).
 * An empty delta has no identity at all — `''`.
 */
export function deltaId(delta) {
  const lines = []
  for (const source of SOURCE_NAMES) {
    for (const row of rows(delta && delta[source])) {
      const id = str(row.id)
      if (id === '') continue
      lines.push(`${source}|${id}|${num(row.at)}`)
    }
  }
  if (lines.length === 0) return ''
  lines.sort()
  return createHash('sha256').update(lines.join('\n')).digest('hex').slice(0, 16)
}

/**
 * The rows a decision row names as its evidence (#222): `{source, id, at}`,
 * capped at MAX_ITEMS_PER_SECTION per source, deterministic order.
 */
export function deltaEvidence(delta) {
  const out = []
  for (const source of SOURCE_NAMES) {
    for (const row of rows(delta && delta[source]).slice(0, MAX_ITEMS_PER_SECTION)) {
      const id = str(row.id)
      if (id === '') continue
      out.push({ source, id, at: num(row.at) })
    }
  }
  return out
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
    // Which sources were watched at this snapshot — the next beat needs it to
    // tell "nothing happened" from "we just started watching this source".
    watch: { sessions: on.sessions !== false, artifacts: on.artifacts !== false },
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
    'Worth interrupting means: a conversation moved somewhere the user would want to know about, or a document/artifact was created or meaningfully updated and is worth a look. Routine churn is NOT worth it.',
    '',
    'Rules:',
    `1. If and only if it is genuinely worth interrupting, reply with ONE short message of 1-3 sentences in ${lang}, naming the concrete session / artifact (use its id or title from the delta). Be specific and concrete; no preamble, no headings, no lists.`,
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

/**
 * The observe-gear judge (#219). It runs on `completeOnce` — a single-shot
 * completion with **no chat surface**, so nothing it produces can reach the
 * conversation. The prompt therefore demands a machine-readable verdict rather
 * than the `SILENT` sentinel: `auto` reads a sentinel out of a chat reply,
 * `observe` reads JSON out of a plain completion, and the two never mix.
 */
export function buildJudgePrompt(digest, locale, now) {
  const system = [
    'You are the judge of a desktop agent app\'s hourly proactive check. You are running unattended and your reply is PARSED BY A PROGRAM, never shown to a user.',
    '',
    'Reply with ONE JSON object and nothing else: no prose, no explanation, no markdown, no code fence.',
    'The exact shape is:',
    '{"interrupt": true|false, "action": "<one of the actions below, or empty>", "message": "<1-3 sentences, or empty>", "evidence": ["<session|artifact id>"], "why": "<one line>"}',
    '',
    'Rules:',
    `1. \`interrupt\` is true ONLY if something in the delta below genuinely deserves interrupting the user right now (a conversation moved somewhere they would want to know about, or a document/artifact was created or meaningfully updated and is worth a look). Routine churn is NOT worth it.`,
    `2. When \`interrupt\` is true, \`message\` is 1-3 sentences in ${languageName(locale)} naming the concrete session / artifact, and \`evidence\` lists the exact ids from the delta that made you decide. When it is false, \`message\` is "".`,
    '3. `evidence` may only contain ids that appear in the delta below. Never invent an id, a title or a fact.',
    '4. `why` is one short line explaining the verdict.',
    `5. \`action\` is optional and must be exactly one of ${PROPOSAL_ACTIONS.map((a) => `\`${a}\``).join(', ')}, or "" / omitted. Anything else is ignored: a free-form verb would make the proposal log unqueryable.`,
  ].join('\n')
  const user = [`NOW: ${new Date(num(now) || Date.now()).toISOString()}`, '', digest].join('\n')
  const boundedUser = user.length > MAX_GOAL_CHARS ? user.slice(0, MAX_GOAL_CHARS) : user
  return { system, user: boundedUser }
}

/**
 * `completeOnce` text → a usable verdict (#219). Pure, so the gate can test it
 * without a bridge. Never throws: a reply that is not exactly one JSON object
 * is `{ok:false}` and the caller turns that into `unattributed`.
 *
 * `ok` means "the reply parsed and carried a usable `interrupt` boolean" — the
 * attribution check (do the cited ids exist in the delta?) belongs to the
 * caller, because only it knows the delta.
 */
export function parseJudgeReply(text) {
  const fail = (why) => ({ ok: false, interrupt: false, message: '', evidence: [], why })
  let raw = str(text).trim()
  if (raw === '') return fail('unparseable judge reply')
  // Tolerate a fence / leading chatter that the prompt forbade, but never guess
  // at a half-written object: only a parseable, complete JSON object counts.
  if (raw.startsWith('```')) raw = raw.replace(/^```[a-zA-Z]*\s*/, '').replace(/```\s*$/, '').trim()
  if (!raw.startsWith('{')) {
    const start = raw.indexOf('{')
    const end = raw.lastIndexOf('}')
    if (start < 0 || end <= start) return fail('unparseable judge reply')
    raw = raw.slice(start, end + 1)
  }
  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch {
    return fail('unparseable judge reply')
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return fail('unparseable judge reply')
  if (typeof parsed.interrupt !== 'boolean') return fail('unparseable judge reply')
  const evidence = Array.isArray(parsed.evidence)
    ? parsed.evidence.filter((id) => typeof id === 'string' && id.trim() !== '').map((id) => id.trim()).slice(0, MAX_ITEMS_PER_SECTION * 2)
    : []
  return {
    ok: true,
    interrupt: parsed.interrupt,
    message: oneLine(parsed.message, MAX_MESSAGE_CHARS),
    evidence,
    why: oneLine(parsed.why, MAX_WHY_CHARS),
    // #226: the judge MAY name one of the four closed actions. It is kept
    // verbatim (trimmed) here even when it is unknown — `writeProposal` is the
    // one place that refuses an out-of-vocabulary value (and warns once), so a
    // bogus verb can never be silently "corrected" into a different action.
    action: typeof parsed.action === 'string' ? parsed.action.trim() : '',
  }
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
      const baselineDelta = detectDelta(facts, emptyState(), config.sources, now).summary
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

    // `now` is passed through so mute expiry follows the beat's own clock (a
    // catch-up tick after a long sleep must not honour a mute that already lapsed).
    const found = detectDelta(facts, state, config.sources, now)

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
    // #222: the rows this beat judged — named in every model verdict row.
    const judgedRows = deltaEvidence(found.delta)
    // #221: content-addressed identity of exactly this delta.
    const id = deltaId(found.delta)
    const observe = config.mode === 'observe'

    // Decision-row bookkeeping for the dispatch half of the beat. `dispatching`
    // is a trace row, not a verdict, but it is still a row on disk — so the
    // counter `state.decisions` ("rows written") must include it.
    let decisionsBase = state.decisions
    const logVerdict = (fields) => {
      if (appendDecisionRow(root, decisionEntry(fields))) decisionsBase += 1
    }
    // The delta was fully judged ⇒ it is now "seen": watermarks + counters
    // advance and the in-flight marker is cleared.
    const advanceSeen = (verdict, extra = {}) => ({
      ...state,
      lastCheckAt: now,
      lastVerdict: verdict,
      lastDelta: found.summary,
      checks: state.checks + 1,
      seen: snapshot(facts, config, state),
      pendingDispatch: { id: '', at: 0 },
      ...extra,
      decisions: decisionsBase,
    })
    const persist = (next, label) => {
      try {
        writeState(root, next)
      } catch (err) {
        warn(`state write failed (${label}): ${err instanceof Error ? err.message : String(err)}`)
      }
    }
    // A failed attempt provably sent nothing, so the in-flight marker must go —
    // otherwise the retry below would read its own marker as "already sent".
    const clearPending = () => persist({ ...state, pendingDispatch: { id: '', at: 0 } }, 'retry')

    // ── #221: at most one dispatch per delta ──
    // Two independent replays count as "already sent":
    //  · lastDispatchId   — the previous beat dispatched this exact delta and its
    //    state write landed;
    //  · pendingDispatch  — the previous beat dispatched it but the state write
    //    was LOST (crash / EACCES between the call and the write), so nothing on
    //    disk says "already sent" except the pre-call marker.
    const replayedAsPending =
      state.pendingDispatch.id === id && now - num(state.pendingDispatch.at) < DISPATCH_DEDUPE_MS
    const replayedAsLast =
      state.lastDispatchId === id && now - num(state.lastDispatchAt) < DISPATCH_DEDUPE_MS
    if (id !== '' && (replayedAsLast || replayedAsPending)) {
      logVerdict({
        at: now,
        verdict: 'duplicate',
        delta: found.summary,
        decidedBy: 'rule:duplicate',
        deltaId: id,
        evidence: judgedRows,
        evidenceFrom: 'rule:digest',
        why: replayedAsPending ? 'previous beat already dispatched this delta' : 'this delta was dispatched recently',
      })
      persist(advanceSeen('duplicate'), 'duplicate')
      return { status: 'duplicate' }
    }

    // ── #221: write the in-flight marker + the second trace row BEFORE the call ──
    // Best-effort: a read-only data dir must never block a real dispatch.
    persist({ ...state, pendingDispatch: { id, at: now } }, 'dispatching')
    logVerdict({
      at: now,
      verdict: 'dispatching',
      delta: found.summary,
      decidedBy: 'rule:dispatching',
      deltaId: id,
      evidence: judgedRows,
      evidenceFrom: 'rule:digest',
    })

    // ── #219: observe gear — judge with the completion port, send nothing ──
    if (observe) {
      const prompt = buildJudgePrompt(digest, locale, now)
      let reply
      try {
        reply = await BRIDGE.host.call('completeOnce', prompt)
      } catch (err) {
        warn(`completeOnce failed: ${err instanceof Error ? err.message : String(err)}`)
        clearPending()
        const ref = resolveModelRef(root, null)
        logVerdict({
          at: now,
          verdict: 'dispatch-failed',
          delta: found.summary,
          decidedBy: modelDecidedBy(ref),
          model: ref,
          deltaId: id,
          evidence: judgedRows,
          why: 'judge call threw',
          evidenceFrom: 'rule:digest',
        })
        return { status: 'dispatch-failed' }
      }
      if (!reply || reply.ok !== true || typeof reply.text !== 'string') {
        const message = reply && typeof reply.message === 'string' ? reply.message : 'completeOnce returned not-ok'
        warn(`completeOnce rejected: ${message}`)
        clearPending()
        const ref = resolveModelRef(root, reply)
        logVerdict({
          at: now,
          verdict: 'dispatch-failed',
          delta: found.summary,
          decidedBy: modelDecidedBy(ref),
          model: ref,
          deltaId: id,
          evidence: judgedRows,
          why: message,
          evidenceFrom: 'rule:digest',
        })
        return { status: 'dispatch-failed', detail: message }
      }

      const ref = resolveModelRef(root, reply)
      const judge = parseJudgeReply(reply.text)
      if (!judge.ok) {
        // An unparseable reply is not evidence of anything: record it, advance
        // (asking again about the same delta would only burn another call).
        logVerdict({
          at: now,
          verdict: 'unattributed',
          delta: found.summary,
          decidedBy: modelDecidedBy(ref),
          model: ref,
          deltaId: id,
          evidence: judgedRows,
          why: judge.why || 'unparseable judge reply',
          evidenceFrom: 'rule:digest',
        })
        persist(advanceSeen('unattributed'), 'unattributed')
        return { status: 'unattributed', detail: judge.why }
      }

      if (!judge.interrupt) {
        logVerdict({
          at: now,
          verdict: 'silent-judged',
          delta: found.summary,
          decidedBy: modelDecidedBy(ref),
          model: ref,
          deltaId: id,
          evidence: judgedRows,
          why: judge.why || 'judge: not worth interrupting',
          evidenceFrom: 'rule:digest',
        })
        persist(advanceSeen('silent-judged'), 'silent-judged')
        return { status: 'silent-judged' }
      }

      // Attribution: a verdict that cites only rows OUTSIDE this delta is not
      // evidence, and is never turned into a message.
      const bare = (key) => str(key).replace(/^(session|artifact):/, '')
      const deltaIds = new Set(judgedRows.map((row) => row.id))
      const cited = judge.evidence.map(bare).filter((key) => deltaIds.has(key))
      if (cited.length === 0) {
        logVerdict({
          at: now,
          verdict: 'unattributed',
          delta: found.summary,
          decidedBy: modelDecidedBy(ref),
          model: ref,
          deltaId: id,
          evidence: judgedRows,
          why: 'judge cited unknown ids',
          evidenceFrom: 'rule:digest',
        })
        persist(advanceSeen('unattributed'), 'unattributed')
        return { status: 'unattributed', detail: 'judge cited unknown ids' }
      }

      // Worth interrupting — but this is the dry run: the message is RECORDED,
      // never sent. `completeOnce` has no chat surface, so nothing can leak.
      const citedSet = new Set(cited)
      const citedRows = judgedRows.filter((row) => citedSet.has(row.id)).slice(0, MAX_ITEMS_PER_SECTION)
      const proposalEvidence = citedRows.length > 0 ? citedRows : judgedRows

      // ── #226: what it would DO, recorded next to what it would SAY ──
      // Write order is the spec's: (a) the proposal row, (b) the would-dispatch
      // decision row carrying the SAME id in `proposal`, (c) send nothing.
      // The action is the judge's own when the judge named one of the four; a
      // value outside `PROPOSAL_ACTIONS` is refused by writeProposal (warn once,
      // no row) rather than silently mapped onto a different action.
      const action = judge.action !== '' ? judge.action : proposalActionFor(proposalEvidence)
      const proposal =
        action === ''
          ? null
          : writeProposal(root, {
              at: now,
              deltaId: id,
              action,
              target: proposalTargetForAction(action, proposalEvidence),
              why: judge.why || 'judge: worth interrupting',
              scope: proposalScopeFor(proposalTargetForAction(action, proposalEvidence)),
              evidence: proposalEvidence,
              grant: PROPOSAL_GRANT,
            })

      logVerdict({
        at: now,
        verdict: 'would-dispatch',
        delta: found.summary,
        decidedBy: modelDecidedBy(ref),
        model: ref,
        deltaId: id,
        evidence: citedRows.length > 0 ? citedRows : judgedRows,
        evidenceFrom: 'model:cited',
        wouldSay: oneLine(judge.message, MAX_MESSAGE_CHARS),
        why: judge.why || 'judge: worth interrupting',
        // Only set when a row actually landed: the two logs may never point at a
        // proposal that does not exist on disk.
        proposal: proposal ? proposal.id : '',
      })
      persist(advanceSeen('would-dispatch'), 'would-dispatch')
      return { status: 'would-dispatch' }
    }

    // ── auto (the default): one agentRun into the main conversation ──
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
      // Do NOT touch the watermarks: the same delta is retried next hour.
      warn(`agentRun failed: ${err instanceof Error ? err.message : String(err)}`)
      clearPending()
      const ref = resolveModelRef(root, null)
      logVerdict({
        at: now,
        verdict: 'dispatch-failed',
        delta: found.summary,
        decidedBy: modelDecidedBy(ref),
        model: ref,
        deltaId: id,
        evidence: judgedRows,
        why: 'agentRun threw',
        evidenceFrom: 'rule:digest',
      })
      return { status: 'dispatch-failed' }
    }
    if (!result || result.ok !== true) {
      const message = result && typeof result.message === 'string' ? result.message : 'agentRun returned not-ok'
      warn(`agentRun rejected: ${message}`)
      clearPending()
      const ref = resolveModelRef(root, result)
      logVerdict({
        at: now,
        verdict: 'dispatch-failed',
        delta: found.summary,
        decidedBy: modelDecidedBy(ref),
        model: ref,
        deltaId: id,
        evidence: judgedRows,
        why: message,
        evidenceFrom: 'rule:digest',
      })
      return { status: 'dispatch-failed', detail: message }
    }
    const modelRef = resolveModelRef(root, result)

    // Dispatch accepted ⇒ the delta is now "seen", and this exact delta is
    // remembered so a replayed beat inside DISPATCH_DEDUPE_MS is a `duplicate`.
    logVerdict({
      at: now,
      verdict: 'dispatched',
      delta: found.summary,
      decidedBy: modelDecidedBy(modelRef),
      model: modelRef,
      deltaId: id,
      evidence: judgedRows,
      evidenceFrom: 'rule:digest',
    })
    persist(
      advanceSeen('dispatched', { lastDispatchAt: now, lastDispatchId: id }),
      'dispatched',
    )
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

// ── mute / unmute tools (#223) ──

/**
 * `session:<sessionId>` / `artifact:<artifactId>` → `{kind, id}`, or null when
 * the key is not one of the two accepted forms. There is deliberately no
 * `path:` form: the delta facts carry no path, so accepting one would record a
 * lie.
 */
export function parseMuteKey(key) {
  const m = /^(session|artifact):(.+)$/.exec(str(key).trim())
  if (!m) return null
  const id = m[2].trim()
  return id === '' ? null : { kind: m[1], id }
}

/**
 * Silence ONE subject: `session:<id>` or `artifact:<id>`. A muted row is dropped
 * out of the delta in `detectDelta`, so it can never reach a judge — the pack
 * keeps running for everything else. `permanent:true` ⇒ `until:0`; otherwise the
 * mute lasts MUTE_DEFAULT_MS (7 days). A bad key writes NOTHING.
 */
function muteTool(args) {
  const root = dataRoot()
  if (!root) return { ok: false, message: 'no data root yet' }
  const key = str(args && args.key).trim()
  if (!parseMuteKey(key)) return { ok: false, message: 'key must be session:<id> or artifact:<id>' }
  const now = Date.now()
  const permanent = args && args.permanent === true
  const state = readState(root)
  const note = oneLine(args && args.note, MAX_WHY_CHARS)
  const next = normalizeMuted([
    ...normalizeMuted(state.muted).filter((entry) => entry.key !== key),
    { key, at: now, note, until: permanent ? 0 : now + MUTE_DEFAULT_MS },
  ])
  try {
    writeState(root, { ...state, muted: next })
  } catch (err) {
    warn(`mute state write failed: ${err instanceof Error ? err.message : String(err)}`)
    return { ok: false, message: 'could not save the mute (state.json is not writable)' }
  }
  return { ok: true, muted: normalizeMuted(readState(root).muted) }
}

/** Un-mute one subject. A bad key writes nothing and changes nothing. */
function unmuteTool(args) {
  const root = dataRoot()
  if (!root) return { ok: false, message: 'no data root yet' }
  const key = str(args && args.key).trim()
  if (!parseMuteKey(key)) return { ok: false, message: 'key must be session:<id> or artifact:<id>' }
  const state = readState(root)
  const before = normalizeMuted(state.muted)
  const next = before.filter((entry) => entry.key !== key)
  if (next.length !== before.length) {
    try {
      writeState(root, { ...state, muted: next })
    } catch (err) {
      warn(`unmute state write failed: ${err instanceof Error ? err.message : String(err)}`)
      return { ok: false, message: 'could not save the unmute (state.json is not writable)' }
    }
  }
  return { ok: true, removed: next.length !== before.length, muted: normalizeMuted(readState(root).muted) }
}

function statusReport() {
  const root = dataRoot()
  const state = root ? readState(root) : emptyState()
  const config = _config || defaultPackConfig()
  // #226: what the pack WOULD have done. `count` is rows on disk (honest even
  // after the retention cap trims), `newest` is the last row or null. Every
  // pre-existing key below is kept byte-for-byte: optionsContract / copy pin
  // parts of this shape.
  const proposals = root ? readProposals(root) : []
  return {
    ok: true,
    slug: SLUG,
    dataRoot: root,
    seat: BRIDGE && BRIDGE.seat ? BRIDGE.seat : 'main',
    ticking: !!_timer,
    intervalMs: _intervalMs,
    firstDelayMs: FIRST_TICK_DELAY_MS,
    // `config` keeps its pre-#219 shape on purpose (`optionsContract` pins it
    // verbatim); the gear is reported as its own top-level field instead.
    config: { intervalMs: config.intervalMs, sources: { ...config.sources }, quietHours: config.quietHours },
    // #219: which gear the next beat will run in.
    mode: config.mode,
    lastCheckAt: state.lastCheckAt,
    lastDispatchAt: state.lastDispatchAt,
    lastVerdict: state.lastVerdict,
    lastDelta: state.lastDelta,
    checks: state.checks,
    decisions: state.decisions,
    // #223: which subjects are silenced right now (and why), so the user can
    // answer "why is it quiet about THIS conversation" from the status tool.
    muted: normalizeMuted(state.muted),
    // #226: the proposal log, so "what would it have done" has an answer too.
    proposals: { count: proposals.length, newest: proposals.length > 0 ? proposals[proposals.length - 1] : null },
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
  // #223: one noisy subject can be silenced without silencing the pack.
  bridge.registerTool('mute', (args) => muteTool(args))
  bridge.registerTool('unmute', (args) => unmuteTool(args))

  bridge.onLifecycle((event) => {
    const type = event && typeof event.type === 'string' ? event.type : ''
    if (type === 'app-ready' || type === 'plugin-enabled') startTick()
    if (type === 'before-quit' || type === 'plugin-disabled') stopTick()
  })

  return () => stopTick()
}

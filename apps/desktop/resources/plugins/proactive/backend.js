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
//     the projection + the live event path drop that sentinel line. #228: the
//     goal also carries WHAT IT MAY DO (action / target / why) and `SILENT`
//     explicitly means "no message AND no action" — the pack acts, it no longer
//     only speaks.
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
//  9. **A proposal is a record, and in `auto` the record is the instruction**
//     (#226 → #228). An `observe` would-dispatch beat appends one row to
//     `data/proposals.jsonl` saying what it WOULD do and executes nothing; an
//     `auto` beat derives the SAME shape and hands it to the run as the action
//     block, then records the run id on the `dispatched` row. #228 decision (user,
//     FINAL): the action vocabulary is OPEN (`action` is free text the judge
//     writes, one line, ≤ MAX_ACTION_CHARS) and `kind` is a closed GROUPING label
//     (PROPOSAL_KINDS) — grouping only, never a permission. `approvals:'skip'`
//     does not change and no second policy table is added.
// 10. **A stale intent is refused** (#228). The dispatch re-reads the facts at
//     dispatch time and refuses a proposal whose target no longer exists
//     (`verdict:'stale'`, zero agentRun) — a delta can sit in `pendingDispatch`
//     for up to DISPATCH_DEDUPE_MS before a retry finally spends the call.
//
// Pure ESM, node builtins only, no top-level await. The host calls register()
// once per (re)load and re-applies setDataRoot after every reload.

import { createHash } from 'node:crypto'
import { appendFileSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

const SLUG = 'proactive'

/**
 * #265 multi-bot: the legacy install's one bot. `default` keeps every legacy
 * path and the legacy `sessionId:'main'` dispatch byte-for-byte; any other bot
 * gets its own data subdirectory and `main_<botId>` conversation.
 */
export const DEFAULT_BOT_ID = 'default'

/** Same alphabet/bound the host uses for a bot id (`bots/types.ts`). */
const SAFE_BOT_ID = /^[A-Za-z0-9_-]{1,64}$/

function safeBotId(value) {
  return typeof value === 'string' && SAFE_BOT_ID.test(value) ? value : ''
}

/** `'default'` → `'main'`; a custom safe id → `'main_<id>'`. */
export function mainSessionIdForBot(botId) {
  const id = safeBotId(botId)
  return !id || id === DEFAULT_BOT_ID ? 'main' : `main_${id}`
}

/** `'main'` → `'default'`, `'main_<id>'` → `<id>`, anything else → `''`. */
export function botIdFromSessionId(sessionId) {
  const value = str(sessionId)
  if (value === 'main') return DEFAULT_BOT_ID
  const m = /^main_([A-Za-z0-9_-]+)$/.exec(value)
  return m ? m[1] : ''
}

/** A `sessions/index.json` row → the bot that owns it (safe botId first). */
export function botIdForSessionRow(item) {
  const row = item && typeof item === 'object' ? item : {}
  const direct = safeBotId(row.botId)
  if (direct) return direct
  const fromSession = botIdFromSessionId(row.sessionId)
  return fromSession || DEFAULT_BOT_ID
}

/**
 * Every bot this data root knows about, newest registry content first. A
 * missing/corrupt `bots.json` fails OPEN to the legacy single bot; an unsafe id
 * is skipped (it could never be a path segment). `default` is always present and
 * always named `Fatiao`, so an upgraded install reads exactly as before.
 */
export function listBots(root) {
  const byId = new Map()
  const add = (record) => {
    if (!record || typeof record !== 'object') return
    const id = safeBotId(record.id)
    if (!id || byId.has(id)) return
    const model = record.defaultModel && typeof record.defaultModel === 'object' ? record.defaultModel : null
    const providerId = model ? str(model.providerId) : ''
    const modelId = model ? str(model.modelId) : ''
    byId.set(id, {
      id,
      name: str(record.name) || (id === DEFAULT_BOT_ID ? 'Fatiao' : id),
      defaultModel: providerId && modelId ? { providerId, modelId } : null,
    })
  }
  try {
    const raw = readJson(join(root, 'bots', 'bots.json'))
    const items = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw.bots : null
    if (Array.isArray(items)) for (const item of items) add(item)
  } catch {
    /* fail-open: registry unreadable ⇒ legacy default only */
  }
  if (!byId.has(DEFAULT_BOT_ID)) {
    byId.set(DEFAULT_BOT_ID, { id: DEFAULT_BOT_ID, name: 'Fatiao', defaultModel: null })
  } else {
    // `default` is the legacy bot: keep the name stable even if a hand-edited
    // registry dropped it.
    const current = byId.get(DEFAULT_BOT_ID)
    byId.set(DEFAULT_BOT_ID, { ...current, name: current.name || 'Fatiao' })
  }
  return [...byId.values()]
}

/** The `disabled.json` / `disabled-bots.json` view for ONE bot. Fail-open ⇒ on. */
export function isEnabledForBot(root, botId) {
  const id = safeBotId(botId) || DEFAULT_BOT_ID
  if (id === DEFAULT_BOT_ID) {
    const raw = readJson(join(root, 'agent', 'plugins', 'disabled.json'))
    const list = Array.isArray(raw) ? raw.filter((x) => typeof x === 'string') : []
    return !list.includes(SLUG)
  }
  const raw = readJson(join(root, 'agent', 'plugins', 'disabled-bots.json'))
  const map = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  const ids = Array.isArray(map[SLUG]) ? map[SLUG] : []
  return !ids.includes(id)
}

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
 * Cap on the one-line `action` in a proposal row (#228). Same number as `scope`
 * on purpose: both are one-line claims the pack puts in a log a human reads.
 */
export const MAX_ACTION_CHARS = 120
/**
 * The closed GROUPING vocabulary (#228, user decision — FINAL): a proposal's
 * `kind` says which *family* of thing it touches, and that is ALL it says. It is
 * not a permission and it gates nothing: `action` is free text the judge writes
 * and the pack carries out whatever it says. Derived from the cited rows the way
 * `proposalKindFor` does it, and a judge-named value OUTSIDE this set falls back
 * to the derived one instead of discarding the proposal.
 *
 * There is exactly ONE copy of this list in the repo: `docsContract.selfcheck.mjs`
 * reads this export, never a re-typed literal.
 */
export const PROPOSAL_KINDS = [
  'todo', // a conversation turned into something to do
  'artifact', // a document / artifact gained content
  'agent', // a run that produces something, on the main conversation
]
/**
 * Who authorized a proposal. In this wave the only value is `mode:observe`: the
 * user turning the dry run on authorizes WRITING THE RECORD, nothing more.
 * `#228` made the pack act on the record in `auto`, but it did NOT invent a
 * second authority: a proposal is still never a permission.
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
  'stale', // #228: the proposed target was gone when the dispatch re-read the facts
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
/**
 * #228 TEST HOOK — the ONE seam that lets a gate make a proposal go stale.
 *
 * `tick()` reads the facts at the top of the beat (`readFacts`) and then re-reads
 * them at dispatch time (`dispatchFactsFor`) to refuse an intent whose target
 * vanished. The two reads are separated only by synchronous work — there is no
 * host `await` in between for a gate to hook — so a gate cannot make the target
 * disappear in that window through the public API alone. Rather than fake the
 * whole beat, the pack exposes a narrow override: when a test installs one,
 * `dispatchFactsFor` calls it instead of `readFacts`. Production NEVER sets it,
 * so both reads are the same function and behaviour is byte-identical (no extra
 * read, no branch, no cost).
 *
 * It is deliberately a setter over a module-local rather than an exported `let`:
 * a caller that wants to read facts keeps using `readFacts`, and only a gate can
 * change where the dispatch-time read comes from.
 */
let _factsReader = null

/**
 * The dispatch-time facts read (#228). Calls `readFacts(root, config)` — the
 * same source of truth the beat started from — unless a gate installed the test
 * hook above. Never cached: the whole point is that it is a NEW read, so a row
 * deleted while a dispatch was pending is actually gone.
 */
export function dispatchFactsFor(root, config, botId = DEFAULT_BOT_ID) {
  if (typeof _factsReader === 'function') return _factsReader(root, config)
  return readFacts(root, config, botId)
}

/**
 * Install / clear the dispatch-time facts reader used by `dispatchFactsFor`.
 * `null` restores production behaviour. See `_factsReader` for why this exists:
 * there is no natural asynchronous seam between the start-of-beat read and the
 * dispatch-time read, so without this the `stale` path is not testable
 * end-to-end through the public API.
 */
export function __setFactsReaderForTest(fn) {
  _factsReader = typeof fn === 'function' ? fn : null
}

function str(v) {
  return typeof v === 'string' ? v : ''
}

function num(v) {
  return typeof v === 'number' && Number.isFinite(v) ? v : 0
}

/**
 * The pack's one-line sanitiser: drop control characters, collapse every run of
 * whitespace to a single space, trim, and truncate. Used for `scope`, `why`, mute
 * notes, `wouldSay` and (#228) the free-text `action` — one implementation, so
 * two one-line claims in the record can never be sanitised differently.
 */
function oneLine(value, max) {
  const s = str(value)
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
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

/**
 * Per-bot data directory. `default` keeps the legacy layout exactly
 * (`<dataRoot>/agent/plugins/proactive/data/...`); every other bot is isolated
 * under `data/bots/<botId>/...` so state, decisions and proposals never mix.
 */
function botDataDir(root, botId = DEFAULT_BOT_ID) {
  const id = safeBotId(botId) || DEFAULT_BOT_ID
  const data = join(root, 'agent', 'plugins', SLUG, 'data')
  return id === DEFAULT_BOT_ID ? data : join(data, 'bots', id)
}

/** `<dataRoot>/agent/plugins/proactive/data/state.json` (per-bot for a custom id). */
export function statePath(root, botId = DEFAULT_BOT_ID) {
  return join(botDataDir(root, botId), 'state.json')
}

function normalizeWatch(raw) {
  const o = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  return { sessions: o.sessions !== false, artifacts: o.artifacts !== false }
}

/**
 * The dispatch marker. Before #228 it was just `{id, at}`: "a call was made for
 * this delta". #228 grows it into the judged INTENT (`target` + the words the run
 * was given), because a failed dispatch is retried on a LATER beat and the pack
 * must be able to re-verify that intent against fresh facts before acting on it
 * (a delta can sit here for up to DISPATCH_DEDUPE_MS).
 *
 *  · `id` / `at`    — always present; `{id:'', at:0}` means "nothing queued";
 *  · `attempted`    — true while a call is in flight (or was lost with its state
 *                     write) — that is the `duplicate` case; false once the
 *                     attempt provably failed, so the retry is NOT read as a
 *                     duplicate but must be re-verified before it is made;
 *  · the intent keys (`action` / `kind` / `target` / `why` / `evidence`) appear
 *                     only together, and only on a marker that names a target.
 *                     An older state file, or a test-written `{id, at}` marker,
 *                     therefore normalises to exactly `{id, at}` — no intent,
 *                     nothing to re-verify, nothing to refuse.
 */
function normalizePending(raw) {
  const o = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  const id = str(o.id)
  const target = validProposalTarget(o.target)
  // A bare `{id, at}` marker is EXACTLY what the previous version wrote, and it
  // only ever meant "a call is in flight". So: no intent ⇒ nothing to remember
  // and nothing to re-verify; absence of `attempted` on a marker that DOES carry
  // an intent means "the call was made" (the #221 reading), never the reverse.
  if (id === '' || target === '') return { id, at: num(o.at) }
  return {
    id,
    at: num(o.at),
    attempted: o.attempted !== false,
    action: oneLine(o.action, MAX_ACTION_CHARS),
    kind: PROPOSAL_KINDS.includes(str(o.kind)) ? str(o.kind) : 'todo',
    target,
    why: oneLine(o.why, MAX_WHY_CHARS),
    evidence: (Array.isArray(o.evidence) ? o.evidence : [])
      .filter((e) => e && typeof e === 'object' && str(e.id) !== '')
      .map((e) => ({ source: str(e.source), id: str(e.id), at: num(e.at) }))
      .slice(0, MAX_ITEMS_PER_SECTION),
  }
}

/** The remembered intent on a marker, or null when it carries none (#228). */
export function pendingIntentOf(pending) {
  const p = normalizePending(pending)
  return p.target ? p : null
}

/**
 * The marker written to `state.json` when a bead queues an action for a delta.
 * `attempted` says whether the call has been made (see `normalizePending`); the
 * intent is the plan's own words, so the retry can be re-verified verbatim.
 */
function pendingMarker(id, at, plan, attempted) {
  const p = plan && typeof plan === 'object' ? plan : {}
  return {
    id: str(id),
    at: num(at),
    attempted: attempted === true,
    action: oneLine(p.action, MAX_ACTION_CHARS),
    kind: PROPOSAL_KINDS.includes(str(p.kind)) ? str(p.kind) : 'todo',
    target: validProposalTarget(p.target) || 'main',
    why: oneLine(p.why, MAX_WHY_CHARS),
    evidence: (Array.isArray(p.evidence) ? p.evidence : []).slice(0, MAX_ITEMS_PER_SECTION),
  }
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
    // #228: the run id the LAST accepted `agentRun` returned, so
    // proposals.jsonl → decisions.jsonl (`runId`) → approvals.jsonl is one join
    // and `status` can answer "which run was that". Empty when the host did not
    // echo one (the queued path has no run id yet).
    lastRunId: '',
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
    // #228: absent in an older state file ⇒ '' ("no run has been recorded yet").
    lastRunId: str(o.lastRunId),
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

function readState(root, botId = DEFAULT_BOT_ID) {
  try {
    return normalizeState(JSON.parse(readFileSync(statePath(root, botId), 'utf-8')))
  } catch {
    return emptyState()
  }
}

/** Same-dir tmp + rename: a half-written state would be read back as "no baseline". */
function writeState(root, state, botId = DEFAULT_BOT_ID) {
  const file = statePath(root, botId)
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

/** `<dataRoot>/agent/plugins/proactive/data/decisions.jsonl` (per-bot for a custom id). */
export function decisionsPath(root, botId = DEFAULT_BOT_ID) {
  return join(botDataDir(root, botId), 'decisions.jsonl')
}

/** `<dataRoot>/agent/plugins/proactive/data/proposals.jsonl` (#226, per-bot for a custom id). */
export function proposalsPath(root, botId = DEFAULT_BOT_ID) {
  return join(botDataDir(root, botId), 'proposals.jsonl')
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
export function appendDecisionRow(root, entry, botId = DEFAULT_BOT_ID) {
  const file = decisionsPath(root, botId)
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
  // #228: the run id the host echoed for THIS dispatch — the missing link from
  // proposals.jsonl to that run's own audit rows (approvals.jsonl carries the
  // same id). Follows this builder's one rule for optional fields: never write
  // an empty value, so a host that echoes nothing (the queued path) simply has
  // no `runId` key rather than a key that says `""` forever.
  const runId = str(fields.runId)
  if (runId) entry.runId = runId
  return entry
}

// ── proposal log (#226 records it; #228 hands the same shape to the run) ──

/**
 * `session:<id>` / `artifact:<id>` / `main` — the ONLY accepted proposal
 * targets. Never a path: same rule as #223's mute keys, because the delta facts
 * carry no path, so a path in the record would be a claim the pack cannot back.
 * Returns '' for anything else (the caller then falls back to `main`).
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
 * The grouping `kind` a beat's cited rows imply (#228). Deterministic and boring
 * on purpose — it is the SAME derivation `proposalActionFor` used before the
 * vocabulary opened: an artifact row means "this is about an artifact", a
 * conversation row means "this is a todo about that conversation". `agent` is
 * never derived (the pack cannot tell a conversation that wants a producer run
 * from one that wants a todo); it is only ever a judge-named value.
 * Returns '' when there is no usable row — `proposalPlanFor` then falls back to
 * the generic `todo` label, because the closed set must always have a member.
 */
export function proposalKindFor(evidenceRows) {
  let sawSession = false
  for (const row of Array.isArray(evidenceRows) ? evidenceRows : []) {
    if (!row || typeof row !== 'object') continue
    if (str(row.id) === '') continue
    if (row.source === 'artifacts') return 'artifact'
    if (row.source === 'sessions') sawSession = true
  }
  return sawSession ? 'todo' : ''
}

/**
 * The instruction a beat carries when NOBODY wrote one (#228). In `observe` the
 * judge writes `action` (free text) and this is only the fallback; in `auto`
 * there is no judge reply at all — the pack is its own judge — so this is the
 * action the run is given. It is derived from `kind`, which is derived from the
 * cited rows: same rows in, same sentence out, so the goal is byte-stable.
 */
export function proposalDefaultActionFor(kind) {
  if (kind === 'artifact') return 'review the updated artifact and update its content if it clearly needs it'
  if (kind === 'agent') return 'start the run that produces what the delta is missing'
  return 'follow up on the conversation and write down what changed'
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
 * Any fields → the PLAN a proposal row is built from, or null when nothing can
 * honestly be stated. Pure, and shared by BOTH gears so they cannot drift: an
 * `observe` row is built from it, and an `auto` dispatch hands it to `buildGoal`
 * as the "WHAT YOU MAY DO THIS RUN" block. Rules (#228 — the action vocabulary
 * is OPEN, `kind` is grouping only):
 *  · `action` is free text, ONE line, non-empty after `oneLine()` (collapse
 *    whitespace, strip control chars, truncate to MAX_ACTION_CHARS). There is no
 *    verb allowlist. A value that the pack cannot state at all (raw text that
 *    sanitises to '') is refused with one warn per offending value — the caller
 *    writes nothing; an ABSENT action ('' or undefined) is not an error, it just
 *    means "nobody wrote one", and the derived default is used.
 *  · `kind` is closed (PROPOSAL_KINDS) but only GROUPING: a judge-named value in
 *    the set wins, and a judge-named value OUTSIDE the set falls back to the
 *    derived one. It NEVER discards the proposal (that was the old behaviour for
 *    `action`, and #228 explicitly forbids bringing it back for `kind`).
 *  · `target` is derived from the cited rows, falling back to `main` when there
 *    is no usable row, so a proposal can always be recorded. With the vocabulary
 *    open an action no longer implies a target (`agent.produce` is gone), so the
 *    evidence — not the verb — decides. Never a path.
 */
export function proposalPlanFor(fields) {
  const f = fields && typeof fields === 'object' ? fields : {}
  const evidence = (Array.isArray(f.evidence) ? f.evidence : [])
    .filter((e) => e && typeof e === 'object' && str(e.id) !== '')
    .map((e) => ({ source: str(e.source), id: str(e.id), at: num(e.at) }))
    .slice(0, MAX_ITEMS_PER_SECTION)
  const derivedKind = proposalKindFor(evidence)
  const namedKind = str(f.kind).trim()
  const kind = PROPOSAL_KINDS.includes(namedKind) ? namedKind : derivedKind || 'todo'
  // An ABSENT action (`undefined` / `null` / '') is not an error — it means
  // "nobody wrote one" and the derived default fills it. Anything else that
  // cannot become a non-empty one-line string is refused instead of being
  // silently swapped for a different instruction (a number is a caller bug, and
  // a row that says something other than what was asked for would be a lie).
  const rawAction = f.action === undefined || f.action === null ? '' : f.action
  const action = oneLine(rawAction, MAX_ACTION_CHARS)
  if (rawAction !== '' && action === '') {
    // Keyed on the offending VALUE (JSON, so 7 and 9 are different warnings and a
    // padded/blank string is one warning for that exact string).
    warnOnce(`proposal:action:${JSON.stringify(rawAction)}`, `proposal action ${JSON.stringify(rawAction)} is not one non-empty line — nothing is recorded for this beat`)
    return null
  }
  const target = validProposalTarget(f.target) || proposalTargetFor(evidence) || 'main'
  const why = oneLine(f.why, MAX_WHY_CHARS) || 'this delta changed since the last check'
  return {
    // An absent action is filled from the kind: a beat that decided to act must
    // always be able to say what it will do, or the block below would be empty.
    action: action || oneLine(proposalDefaultActionFor(kind), MAX_ACTION_CHARS),
    kind,
    target,
    why,
    evidence,
  }
}

/**
 * Any fields → a usable proposal row, or null when the row would lie. Pure, so
 * the gate can drive it directly. Rules:
 *  · `id` IS the content-addressed `deltaId` (one proposal per delta) — no second id;
 *  · `action` / `kind` / `target` come from `proposalPlanFor` (see it for the
 *    #228 rules: free-text action, closed grouping kind, evidence-derived target);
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
  const plan = proposalPlanFor(f)
  if (plan === null) return null
  const grant = str(f.grant) || PROPOSAL_GRANT
  if (grant !== PROPOSAL_GRANT) {
    warnOnce(`proposal:grant:${grant}`, `proposal skipped: grant ${JSON.stringify(grant)} is not ${PROPOSAL_GRANT} (a proposal is not a permission)`)
    return null
  }
  const scope = oneLine(f.scope, MAX_SCOPE_CHARS) || proposalScopeFor(plan.target)
  const row = {
    id: deltaIdValue,
    at: num(f.at),
    deltaId: deltaIdValue,
    action: plan.action,
    kind: plan.kind,
    target: plan.target,
    why: plan.why,
    scope,
    evidence: plan.evidence,
    grant,
  }
  return row
}

/**
 * Append one proposal row, then trim to the newest MAX_PROPOSAL_ROWS lines —
 * the exact mechanism `appendDecisionRow` uses (the spec forbids a second
 * retention scheme). Returns false (after a warn) on any io error: a proposal
 * log is a record, never a reason to fail a beat.
 */
export function appendProposalRow(root, entry, botId = DEFAULT_BOT_ID) {
  const file = proposalsPath(root, botId)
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
export function writeProposal(root, fields, botId = DEFAULT_BOT_ID) {
  const row = buildProposal(fields)
  if (row === null) return null
  return appendProposalRow(root, row, botId) ? row : null
}

/**
 * `proposals.jsonl` → rows, newest last. Never throws: a corrupt line is
 * skipped, a missing file is an empty log. The `status` tool reports
 * `{count, newest}` from this, so what it says is what is on disk.
 */
export function readProposals(root, botId = DEFAULT_BOT_ID) {
  try {
    return readFileSync(proposalsPath(root, botId), 'utf-8')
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
function bumpDecisions(root, state, fields, botId = DEFAULT_BOT_ID) {
  const ok = appendDecisionRow(root, decisionEntry(fields), botId)
  return Math.max(0, Math.floor(num(state && state.decisions))) + (ok ? 1 : 0)
}

/**
 * Who would decide this turn: the host's `agentRun` result when it names the
 * model, else the configured model in `<dataRoot>/settings.json`, else nothing
 * (the caller then writes `model:unknown`).
 */
export function resolveModelRef(root, result, botRecord) {
  const res = result && typeof result === 'object' ? result : {}
  const resultProvider = str(res.providerId) || str(res.provider)
  const resultModel = str(res.modelId) || str(res.model)
  if (resultProvider && resultModel) return `${resultProvider}/${resultModel}`
  // #265: the bot's own default model beats the global settings.
  const botModel = botRecord && typeof botRecord === 'object' ? botRecord.defaultModel : null
  if (botModel && typeof botModel === 'object') {
    const botProvider = str(botModel.providerId)
    const botModelId = str(botModel.modelId)
    if (botProvider && botModelId) return `${botProvider}/${botModelId}`
  }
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
export function readFacts(root, config, botId = DEFAULT_BOT_ID) {
  const sources = (config && config.sources) || defaultPackConfig().sources
  const when = (on, read) => (on ? read() : [])
  const id = safeBotId(botId) || DEFAULT_BOT_ID
  const sessionRows = rows(readJson(join(root, 'sessions', 'index.json'))?.items)
  // `sessionId → botId` so an artifact that predates the `botId` field can still
  // be attributed to the bot that owns its conversation.
  const sessionOwner = new Map()
  const draftSessionIds = new Set()
  for (const it of sessionRows) {
    const sid = str(it.sessionId)
    if (sid === '') continue
    sessionOwner.set(sid, botIdForSessionRow(it))
    if (it.draft === true) draftSessionIds.add(sid)
  }
  const sessions = when(sources.sessions, () =>
    sessionRows
      .filter((it) => it.draft !== true && botIdForSessionRow(it) === id)
      .map((it) => ({
        id: str(it.sessionId),
        title: str(it.title) || str(it.firstMessage) || str(it.folderName),
        at: num(it.firstMessageAt) || num(it.createdAt),
      })),
  )
  // Modern installs keep artifacts in `<dataRoot>/library/index.json`; the old
  // `<dataRoot>/artifacts/index.json` is still read for any id the library does
  // not carry, so both a real install and a legacy fixture work.
  const libraryRows = rows(readJson(join(root, 'library', 'index.json'))?.items)
  const legacyRows = rows(readJson(join(root, 'artifacts', 'index.json'))?.items)
  const seenArtifactIds = new Set(libraryRows.map((it) => str(it.id)).filter((v) => v !== ''))
  const artifactRows = [...libraryRows, ...legacyRows.filter((it) => !seenArtifactIds.has(str(it.id)))]
  const artifacts = when(sources.artifacts, () =>
    artifactRows
      .filter((it) => {
        // An artifact that belongs to a draft conversation is not a fact yet —
        // it would leak an unfinished chat into a proactive prompt.
        const sid = str(it.sessionId)
        if (sid !== '' && draftSessionIds.has(sid)) return false
        const direct = safeBotId(it.botId)
        if (direct) return direct === id
        const owner =
          sessionOwner.get(sid) ||
          botIdFromSessionId(it.sessionId) ||
          DEFAULT_BOT_ID
        return owner === id
      })
      .map((it) => ({
        id: str(it.id),
        title: str(it.title),
        at: num(it.updatedAt) || num(it.createdAt),
      })),
  )
  // `pluginJobs.json` (automation's runs) and `logs/approvals.jsonl` are NOT
  // read any more: QA-1028 #3 dropped both sources.
  return { sessions, artifacts }
}

/**
 * Is the proposal's `target` still real in a fresh facts read? (#228, pure, so
 * the gate can drive it directly.)
 *  · `main`             ⇒ always valid (the main conversation is not a file);
 *  · `artifact:<id>`    ⇒ that id must still be in the fresh artifact rows;
 *  · `session:<id>`     ⇒ that id must still be in the fresh session rows;
 *  · anything else      ⇒ NOT valid. An unparseable target is not a licence to
 *    act — `proposalPlanFor` never produces one, so reaching this arm means the
 *    plan was corrupted, and refusing is the only safe answer.
 */
export function targetStillExists(target, facts) {
  const clean = validProposalTarget(target)
  if (clean === '') return false
  if (clean === 'main') return true
  const m = /^(session|artifact):(.+)$/.exec(clean)
  if (!m) return false
  const source = m[1] === 'session' ? 'sessions' : 'artifacts'
  return rows(facts && facts[source]).some((row) => str(row.id) === m[2])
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
 * The action block `buildGoal` carries in `auto` (#228): the ONE thing the run
 * is allowed to do on this beat, in exactly three lines. Byte-stable — a gate
 * pins the shape, and the target is always one of the three accepted forms
 * (`proposalPlanFor` guarantees it). `why`/`action` are already one line and
 * already capped, so nothing here needs a second sanitiser.
 */
export function goalActionBlock(plan) {
  const p = plan && typeof plan === 'object' ? plan : {}
  return [
    'WHAT YOU MAY DO THIS RUN',
    `  action: ${oneLine(p.action, MAX_ACTION_CHARS)}`,
    `  target: ${validProposalTarget(p.target) || 'main'}`,
    `  why:    ${oneLine(p.why, MAX_WHY_CHARS)}`,
    // #228: the action line is the pack's own default stance (in `auto` nobody
    // wrote it — there is no judge in this gear), so it is a SUGGESTION, not a
    // script. The TARGET is the boundary and is not negotiable; the verb is.
    // Without this line the run reads the block as a fixed task list, which is
    // the opposite of what opening the vocabulary was for.
    '  (the action line is a suggestion: decide yourself what this delta actually needs, and stay on the target above)',
  ].join('\n')
}

/**
 * The one prompt the `auto` gear sends. It must (a) name the job as the hourly
 * proactive check, (b) demand the exact `SILENT` sentinel otherwise, (c) name
 * the concrete session/artifact/job, (d) stay bounded by the digest cap, and
 * (#228) (e) carry the action block so the run knows what it may actually DO.
 *
 * #228: `auto` is no longer "speak only". The run may carry out the action with
 * whatever tools fit; what must not change is the coupling — a message without
 * the action, or an action without the message, is half a beat. `SILENT` now
 * means BOTH halves were skipped. Those three sentences are byte-stable on
 * purpose (`docsContract.selfcheck.mjs` pins them): they are the product rule,
 * not prompt poetry.
 *
 * `plan` is optional so every old 3-arg caller keeps working — but the tick
 * always passes one, and a missing plan degrades to the generic `todo` stance on
 * `main` rather than losing the block entirely (a goal without it would tell the
 * run to do nothing while still claiming "what you may do").
 */
export function buildGoal(digest, locale, now, plan) {
  const lang = languageName(locale)
  const bounded = plan && typeof plan === 'object' ? proposalPlanFor(plan) : null
  const effective = bounded ?? proposalPlanFor({})
  const lines = [
    'This is the hourly proactive check of the desktop agent app. You are running unattended on the main chat.',
    '',
    'Decide whether anything in the local delta below genuinely deserves interrupting the user right now.',
    'Worth interrupting means: a conversation moved somewhere the user would want to know about, or a document/artifact was created or meaningfully updated and is worth a look. Routine churn is NOT worth it.',
    '',
    goalActionBlock(effective),
    '',
    'Rules:',
    `1. If and only if the delta is worth interrupting: write the 1-3 sentence message AND carry out the action above, using whatever tools fit. You are not limited to a fixed list - do what the action says.`,
    `2. If you carry out the action you MUST also write the message. ${SILENT} means you did nothing at all: no message and no action.`,
    `3. If the action cannot be carried out safely or the target no longer matches what the block describes, do nothing and reply ${SILENT} - do not substitute a different action.`,
    `4. The message is ONE short message of 1-3 sentences in ${lang}, naming the concrete session / artifact (use its id or title from the delta). Be specific and concrete; no preamble, no headings, no lists.`,
    `5. Otherwise reply with exactly ${SILENT} (six capital letters) and nothing else — no explanation, no punctuation, no code block, no quotes, no markdown wrappers. Never answer SILENCE, silence or silent, never a wrapped or punctuated variant such as **${SILENT}** or "${SILENT}", and never ${SILENT} with extra words. The check is \`reply.trim() === "${SILENT}"\`.`,
    '6. Never invent facts. Only reference rows that appear in the delta below.',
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
    '{"interrupt": true|false, "action": "<one line saying what should be done, or empty>", "message": "<1-3 sentences, or empty>", "evidence": ["<session|artifact id>"], "why": "<one line>"}',
    '',
    'Rules:',
    `1. \`interrupt\` is true ONLY if something in the delta below genuinely deserves interrupting the user right now (a conversation moved somewhere they would want to know about, or a document/artifact was created or meaningfully updated and is worth a look). Routine churn is NOT worth it.`,
    `2. When \`interrupt\` is true, \`message\` is 1-3 sentences in ${languageName(locale)} naming the concrete session / artifact, and \`evidence\` lists the exact ids from the delta that made you decide. When it is false, \`message\` is "".`,
    '3. `evidence` may only contain ids that appear in the delta below. Never invent an id, a title or a fact.',
    '4. `why` is one short line explaining the verdict.',
    `5. \`action\` is optional: when \`interrupt\` is true, one imperative line saying what should actually be DONE about it (renaming a thing, writing a todo, tidying a document). Free text, one line, at most ${MAX_ACTION_CHARS} characters. It is not checked against a list — say what the delta calls for, or "" when nothing concrete should be done.`,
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
    // #228: the judge MAY write a free-text action. It is kept verbatim here
    // (only trimmed) and sanitised exactly once, in `proposalPlanFor` — the only
    // place that decides a proposal's shape — so the log line and the goal block
    // can never disagree about what was asked for. A judge-named `kind` is kept
    // the same way: out-of-set is a fallback there, never a refusal.
    action: typeof parsed.action === 'string' ? parsed.action.trim() : '',
    kind: typeof parsed.kind === 'string' ? parsed.kind.trim() : '',
  }
}

// ── one tick ──

/**
 * One hourly beat. **Never throws** — every failure is a warn, and the state is
 * only advanced after a dispatch the host accepted.
 */
async function tickBot(root, config, botRecord, now) {
  const botId = botRecord && typeof botRecord === 'object' ? safeBotId(botRecord.id) || DEFAULT_BOT_ID : DEFAULT_BOT_ID
  try {
    let state = readState(root, botId)
    // #219: the gear this beat runs in. Needed above the delta branches because
    // #228's stale check only applies to `auto` (`observe` never carries an
    // intent forward at all — it executes nothing).
    const observe = config.mode === 'observe'

    // Quiet hours: not a dispatch decision at all. The delta stays unconsumed
    // (`seen` / `lastDispatchAt` untouched), so it is retried as soon as the
    // window ends — exactly like a failed dispatch.
    if (inQuietHours(config.quietHours, now)) {
      state = {
        ...state,
        lastCheckAt: now,
        lastVerdict: 'quiet',
        checks: state.checks + 1,
        decisions: bumpDecisions(root, state, { at: now, verdict: 'quiet', delta: '', decidedBy: 'rule:quiet-hours' }, botId),
      }
      try {
        writeState(root, state, botId)
      } catch (err) {
        warn(`state write failed (quiet): ${err instanceof Error ? err.message : String(err)}`)
      }
      return { status: 'quiet' }
    }

    const facts = readFacts(root, config, botId)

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
        decisions: bumpDecisions(root, state, { at: now, verdict: 'baseline', delta: baselineDelta, decidedBy: 'rule:baseline' }, botId),
      }
      try {
        writeState(root, state, botId)
      } catch (err) {
        warn(`baseline state write failed: ${err instanceof Error ? err.message : String(err)}`)
      }
      return { status: 'baseline' }
    }

    // `now` is passed through so mute expiry follows the beat's own clock (a
    // catch-up tick after a long sleep must not honour a mute that already lapsed).
    const found = detectDelta(facts, state, config.sources, now)

    // Decision-row bookkeeping for the dispatch half of the beat. `dispatching`
    // is a trace row, not a verdict, but it is still a row on disk — so the
    // counter `state.decisions` ("rows written") must include it.
    let decisionsBase = state.decisions
    const logVerdict = (fields) => {
      if (appendDecisionRow(root, decisionEntry(fields), botId)) decisionsBase += 1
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

    // #228: a QUEUED intent outlives the delta it came from. When a dispatch
    // provably failed, the marker keeps the judged plan (`attempted:false`) so
    // the retry re-verifies THAT intent against fresh facts instead of acting on
    // whatever this beat happens to see. That is checked BEFORE the "no delta"
    // early return on purpose — the target can vanish while the delta itself is
    // still unread (`seen` never advanced on a failed dispatch), and a beat that
    // returns `silent-no-delta` there would leave the stale intent on disk
    // forever. Refusing it costs nothing (no model call), so it is always safe
    // to do, and it is the ONE place the pack can honestly say "the thing I was
    // about to do no longer exists".
    const queuedIntent = pendingIntentOf(state.pendingDispatch)
    if (!observe && queuedIntent && queuedIntent.attempted !== true) {
      const retryPlan = proposalPlanFor({
        action: queuedIntent.action,
        kind: queuedIntent.kind,
        target: queuedIntent.target,
        why: queuedIntent.why,
        evidence: queuedIntent.evidence,
      })
      const retryFacts = await dispatchFactsFor(root, config, botId)
      if (!targetStillExists(retryPlan.target, retryFacts)) {
        logVerdict({
          at: now,
          verdict: 'stale',
          delta: found.summary,
          decidedBy: 'rule:stale',
          deltaId: queuedIntent.id,
          evidence: queuedIntent.evidence,
          evidenceFrom: 'rule:digest',
          why: `the proposed target ${retryPlan.target} is no longer in the local facts`,
        })
        // `advanceSeen` consumes the judged rows and CLEARS the queue — the
        // intent is gone, so the next beat re-judges from a clean slate. What it
        // does NOT do is advance `lastDispatchId` / `lastRunId`: nothing ran.
        persist(advanceSeen('stale'), 'stale')
        return { status: 'stale' }
      }
    }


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
        decisions: bumpDecisions(root, state, { at: now, verdict: 'silent-no-delta', delta: found.summary, decidedBy: 'rule:no-delta' }, botId),
      }
      try {
        writeState(root, state, botId)
      } catch (err) {
        warn(`state write failed (silent): ${err instanceof Error ? err.message : String(err)}`)
      }
      return { status: 'silent-no-delta' }
    }

    if (!BRIDGE || !BRIDGE.host || typeof BRIDGE.host.call !== 'function') {
      warn('bridge host port unavailable; skipping dispatch')
      bumpDecisions(root, state, { at: now, verdict: 'error', delta: found.summary, decidedBy: 'rule:no-host' }, botId)
      return { status: 'error', detail: 'no-host' }
    }

    const digest = buildDeltaDigest(found.delta, { now })
    const locale = readUiLocale(root)
    // #222: the rows this beat judged — named in every model verdict row.
    const judgedRows = deltaEvidence(found.delta)
    // #221: content-addressed identity of exactly this delta.
    const id = deltaId(found.delta)

    // #228: the plan BOTH gears act on — the same derivation an observe proposal
    // row is built from. `auto` has no judge reply, so its `action`/`kind` come
    // from the cited digest rows (`proposalKindFor`) and its `target` from those
    // same rows (`proposalTargetFor`, falling back to `main`), which is what the
    // goal block below states. Free text stays free text: nothing here is an
    // allowlist, and `kind` is grouping only.
    const plan = proposalPlanFor({ evidence: judgedRows, why: `the delta changed: ${found.summary}` })

    // ── #221/#228: at most one dispatch per delta ──
    // Two independent replays count as "already sent":
    //  · lastDispatchId   — the previous beat dispatched this exact delta and its
    //    state write landed;
    //  · pendingDispatch  — the previous beat dispatched it but the state write
    //    was LOST (crash / EACCES between the call and the write), so nothing on
    //    disk says "already sent" except the pre-call marker. #228 narrows this
    //    to a marker that is still `attempted` — a marker a failed attempt left
    //    behind records "not sent" and its retry gets re-verified below.
    const replayedAsPending =
      state.pendingDispatch.id === id &&
      // `attempted === false` is the ONE case that is not a replay: a failed
      // attempt provably sent nothing and its retry must be re-verified below.
      state.pendingDispatch.attempted !== false &&
      now - num(state.pendingDispatch.at) < DISPATCH_DEDUPE_MS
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

    // ── #221/#228: write the marker + the second trace row BEFORE the call ──
    // The marker carries the intent from the FIRST attempt when there was one:
    // a retried beat must re-verify what was judged, not re-derive it from
    // whatever the retry happens to see. Best-effort: a read-only data dir must
    // never block a real dispatch.
    // (A marker for a DIFFERENT delta is not adopted — it belongs to another
    // judged beat and this one is free to derive its own plan.)
    const adoptIntent = queuedIntent && state.pendingDispatch.id === id ? queuedIntent : null
    const effectivePlan = adoptIntent
      ? proposalPlanFor({ action: adoptIntent.action, kind: adoptIntent.kind, target: adoptIntent.target, why: adoptIntent.why, evidence: adoptIntent.evidence })
      : plan
    // A provably-failed attempt sends nothing, so its in-flight marker must stop
    // claiming a call is in flight — otherwise the retry below would read its own
    // marker as "already sent". In `auto` the intent SURVIVES (`attempted:false`)
    // so the retry can re-verify the SAME judged plan instead of inventing a new
    // one unbeknownst to anyone; in `observe` nothing was going to be executed
    // anyway, so the marker is cleared outright — the pre-#228 shape, byte for
    // byte. (Defined here, after `effectivePlan`, so a retry that fails AGAIN
    // keeps the intent it adopted rather than the one this beat happened to
    // re-derive.)
    const clearPending = () =>
      persist(
        {
          ...state,
          pendingDispatch: observe
            ? { id: '', at: 0 }
            : pendingMarker(id, num(state.pendingDispatch.at) || now, effectivePlan, false),
        },
        'retry',
      )
    persist({ ...state, pendingDispatch: pendingMarker(id, now, effectivePlan, true) }, 'dispatching')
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
        const ref = resolveModelRef(root, null, botRecord)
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
        const ref = resolveModelRef(root, reply, botRecord)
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

      const ref = resolveModelRef(root, reply, botRecord)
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

      // ── #226/#228: what it would DO, recorded next to what it would SAY ──
      // Write order is the spec's: (a) the proposal row, (b) the would-dispatch
      // decision row carrying the SAME id in `proposal`, (c) send nothing.
      // The action is the judge's FREE TEXT (#228 — no verb allowlist); an
      // absent one is derived from the cited rows' kind. `kind` is the closed
      // grouping label: a judge-named value in PROPOSAL_KINDS wins, an out-of-set
      // value falls back to the derived one WITHOUT discarding the proposal.
      // `buildProposal` is the single place all of that is decided, so the row
      // and the goal block can never disagree.
      // `target` / `scope` are deliberately NOT passed: `buildProposal` derives
      // them from THESE evidence rows (the ones the judge cited), so the row can
      // never claim a target the judge did not point at.
      const proposal = writeProposal(root, {
        at: now,
        deltaId: id,
        action: judge.action,
        kind: judge.kind,
        why: judge.why || 'judge: worth interrupting',
        evidence: proposalEvidence,
        grant: PROPOSAL_GRANT,
      }, botId)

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
    // #228: re-verify the intent against FRESH facts before spending the call.
    // A delta can wait in `pendingDispatch` for up to DISPATCH_DEDUPE_MS (a
    // failed dispatch is retried next hour), and in that window the very row the
    // action is about can be deleted. Acting then would carry out an instruction
    // about something that no longer exists, so the beat refuses instead.
    const dispatchFacts = await dispatchFactsFor(root, config, botId)
    if (!targetStillExists(effectivePlan.target, dispatchFacts)) {
      logVerdict({
        at: now,
        verdict: 'stale',
        delta: found.summary,
        decidedBy: 'rule:stale',
        deltaId: id,
        evidence: judgedRows,
        why: `the proposal target ${effectivePlan.target} is no longer in the local facts`,
        evidenceFrom: 'rule:digest',
      })
      // Consume the delta (the watermarks move, exactly like `duplicate`): the
      // rows really were looked at, and re-judging the SAME rows forever would
      // only spin. `lastDispatchId` / `lastRunId` are NOT advanced — nothing was
      // dispatched — and `advanceSeen` clears `pendingDispatch` so the next beat
      // starts from a clean slate and can judge whatever is new.
      persist(advanceSeen('stale'), 'stale')
      return { status: 'stale' }
    }
    const goal = buildGoal(digest, locale, now, effectivePlan)
    let result
    try {
      result = await BRIDGE.host.call('agentRun', {
        sessionId: mainSessionIdForBot(botId),
        botId,
        goal,
        hiddenUserTurn: true,
        permissionMode: { approvals: 'skip' },
        allowSilentReply: true,
        callerSlug: SLUG,
      })
    } catch (err) {
      // Do NOT touch the watermarks: the same delta is retried next hour.
      warn(`agentRun failed: ${err instanceof Error ? err.message : String(err)}`)
      clearPending()
      const ref = resolveModelRef(root, null, botRecord)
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
      const ref = resolveModelRef(root, result, botRecord)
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
    const modelRef = resolveModelRef(root, result, botRecord)
    // #228: the host echoes the run id on a real run (`{ok:true, runId}`); the
    // queued path has none yet, so this degrades to '' and `decisionEntry` then
    // omits the key entirely (a row never carries an empty value).
    const runId = str(result && result.runId)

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
      // The join: proposals.jsonl → this row → that run's approvals.jsonl rows.
      runId,
    })
    persist(
      advanceSeen('dispatched', { lastDispatchAt: now, lastDispatchId: id, lastRunId: runId }),
      'dispatched',
    )
    return { status: 'dispatched' }
  } catch (err) {
    // Belt-and-suspenders: readFacts/readState are individually fail-open, so
    // this only catches the truly unexpected.
    warn(`tick failed: ${err instanceof Error ? err.message : String(err)}`)
    appendDecisionRow(root, decisionEntry({ at: now, verdict: 'error', delta: '', decidedBy: 'rule:error' }), botId)
    return { status: 'error' }
  }
}

/**
 * One beat over every enabled bot. `default` keeps the legacy behaviour exactly
 * (one bot ⇒ `tickBot`'s result object, byte-for-byte); a multi-bot install runs
 * each enabled bot sequentially and returns `{...primary, bots: resultsByBotId}`.
 * One bot's failure never aborts another. A re-entrant beat is `busy`.
 */
export async function tick(nowArg, opts) {
  const now = num(nowArg) || Date.now()
  const busyRoot = _ticking ? dataRoot() : ''
  if (_ticking) {
    // A re-entrant beat is still a verdict worth attributing (when we have a
    // root) — to the same bot the caller targeted, so a manual `{botId}` tick
    // does not write its `busy` row into `default`'s log.
    if (busyRoot) {
      const busyBot = safeBotId(opts && opts.botId) || DEFAULT_BOT_ID
      appendDecisionRow(
        busyRoot,
        decisionEntry({ at: now, verdict: 'busy', delta: '', decidedBy: 'rule:busy' }),
        busyBot,
      )
    }
    return { status: 'busy' }
  }
  const root = dataRoot()
  if (!root) return { status: 'no-data-root' }
  _ticking = true
  try {
    const config = await readPackConfig()
    _config = config
    reconfigureInterval(config.intervalMs)

    if (opts && typeof opts.botId === 'string' && opts.botId) {
      const requested = safeBotId(opts.botId)
      const botRecord =
        listBots(root).find((b) => b.id === requested) || {
          id: requested || DEFAULT_BOT_ID,
          name: requested || 'Fatiao',
          defaultModel: null,
        }
      return await tickBot(root, config, botRecord, now)
    }

    const bots = listBots(root)
    const enabled = bots.filter((b) => isEnabledForBot(root, b.id))
    if (enabled.length === 0) return { status: 'silent-no-delta', bots: {} }
    // 100% backward compatible: the legacy single-bot install returns the very
    // same object `tickBot` always returned (no `bots` key).
    if (bots.length === 1 && enabled.length === 1 && enabled[0].id === DEFAULT_BOT_ID) {
      return await tickBot(root, config, enabled[0], now)
    }
    const resultsByBotId = {}
    for (const bot of enabled) {
      try {
        resultsByBotId[bot.id] = await tickBot(root, config, bot, now)
      } catch (err) {
        warn(`tick for bot ${bot.id} failed: ${err instanceof Error ? err.message : String(err)}`)
        resultsByBotId[bot.id] = { status: 'error' }
      }
    }
    const primary = resultsByBotId[DEFAULT_BOT_ID] ?? resultsByBotId[enabled[0].id] ?? { status: 'error' }
    return { ...primary, bots: resultsByBotId }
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
 * The bot a tool call is for. Explicit safe `args.botId` wins, then a safe
 * `ctx.botId`, then the owner of `ctx.sessionId` (sessions/index.json), then the
 * `main_<id>` session-name convention, then `default`. Never guesses.
 */
function resolveToolBotId(args, ctx) {
  const direct = safeBotId(args && args.botId)
  if (direct) return direct
  const fromCtx = safeBotId(ctx && ctx.botId)
  if (fromCtx) return fromCtx
  const sessionId = str(ctx && ctx.sessionId)
  if (sessionId) {
    const root = dataRoot()
    if (root) {
      const items = rows(readJson(join(root, 'sessions', 'index.json'))?.items)
      const owner = items.find((it) => str(it.sessionId) === sessionId)
      if (owner) return botIdForSessionRow(owner)
    }
    const fromSession = botIdFromSessionId(sessionId)
    if (fromSession) return fromSession
  }
  return DEFAULT_BOT_ID
}

/**
 * Silence ONE subject: `session:<id>` or `artifact:<id>`. A muted row is dropped
 * out of the delta in `detectDelta`, so it can never reach a judge — the pack
 * keeps running for everything else. `permanent:true` ⇒ `until:0`; otherwise the
 * mute lasts MUTE_DEFAULT_MS (7 days). A bad key writes NOTHING.
 *
 * #265: mutes are per-bot — this reads and writes ONLY `botId`'s state.json.
 */
function muteTool(args, botId = DEFAULT_BOT_ID) {
  const root = dataRoot()
  if (!root) return { ok: false, message: 'no data root yet' }
  const key = str(args && args.key).trim()
  if (!parseMuteKey(key)) return { ok: false, message: 'key must be session:<id> or artifact:<id>' }
  const now = Date.now()
  const permanent = args && args.permanent === true
  const state = readState(root, botId)
  const note = oneLine(args && args.note, MAX_WHY_CHARS)
  const next = normalizeMuted([
    ...normalizeMuted(state.muted).filter((entry) => entry.key !== key),
    { key, at: now, note, until: permanent ? 0 : now + MUTE_DEFAULT_MS },
  ])
  try {
    writeState(root, { ...state, muted: next }, botId)
  } catch (err) {
    warn(`mute state write failed: ${err instanceof Error ? err.message : String(err)}`)
    return { ok: false, message: 'could not save the mute (state.json is not writable)' }
  }
  return { ok: true, muted: normalizeMuted(readState(root, botId).muted) }
}

/** Un-mute one subject. A bad key writes nothing and changes nothing. */
function unmuteTool(args, botId = DEFAULT_BOT_ID) {
  const root = dataRoot()
  if (!root) return { ok: false, message: 'no data root yet' }
  const key = str(args && args.key).trim()
  if (!parseMuteKey(key)) return { ok: false, message: 'key must be session:<id> or artifact:<id>' }
  const state = readState(root, botId)
  const before = normalizeMuted(state.muted)
  const next = before.filter((entry) => entry.key !== key)
  if (next.length !== before.length) {
    try {
      writeState(root, { ...state, muted: next }, botId)
    } catch (err) {
      warn(`unmute state write failed: ${err instanceof Error ? err.message : String(err)}`)
      return { ok: false, message: 'could not save the unmute (state.json is not writable)' }
    }
  }
  return { ok: true, removed: next.length !== before.length, muted: normalizeMuted(readState(root, botId).muted) }
}

function statusReport(botId = DEFAULT_BOT_ID) {
  const root = dataRoot()
  const id = safeBotId(botId) || DEFAULT_BOT_ID
  const state = root ? readState(root, id) : emptyState()
  const config = _config || defaultPackConfig()
  // #226: what the pack WOULD have done. `count` is rows on disk (honest even
  // after the retention cap trims), `newest` is the last row or null. Every
  // pre-existing key below is kept byte-for-byte: optionsContract / copy pin
  // parts of this shape.
  const proposals = root ? readProposals(root, id) : []
  return {
    ok: true,
    slug: SLUG,
    // #265: which bot's isolated state/logs this report is about.
    botId: id,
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
    // #228: the run id the last accepted dispatch came back with — '' until a
    // host echoes one. This is what turns "what did it do" into "which run did
    // it", matching the `runId` on the `dispatched` decision row.
    lastRunId: state.lastRunId,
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

  // Troubleshooting surface (tools.json kind:'native', host seat). #265: every
  // tool resolves the caller's bot and touches ONLY that bot's isolated state.
  bridge.registerTool('status', (args, ctx) => statusReport(resolveToolBotId(args, ctx)))
  // #223: one noisy subject can be silenced without silencing the pack.
  bridge.registerTool('mute', (args, ctx) => muteTool(args, resolveToolBotId(args, ctx)))
  bridge.registerTool('unmute', (args, ctx) => unmuteTool(args, resolveToolBotId(args, ctx)))

  bridge.onLifecycle((event) => {
    const type = event && typeof event.type === 'string' ? event.type : ''
    if (type === 'app-ready' || type === 'plugin-enabled') startTick()
    if (type === 'before-quit' || type === 'plugin-disabled') stopTick()
  })

  return () => stopTick()
}

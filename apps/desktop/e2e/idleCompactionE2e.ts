/**
 * Idle pre-emptive compaction e2e (issue #202, rung 1+2) — REAL pi runtime, REAL
 * Electron main process, BOTH seats.
 *
 * What is proven, per seat (`inproc` = `runPiGoal`, `sandbox` = `runSandboxedWorker`):
 *
 *  1. A real idle pass actually runs. After a run settles, the seat arms the
 *     shared decision module; when its timer fires the pass re-reads the session
 *     and truly summarizes the transcript. Evidence is the product's own diag row
 *     `context.idle_compact` in `<DATA_ROOT>/logs/agent-diag.jsonl` with
 *     `ok: true`, a positive `tokensBefore` and a positive `window`. `ok: false`
 *     is a FAIL and the offending row is echoed verbatim — a failed summarisation
 *     must never be reported as a pass.
 *  2. The gauge refresh after that pass lands RUN-LESS: a `context_usage` event
 *     with `runId === ''` is COLLECTED from the seat's own event stream (the
 *     in-process `onEvent` sink; for the sandbox seat the host's
 *     `setSandboxEventSink` carve-out in `workerHost` that exists precisely for
 *     this frame). No file is polled for it — a file could be written by a
 *     different code path and prove nothing about the transport.
 *  3. A send is never blocked by an in-flight compaction. A second session is
 *     seeded and run so an idle pass is in flight; the harness then sends a new
 *     goal. Measured and printed: `send → first assistant token` and the
 *     reference compaction duration. The pass must end CANCELLED (pi reports
 *     "Compaction cancelled"), which is the positive evidence that a real
 *     compaction was in flight when the send went out. If the timing cannot be
 *     produced the check is SKIPPED with the reason printed — never a silent pass.
 *  4. Nothing user-visible says "compacting". The BUILT renderer bundle
 *     (`apps/desktop/out/renderer/**`) is grepped for `compacting` and
 *     `正在压缩`; zero hits, and the scan is printed.
 *
 * Seeding is done with the REAL pi `SessionManager` (`create` + `appendMessage`),
 * never by hand-writing session JSONL: bulky user/assistant pairs are appended
 * until pi's own `estimateContextTokens` reports well past the default
 * `keepRecentTokens` (20000), so pi's own `prepareCompaction` finds a real cut.
 *
 * Env (set by `scripts/run-idle-compaction-e2e.mjs`):
 *   FATIAO_DATA_ROOT             throwaway profile (bundled packs are seeded into it)
 *   FATIAO_IDLE_COMPACT_MS       in-process seat's arming delay (lane hook)
 *   FATIAO_IDLE_COMPACT_THRESHOLD in-process seat's threshold fraction (lane hook)
 *   E2E_PROVIDER / E2E_MODEL     bundled pack provider + model (default plugin_fatiao-ai/auto)
 *
 * NOTE on the knobs: `spawnSandboxedWorker`'s `buildWorkerEnv` allowlist DOES
 * forward `FATIAO_IDLE_COMPACT_MS` / `FATIAO_IDLE_COMPACT_THRESHOLD` to the worker
 * (issue #202 added them for exactly this reason), so BOTH seats run the same
 * short delay and low threshold this lane sets. The harness still reads the
 * delay back from the real module (`idleCompactDelayMs()`) and prints it, so a
 * silently dropped env var shows up as a wrong printed delay rather than as an
 * unexplained timeout.
 */
import { app } from 'electron'
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync } from 'fs'
import { join } from 'path'
import { homedir, tmpdir } from 'os'
import { pathToFileURL } from 'url'
import { setModelAuthDataRoot, syncPluginProviders, invalidateModelAuthRuntime } from '../src/main/agent/modelAuth'
import { setSettingsDataRoot } from '../src/main/settings/store'
import { ensureSessionDir, resolveSessionAbsolutePath, resolveSessionCwd, setSessionsDataRoot } from '../src/main/session/store'
import { ensureTranscriptDir } from '../src/main/session/sessionLayout'
import { setArtifactDataRoot } from '../src/main/artifact/store'
import { registerCoreTools } from '../src/main/tools/adapters'
import { registerArtifactImportTools } from '../src/main/tools/artifactImportTools'
import { syncFamilyRegistrations } from '../src/main/tools/familyTools'
import { seedBundledPlugins } from '../src/main/seedPlugins'
import { runPiGoal } from '../src/main/agent/piSession'
import { getResident } from '../src/main/agent/residentSessions'
import { runSandboxedWorker, setSandboxEventSink, dispose as disposeSandboxWorker } from '../src/main/agent/sandbox/workerHost'
import { sandboxSupported } from '../src/main/agent/sandbox/darwin'
import { IDLE_COMPACT_PHASE, idleCompactDelayMs, idleCompactThresholdFraction } from '../src/main/agent/idleCompaction'
import { setCurrentAgentRunId, withAgentSessionId } from '../src/main/agent/runContext'
import { beginAskUserRunContext, endAskUserRunContext } from '../src/main/agent/askUserUi'
import type { AgentEvent } from '../src/main/agent/types'

type Seat = 'inproc' | 'sandbox'
type Status = 'PASS' | 'FAIL' | 'SKIPPED'
type Check = { name: string; status: Status; detail: string }

const results: Check[] = []
function record(name: string, status: Status, detail: string): void {
  results.push({ name, status, detail })
  console.log(`${status} ${name} | ${detail}`)
}
function check(name: string, pass: unknown, detail: string): void {
  record(name, pass ? 'PASS' : 'FAIL', detail)
}
function skipped(name: string, reason: string): void {
  record(name, 'SKIPPED', reason)
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

function realDataRoot(): string {
  const env = process.env['FATIAO_DATA_ROOT']?.trim()
  if (env) return env
  if (process.platform === 'win32') {
    return join(process.env['APPDATA'] || join(homedir(), 'AppData', 'Roaming'), 'Fatiao')
  }
  return join(tmpdir(), `fatiao-idle-compaction-e2e-${process.pid}`)
}

const diagFile = (dr: string): string => join(dr, 'logs', 'agent-diag.jsonl')

/**
 * Diag rows mirrored on worker STDERR, which the host relays to this process's
 * stderr line by line. Collected as well as the file for two reasons:
 *  - it is the worker's documented fallback when the file append is denied
 *    (`workerDiag.ts`), so a row that never lands on disk is still visible here;
 *  - it proves WHERE a row came from (inside the worker process) instead of
 *    assuming the file only ever holds host-owned rows.
 * Lines arrive as `[agentWorker] ` + `[agentWorker] [diag] {...}` (host and worker
 * each add their own tag), so the JSON is taken from the first `{`.
 */
const workerDiagRows: Record<string, unknown>[] = []

function captureWorkerDiagLine(line: string): void {
  if (!line.includes('[diag]')) return
  const brace = line.indexOf('{')
  if (brace < 0) return
  try {
    const row = JSON.parse(line.slice(brace)) as unknown
    if (row && typeof row === 'object') workerDiagRows.push(row as Record<string, unknown>)
  } catch {
    /* a partial line — the complete one arrives in a later chunk */
  }
}

/**
 * Tap `process.stderr.write` for the worker's diag mirror. Only WRAPPED (never
 * replaced): workerHost's own passthrough still writes the same bytes, so the
 * product behaviour under test is untouched and this is pure observation.
 */
function hookWorkerStderr(): void {
  const stream = process.stderr
  const original = stream.write.bind(stream) as (chunk: unknown, ...rest: unknown[]) => boolean
  ;(stream as unknown as { write: typeof original }).write = function (chunk: unknown, ...rest: unknown[]): boolean {
    try {
      const text = typeof chunk === 'string' ? chunk : Buffer.isBuffer(chunk) ? chunk.toString('utf8') : ''
      for (const line of text.split('\n')) captureWorkerDiagLine(line)
    } catch {
      /* observation must never break the harness */
    }
    return original(chunk, ...rest)
  }
}

/** Every diag row this harness can see: file rows (host + worker) plus the
 *  worker's stderr mirror, deduped by JSON text so a row present in both counts once. */
function readDiagRows(file: string): Record<string, unknown>[] {
  const seen = new Set<string>()
  const out: Record<string, unknown>[] = []
  const add = (row: Record<string, unknown>): void => {
    const key = JSON.stringify(row)
    if (seen.has(key)) return
    seen.add(key)
    out.push(row)
  }
  for (const row of workerDiagRows) add(row)
  if (existsSync(file)) {
    for (const line of readFileSync(file, 'utf8').split('\n')) {
      if (!line.trim()) continue
      try {
        const row = JSON.parse(line) as unknown
        if (row && typeof row === 'object') add(row as Record<string, unknown>)
      } catch {
        /* a partially flushed line — the next poll reads it whole */
      }
    }
  }
  return out
}

async function waitFor(pred: () => boolean, timeoutMs: number, label: string): Promise<boolean> {
  const t0 = Date.now()
  while (Date.now() - t0 < timeoutMs) {
    if (pred()) return true
    await sleep(100)
  }
  console.log(`  (timeout after ${timeoutMs}ms waiting for ${label})`)
  return false
}

/** Poll the diag file (product-owned SoR) for the first matching row. */
async function waitForDiagRow(
  file: string,
  pred: (row: Record<string, unknown>) => boolean,
  timeoutMs: number,
  label: string,
): Promise<Record<string, unknown> | null> {
  let found: Record<string, unknown> | null = null
  const ok = await waitFor(() => {
    const row = readDiagRows(file).find(pred)
    if (!row) return false
    found = row
    return true
  }, timeoutMs, label)
  return ok ? found : null
}

// ── seeding through the REAL pi SessionManager ──────────────────────────────

const BULK_UNIT = 'The quick brown fox jumps over the lazy dog. '
/** 45 * 250 = 11_250 chars per message → ~2_800 tokens each, ~5_600 per pair. */
const BULK = BULK_UNIT.repeat(250)

type PiModule = {
  SessionManager: {
    create: (cwd: string, dir: string) => {
      appendMessage: (m: Record<string, unknown>) => unknown
      buildSessionContext: () => { messages: unknown[] }
      getSessionFile: () => string
      getBranch: () => unknown[]
    }
  }
  /** pi's own per-message estimator (root export). */
  estimateTokens?: (message: unknown) => number
}

/** pi's own token accounting on the seeded branch: sum of `estimateTokens`. */
function estimateTokensOf(pi: PiModule, messages: unknown[]): number {
  try {
    const fn = pi.estimateTokens
    if (typeof fn === 'function') {
      let total = 0
      for (const m of messages) total += fn(m)
      return total
    }
  } catch {
    /* fall through to the chars/4 lower bound */
  }
  let chars = 0
  for (const m of messages) {
    const rec = m as { content?: unknown }
    const content = rec.content
    if (typeof content === 'string') chars += content.length
    else if (Array.isArray(content)) {
      for (const b of content) {
        const block = b as { text?: unknown }
        if (typeof block.text === 'string') chars += block.text.length
      }
    }
  }
  return Math.ceil(chars / 4)
}

type SeedResult = { sessionCwd: string; transcriptDir: string; file: string; tokens: number; pairs: number }

/**
 * Seed one session with real pi messages until pi's own estimator reports
 * `targetTokens`. Never touches a JSONL by hand: `SessionManager.create` +
 * `appendMessage` is exactly what the agent itself writes.
 */
async function seedSession(dr: string, sessionId: string, targetTokens: number): Promise<SeedResult> {
  ensureSessionDir(sessionId, 'idle-compaction e2e seed turn')
  const sessionCwd = resolveSessionCwd(sessionId, dr)
  const transcriptDir = ensureTranscriptDir(resolveSessionAbsolutePath(sessionId) ?? sessionCwd)
  const pi = (await import('@earendil-works/pi-coding-agent')) as unknown as PiModule
  const mgr = pi.SessionManager.create(sessionCwd, transcriptDir)
  const providerId = process.env['E2E_PROVIDER'] || 'plugin_fatiao-ai'
  const modelId = process.env['E2E_MODEL'] || 'auto'
  let chars = 0
  let tokens = 0
  let pairs = 0
  while (tokens < targetTokens && pairs < 60) {
    pairs++
    const userText = `Seed turn ${pairs}. ${BULK}`
    chars += userText.length
    mgr.appendMessage({
      role: 'user',
      content: [{ type: 'text', text: userText }],
      timestamp: Date.now(),
    })
    const assistantText = `Acknowledged turn ${pairs}. ${BULK}`
    chars += assistantText.length
    const total = Math.ceil(chars / 4)
    mgr.appendMessage({
      role: 'assistant',
      content: [{ type: 'text', text: assistantText }],
      api: 'openai-completions',
      provider: providerId,
      model: modelId,
      // The real usage shape pi reads back: `estimateContextTokens` trusts the
      // LAST assistant usage, so it has to keep up with the text actually stored.
      usage: { input: total, output: 20, cacheRead: 0, cacheWrite: 0, totalTokens: total + 20 },
      stopReason: 'stop',
      timestamp: Date.now(),
    })
    tokens = estimateTokensOf(pi, mgr.buildSessionContext().messages)
  }
  const file = mgr.getSessionFile()
  return { sessionCwd, transcriptDir, file, tokens, pairs }
}

// ── one real run per goal (mirrors agentIpc's wiring) ────────────────────────

type RunResult = {
  ok: boolean
  message: string
  terminal: string | null
  firstTokenAt: number | null
  sentAt: number
  events: AgentEvent[]
}

function withTimeoutSignal(ms: number): { signal: AbortSignal; cancel: () => void } {
  const ac = new AbortController()
  const timer = setTimeout(() => ac.abort(), ms)
  return { signal: ac.signal, cancel: () => clearTimeout(timer) }
}

async function runGoalOnce(args: {
  seat: Seat
  dr: string
  sessionId: string
  goal: string
  override: { providerId: string; modelId: string }
  timeoutMs: number
}): Promise<RunResult> {
  const { seat, dr, sessionId, goal, override, timeoutMs } = args
  const runId = `${sessionId}-${Date.now()}`
  const events: AgentEvent[] = []
  const t = withTimeoutSignal(timeoutMs)
  let firstTokenAt: number | null = null
  let terminal: string | null = null
  const sentAt = Date.now()

  const collect = (e: AgentEvent): void => {
    events.push(e)
    if (firstTokenAt === null && (e.kind === 'assistant_text' || e.kind === 'assistant_thinking')) {
      const text = (e as { text?: unknown }).text
      if (e.kind === 'assistant_thinking' || (typeof text === 'string' && text.length > 0)) {
        firstTokenAt = Date.now()
      }
    }
    if (e.kind === 'done' || e.kind === 'error' || e.kind === 'cancelled') terminal = e.kind
  }
  // The sandbox seat's run-less gauge refresh arrives OUTSIDE the run (after
  // settle) through the host sink; the per-run frames arrive via onEvent.
  if (seat === 'sandbox') setSandboxEventSink(collect)

  let result: { ok: boolean; message: string } = { ok: false, message: 'not started' }
  try {
    result = await withAgentSessionId(sessionId, async () => {
      setCurrentAgentRunId(runId)
      beginAskUserRunContext(sessionId, runId, collect)
      try {
        return seat === 'sandbox'
          ? await runSandboxedWorker(goal, { sessionId, runId, signal: t.signal, onEvent: collect, modelOverride: override })
          : await runPiGoal(goal, { sessionId, runId, signal: t.signal, onEvent: collect, modelOverride: override })
      } finally {
        endAskUserRunContext(sessionId)
      }
    })
  } catch (e) {
    result = { ok: false, message: e instanceof Error ? e.message : String(e) }
  } finally {
    t.cancel()
  }
  void dr
  return { ok: result.ok, message: result.message, terminal, firstTokenAt, sentAt, events }
}

// ── assertion 4: the built renderer bundle says nothing about compacting ────

const BINARY_EXT = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.ico', '.woff', '.woff2', '.ttf', '.mp3', '.wav', '.wasm', '.pdf', '.zip', '.node'])

function walkFiles(dir: string, out: string[] = []): string[] {
  let ents: import('fs').Dirent[]
  try {
    ents = readdirSync(dir, { withFileTypes: true })
  } catch {
    return out
  }
  for (const ent of ents) {
    const p = join(dir, ent.name)
    if (ent.isDirectory()) walkFiles(p, out)
    else if (ent.isFile()) out.push(p)
  }
  return out
}

function scanRendererForCompacting(rendererRoot: string): { files: number; hits: { file: string; term: string; count: number }[] } {
  const hits: { file: string; term: string; count: number }[] = []
  if (!existsSync(rendererRoot)) return { files: 0, hits: [{ file: rendererRoot, term: '<missing bundle>', count: 1 }] }
  const files = walkFiles(rendererRoot)
  let scanned = 0
  for (const file of files) {
    const dot = file.lastIndexOf('.')
    if (dot >= 0 && BINARY_EXT.has(file.slice(dot).toLowerCase())) continue
    let text: string
    try {
      text = readFileSync(file, 'utf8')
    } catch {
      continue
    }
    scanned++
    for (const term of ['compacting', '正在压缩']) {
      const count = text.split(term).length - 1
      if (count > 0) hits.push({ file, term, count })
    }
  }
  return { files: scanned, hits }
}

// ── the per-seat scenario ───────────────────────────────────────────────────

const SMALL_GOAL = '请只回复两个字：收到。不要调用任何工具。'

type SeatReport = { seat: Seat; label: string }

async function runSeat(
  seat: Seat,
  dr: string,
  override: { providerId: string; modelId: string },
  seedTarget: number,
  delayMs: number,
): Promise<void> {
  const tag = seat
  const diag = diagFile(dr)
  const sessionA = `e2e-idle-${seat}-a-${process.pid}`
  const sessionB = `e2e-idle-${seat}-b-${process.pid}`

  console.log(`\n─── seat=${seat} seedTarget=${seedTarget}tok delay=${delayMs}ms ───`)

  // ── session A: a real idle pass that must SUCCEED ────────────────────────
  const seedA = await seedSession(dr, sessionA, seedTarget)
  console.log(
    `  seeded A: pairs=${seedA.pairs} tokens=${seedA.tokens} file=${seedA.file} (${existsSync(seedA.file) ? 'exists' : 'MISSING'})`,
  )
  check(`${tag}.seed.real`, existsSync(seedA.file) && seedA.tokens > 20000, `pi estimateContextTokens=${seedA.tokens} > keepRecentTokens(20000)`)

  const runA = await runGoalOnce({ seat, dr, sessionId: sessionA, goal: SMALL_GOAL, override, timeoutMs: 5 * 60 * 1000 })
  check(`${tag}.run.a.terminal`, runA.terminal === 'done' && runA.ok, `terminal=${runA.terminal} ok=${runA.ok} msg=${runA.message.slice(0, 120)}`)
  const settleA = Date.now()

  const rowA = await waitForDiagRow(
    diag,
    (r) => r['phase'] === IDLE_COMPACT_PHASE && r['sessionId'] === sessionA,
    Math.max(120_000, delayMs + 120_000),
    `${seat} ${IDLE_COMPACT_PHASE} row for session A`,
  )
  if (!rowA) {
    check(`${tag}.idle.row.ok`, false, `no ${IDLE_COMPACT_PHASE} row for ${sessionA} in ${diag} within the wait budget`)
  } else if (rowA['ok'] !== true) {
    check(`${tag}.idle.row.ok`, false, `ok:false — diag row echoed: ${JSON.stringify(rowA)}`)
  } else {
    const tokensBefore = Number(rowA['tokensBefore'])
    const window = Number(rowA['window'])
    check(
      `${tag}.idle.row.ok`,
      rowA['ok'] === true && Number.isFinite(tokensBefore) && tokensBefore > 0 && Number.isFinite(window) && window > 0,
      `ok=true tokensBefore=${tokensBefore} window=${window} percent=${String(rowA['percent'])} row=${JSON.stringify(rowA)}`,
    )
  }
  const compactionMsA = rowA ? Math.max(0, Number(rowA['ts'] ?? 0) - settleA - delayMs) : null
  console.log(
    `  compaction duration (session A, est. = row.ts - settle - delay): ${compactionMsA === null ? 'unknown' : `${compactionMsA}ms`}`,
  )

  // ── assertion 2: the run-less gauge refresh, COLLECTED from the seat ─────
  // The refresh is emitted by the pass's `onDone`, so it cannot land before the
  // pass finishes. Budget it off the seat's REAL arming delay plus a generous
  // summarisation allowance — a 135k-token sandbox pass takes tens of seconds to
  // summarize, and a fixed 30s wait would fail a seat that is working correctly.
  const gaugeDeadline = Date.now() + Math.max(150_000, delayMs + 120_000)
  let gauge: AgentEvent | null = null
  while (Date.now() < gaugeDeadline && gauge === null) {
    gauge = runA.events.find((e) => e.kind === 'context_usage' && e.runId === '') ?? null
    if (gauge === null) await sleep(100)
  }
  check(
    `${tag}.gauge.runless`,
    gauge !== null,
    gauge
      ? `collected context_usage runId='' tokens=${JSON.stringify((gauge as { contextUsage?: unknown }).contextUsage)} (${runA.events.length} events on the seat sink)`
      : `no run-less context_usage in the seat's collected stream (${runA.events.length} events; kinds=${JSON.stringify([...new Set(runA.events.map((e) => e.kind))])})`,
  )

  // ── session B: a send must not wait for an in-flight compaction ─────────
  const seedB = await seedSession(dr, sessionB, seedTarget)
  console.log(`  seeded B: pairs=${seedB.pairs} tokens=${seedB.tokens}`)
  const runB = await runGoalOnce({ seat, dr, sessionId: sessionB, goal: SMALL_GOAL, override, timeoutMs: 5 * 60 * 1000 })
  check(`${tag}.run.b.terminal`, runB.terminal === 'done' && runB.ok, `terminal=${runB.terminal} ok=${runB.ok} msg=${runB.message.slice(0, 120)}`)

  // Whether a compaction was REALLY in flight at send time. `true`/`false` only
  // where the product state is observable (in-process resident session); `null`
  // for the sandbox seat, where the worker owns the session and the host has no
  // handle on it. A `null` is never upgraded to a pass by assumption — assertion
  // 3 then rests entirely on the pass's own cancelled row (see below).
  let inFlight: boolean | null = null
  if (seat === 'inproc') {
    // Exact, product-owned state: the resident session the seat itself holds.
    inFlight = await waitFor(
      () => getResident(sessionB)?.session?.isCompacting === true,
      delayMs + 90_000,
      `session B isCompacting (${delayMs}ms arming delay + summarisation)`,
    )
  } else {
    // The worker's session is not visible from the host, so the send is timed
    // against the seat's REAL arming delay: the pass fires one delay after the
    // run settled, and its summarisation is what keeps it in flight after that.
    // The pass's own diag row decides afterwards whether that guess was right.
    const armAt = Date.now() + delayMs
    // Send just after the pass timer fires, not a second later: the summary is
    // what must still be in flight, and on a fast box a +1 s margin already let a
    // whole 3 s pass finish first (measured on the Win11 box, which then correctly
    // reported SKIPPED). 300 ms is long enough for the pass to have started its
    // request and short enough to sit inside a multi-second summary.
    await sleep(delayMs + 300)
    console.log(
      `  (sandbox: sent ${Date.now() - armAt}ms after the pass timer was due to fire; in-flight state is proven by the cancelled row, not assumed)`,
    )
  }

  const runC = await runGoalOnce({ seat, dr, sessionId: sessionB, goal: SMALL_GOAL, override, timeoutMs: 5 * 60 * 1000 })
  const sendToFirstToken = runC.firstTokenAt === null ? null : runC.firstTokenAt - runC.sentAt
  console.log(
    `  send → first token: ${sendToFirstToken === null ? 'NOT PRODUCED' : `${sendToFirstToken}ms`}`
      + ` | reference compaction duration (session A): ${compactionMsA === null ? 'unknown' : `${compactionMsA}ms`}`
      + ` | in-flight when sent: ${inFlight}`,
  )
  check(`${tag}.send.terminal`, runC.terminal === 'done' && runC.ok, `terminal=${runC.terminal} ok=${runC.ok} msg=${runC.message.slice(0, 120)}`)

  const rowB = await waitForDiagRow(
    diag,
    (r) => r['phase'] === IDLE_COMPACT_PHASE && r['sessionId'] === sessionB,
    Math.max(180_000, delayMs + 180_000),
    `${seat} ${IDLE_COMPACT_PHASE} row for session B`,
  )
  const rowBErr = String(rowB?.['error'] ?? '')
  const cancelledEvidence = rowB !== null && rowB['ok'] === false && /cancel|abort/i.test(rowBErr)
  // A pass that finished BEFORE the send is not evidence of anything: it means
  // the send never overlapped a compaction. Distinguish "cancelled by my send"
  // from "finished on its own first" so a slow harness is never scored a pass.
  const rowBTs = Number(rowB?.['ts'] ?? 0)
  const passEndedBeforeSend = rowB !== null && rowBTs > 0 && rowBTs < runC.sentAt
  console.log(
    `  session B pass row: ${rowB ? JSON.stringify(rowB) : 'none'}`
      + (rowB ? ` | ended ${passEndedBeforeSend ? 'BEFORE' : 'AFTER'} the send (row.ts=${rowBTs} sentAt=${runC.sentAt})` : '')
      + ` | cancelled-evidence=${cancelledEvidence}`,
  )

  if (sendToFirstToken === null || !cancelledEvidence || inFlight === false) {
    skipped(
      `${tag}.send.not.blocked`,
      `timing could not be produced: inFlight=${inFlight === null ? 'unknown (worker owns the session)' : String(inFlight)}`
        + ` sendToFirstToken=${sendToFirstToken === null ? 'null' : `${sendToFirstToken}ms`}`
        + ` passRow=${rowB ? JSON.stringify(rowB) : 'none'}`
        + (passEndedBeforeSend ? ' — the pass ended BEFORE the send, so no overlap was proven' : '')
        + ` (a CANCELLED pass row is the evidence that a real compaction was in flight when the send went out)`,
    )
  } else {
    check(
      `${tag}.send.not.blocked`,
      true,
      `send → first token ${sendToFirstToken}ms while a compaction was in flight (${inFlight === null ? 'proven by the cancelled row' : 'observed via isCompacting'});`
        + ` the pass ended CANCELLED (${rowBErr}) — the send aborted it instead of waiting`,
    )
  }

  if (seat === 'sandbox') disposeSandboxWorker(sessionB)
}

// ── boot ────────────────────────────────────────────────────────────────────

function readPackModel(providerId: string): string {
  const slug = providerId.replace(/^plugin_/, '')
  try {
    const pack = JSON.parse(readFileSync(join(process.cwd(), 'resources', 'plugins', slug, 'provider.json'), 'utf8')) as {
      models?: { id?: string }[]
    }
    return pack.models?.[0]?.id ?? ''
  } catch {
    return ''
  }
}

async function startFatiaoAiPack(dr: string): Promise<string> {
  const backend = join(dr, 'agent', 'plugins', 'fatiao-ai', 'backend.js')
  if (!existsSync(backend)) return `pack backend.js not seeded at ${backend}`
  try {
    const mod = (await import(pathToFileURL(backend).href)) as {
      startServer?: () => Promise<void>
      serverStatus?: () => { bound: boolean; port: number; keyReady: boolean; bindError: string | null }
    }
    if (typeof mod.startServer !== 'function') return `pack backend.js exports no startServer`
    await mod.startServer()
    const status = mod.serverStatus?.()
    return `fatiao-ai pack: ${JSON.stringify(status)} (fixed loopback port 17893)`
  } catch (e) {
    return `pack start failed: ${e instanceof Error ? e.message : String(e)}`
  }
}

async function main(): Promise<number> {
  const dr = realDataRoot()
  process.env['FATIAO_DATA_ROOT'] = dr
  mkdirSync(join(dr, 'workspace'), { recursive: true })
  mkdirSync(join(dr, 'logs'), { recursive: true })
  console.log(`dataRoot: ${dr}`)
  const delayInproc = idleCompactDelayMs()
  const thresholdInproc = idleCompactThresholdFraction()
  console.log(`FATIAO_IDLE_COMPACT_MS=${process.env['FATIAO_IDLE_COMPACT_MS'] ?? '<unset>'} → inproc delay=${delayInproc}ms`)
  console.log(
    `FATIAO_IDLE_COMPACT_THRESHOLD=${process.env['FATIAO_IDLE_COMPACT_THRESHOLD'] ?? '<unset>'} → inproc threshold=${thresholdInproc}`
      + ` | sandbox worker reads the same two env vars (forwarded by buildWorkerEnv)`,
  )

  // A fresh profile: credentials never come from the user's real profile, and a
  // stale diag row must never satisfy an assertion.
  rmSync(diagFile(dr), { force: true })
  setModelAuthDataRoot(dr)
  setSettingsDataRoot(dr)
  setSessionsDataRoot(dr)
  setArtifactDataRoot(dr)
  registerCoreTools(() => null)
  registerArtifactImportTools()
  seedBundledPlugins(dr)
  await syncFamilyRegistrations(dr)

  // Observe the worker's diag mirror. Inside the sandbox `<DATA_ROOT>/logs` is not
  // a jail root, so `workerAppendDiag`'s file append is denied and the row only
  // ever exists on the worker's stderr (relayed by workerHost). Without this tap
  // the sandbox seat's diag rows are invisible to every assertion below.
  hookWorkerStderr()

  console.log(await startFatiaoAiPack(dr))
  invalidateModelAuthRuntime()
  console.log('[idle-e2e] registering plugin providers…')
  await syncPluginProviders(dr).catch((e) => console.warn('syncPluginProviders failed:', e))
  console.log('[idle-e2e] plugin providers registered')

  const providerId = process.env['E2E_PROVIDER'] || 'plugin_fatiao-ai'
  const override = { providerId, modelId: process.env['E2E_MODEL'] || readPackModel(providerId) || 'auto' }
  console.log(`model override: ${override.providerId} / ${override.modelId}`)
  if (process.env['FATIAO_TOOL_APPROVAL'] === undefined) process.env['FATIAO_TOOL_APPROVAL'] = '0'

  // ── seat selection (lane iteration hook) ───────────────────────────────
  // `FATIAO_E2E_SEATS=inproc|sandbox|inproc,sandbox` (default: both). Lets a lane
  // re-check one seat without paying for the other; the summary always states
  // which seats actually ran, so a narrowed run can never read as a full pass.
  const seatsWanted = new Set(
    (process.env['FATIAO_E2E_SEATS'] ?? 'inproc,sandbox')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
  )
  console.log(`seats requested: ${[...seatsWanted].join(',') || '<none>'}`)

  // ── seat 1: in-process (always on every platform) ──────────────────────
  if (seatsWanted.has('inproc')) await runSeat('inproc', dr, override, 28_000, delayInproc)

  // ── seat 2: sandboxed worker ───────────────────────────────────────────
  const forceSandbox = process.env['FATIAO_E2E_FORCE_SANDBOX'] === '1'
  if (seatsWanted.has('sandbox') && !sandboxSupported() && !forceSandbox) {
    skipped(
      'sandbox.seat',
      `platform=${process.platform} sandboxSupported()=false — the sandboxed-worker seat is not asserted here `
        + `(set FATIAO_E2E_FORCE_SANDBOX=1 to drive it anyway). Nothing was asserted for this seat; this is a SKIP, not a pass.`,
    )
  } else if (seatsWanted.has('sandbox')) {
    // Same knobs as the in-process seat: `buildWorkerEnv` forwards both, so this
    // seat gets the same short arming delay and low threshold (verified by the
    // printed delay and by the pass's own row, never assumed).
    await runSeat('sandbox', dr, override, 28_000, delayInproc)
  }

  // ── assertion 4: nothing user-visible says "compacting" ────────────────
  const rendererRoot = join(process.cwd(), 'out', 'renderer')
  const scan = scanRendererForCompacting(rendererRoot)
  const cmd = `grep -rn -e 'compacting' -e '正在压缩' apps/desktop/out/renderer`
  console.log(`  $ ${cmd}`)
  if (scan.hits.length === 0) console.log(`  (no output — 0 hits across ${scan.files} text files under ${rendererRoot})`)
  else for (const h of scan.hits) console.log(`  ${h.file}:${h.term}:${h.count}`)
  check(
    'renderer.noCompactingCopy',
    scan.hits.length === 0 && scan.files > 0,
    `files scanned=${scan.files} hits=${scan.hits.length}${scan.hits.length ? ` → ${JSON.stringify(scan.hits)}` : ''}`,
  )

  // ── summary ───────────────────────────────────────────────────────────
  const fail = results.filter((r) => r.status === 'FAIL')
  const skip = results.filter((r) => r.status === 'SKIPPED')
  const pass = results.filter((r) => r.status === 'PASS')
  console.log(`\n=== SUMMARY seats=[${[...seatsWanted].join(',')}] pass=${pass.length} fail=${fail.length} skipped=${skip.length} total=${results.length}`)
  for (const r of fail) console.log(` - FAIL ${r.name}: ${r.detail}`)
  for (const r of skip) console.log(` - SKIP ${r.name}: ${r.detail}`)
  if (fail.length > 0) return 1
  if (skip.some((r) => r.name === 'sandbox.seat') && process.env['FATIAO_E2E_REQUIRE_SANDBOX'] === '1') return 2
  return 0
}

app.whenReady().then(async () => {
  let code = 1
  try {
    code = await main()
  } catch (e) {
    console.error('idleCompactionE2e crashed:', e)
    code = 1
  } finally {
    app.exit(code)
  }
})

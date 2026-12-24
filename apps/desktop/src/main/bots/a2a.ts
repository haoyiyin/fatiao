// bots/a2a.ts — the host Agent-to-Agent (A2A) bus (#253).
//
// A bot is an isolated agent seat (#248/#249): its own memory, skills, model,
// soul and sessions. A2A is how one bot ever hears another one. Everything that
// can go wrong here is a *recursion* problem, so the four guards are the point
// of this module, in this order:
//
//   · target must exist and must not be mid-cascade  (`assertBotAcceptingRuns`)
//   · `E_A2A_CYCLE`     — target === caller, or target already had a turn
//   · `E_A2A_MAX_HOPS`  — delegation chain longer than `maxHops` (cap 8, default 4)
//   · `E_A2A_TIMEOUT` / `E_A2A_CANCELLED` — one wall-clock budget per turn, and
//     the caller's abort propagates to the target run
//
// Every attempt that gets past id validation appends ONE compact line to
// `<dataRoot>/bots/a2a-traces.jsonl`, failures included: "why did the two bots
// stop talking" is unanswerable without the refusals.
//
// The module is ELECTRON-FREE (plain node fs) so `a2a.selfcheck.mjs` runs the
// real code; the default target runner is loaded lazily inside a function so the
// agent graph never becomes a module-init dependency of the bot registry.

import { appendFileSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import type { Observation, ToolDef } from '../tools/types'
import { register } from '../tools/registry'
import { getCurrentAgentSessionId } from '../agent/runContext'
import { sessionBotId } from '../session/store'
import { DEFAULT_BOT_ID, assertSafeBotId, type BotRecord } from './types'
import { botsRootDir, getBot, listBots } from './store'
import { BotDeletingError, assertBotAcceptingRuns } from './lifecycle'

// ── Codes (deterministic; the renderer/pack maps them, never the message) ────

export const E_A2A_INVALID = 'E_A2A_INVALID'
export const E_A2A_TARGET_NOT_FOUND = 'E_A2A_TARGET_NOT_FOUND'
export const E_A2A_CYCLE = 'E_A2A_CYCLE'
export const E_A2A_MAX_HOPS = 'E_A2A_MAX_HOPS'
export const E_A2A_TIMEOUT = 'E_A2A_TIMEOUT'
export const E_A2A_CANCELLED = 'E_A2A_CANCELLED'
export const E_A2A_TARGET_FAILED = 'E_A2A_TARGET_FAILED'
/** Re-exported so a refused A2A call reports the same code the cascade uses. */
export const E_A2A_TARGET_DELETING = 'E_BOT_DELETING'

// ── Bounds ──────────────────────────────────────────────────────────────────

/** Default delegation depth: A→B→C→D is 4 turns; the 5th is refused. */
export const MAX_A2A_HOPS = 4
/** Hard ceiling for a caller-supplied `maxHops` (a bigger number is a bug). */
export const A2A_MAX_HOPS_CAP = 8
export const A2A_DEFAULT_TIMEOUT_MS = 120_000
/** How long an aborted target run may still occupy its bot's queue slot. */
export const A2A_ABORT_SETTLE_MS = 5_000
export const A2A_MIN_TIMEOUT_MS = 1_000
export const A2A_MAX_TIMEOUT_MS = 600_000
export const A2A_MESSAGE_MAX_CHARS = 32_768
export const A2A_TRACE_SUMMARY_MAX_CHARS = 400
/** Peer card bound: a soul can be 32 KiB, a peer card is one line. */
export const A2A_SOUL_SUMMARY_MAX_CHARS = 240

export const A2A_TRACES_FILE_NAME = 'a2a-traces.jsonl'
const TRACE_FILE_MAX_BYTES = 1024 * 1024
const TRACE_KEEP_ROWS = 2_000

/**
 * The validator for every A2A id that is NOT a registry row: the caller id and
 * the entries of a hop chain. Still fail-closed (no path separator, no `..`,
 * bounded); a TARGET bot keeps the stricter `assertSafeBotId`.
 */
export function assertSafeA2aId(id: string): string {
  const value = String(id ?? '')
  if (value.length === 0) throw new Error('a2a id must not be empty')
  if (value.length > 80) throw new Error(`a2a id is longer than 80 characters: ${JSON.stringify(id)}`)
  if (!/^[A-Za-z0-9_:-]+$/.test(value)) {
    throw new Error(`a2a id must match /^[A-Za-z0-9_:-]+$/ : ${JSON.stringify(id)}`)
  }
  if (value === '.' || value === '..' || value.includes('..')) {
    throw new Error(`a2a id must not contain ".." : ${JSON.stringify(id)}`)
  }
  return value
}

/** The id a bot's A2A turns run under. One per target bot, never per caller. */
export function a2aSessionId(targetBotId: string): string {
  return `a2a_${assertSafeA2aId(String(targetBotId ?? ''))}`
}

export function a2aTracesPath(dataRoot: string): string {
  return join(botsRootDir(dataRoot), A2A_TRACES_FILE_NAME)
}

// ── Peer discovery ───────────────────────────────────────────────────────────

export interface A2aPeer {
  id: string
  name: string
  avatar?: string
  soulSummary: string
}

/** Secret-shaped runs in user-authored text (a soul is free text). */
const SECRET_LIKE = /\b(sk-[A-Za-z0-9_-]{8,}|gh[pousr]_[A-Za-z0-9]{8,}|xox[baprs]-[A-Za-z0-9-]{8,}|Bearer\s+[A-Za-z0-9._-]{8,})\b/gi

/** One line, bounded, secret-shaped tokens redacted. Never the raw soul. */
export function summarizeSoul(soul: string | undefined): string {
  const text = String(soul ?? '')
    .replace(SECRET_LIKE, '[redacted]')
    .replace(/\s+/g, ' ')
    .trim()
  if (text.length <= A2A_SOUL_SUMMARY_MAX_CHARS) return text
  return `${text.slice(0, A2A_SOUL_SUMMARY_MAX_CHARS - 1)}…`
}

/** One line, bounded, secret-shaped tokens redacted. Undefined for empty text. */
export function summarizeRequest(text: string): string | undefined {
  const flat = String(text ?? '')
    .replace(SECRET_LIKE, '[redacted]')
    .replace(/\s+/g, ' ')
    .trim()
  if (flat.length === 0) return undefined
  if (flat.length <= A2A_TRACE_SUMMARY_MAX_CHARS) return flat
  return `${flat.slice(0, A2A_TRACE_SUMMARY_MAX_CHARS - 1)}…`
}

/**
 * Peers a bot may address. Shape-driven on purpose: exactly `{id,name,avatar,
 * soulSummary}` leaves this function, so `defaultModel`, the full `soul` and any
 * future secret-bearing field on `BotRecord` cannot leak by being copied.
 */
export function listPeerBots(dataRoot: string, callerBotId?: string): A2aPeer[] {
  const caller = callerBotId === undefined ? undefined : assertSafeBotId(callerBotId)
  const out: A2aPeer[] = []
  for (const bot of listBots(dataRoot)) {
    if (bot.id === caller) continue
    const peer: A2aPeer = { id: bot.id, name: bot.name, soulSummary: summarizeSoul(bot.soul) }
    if (bot.avatar) peer.avatar = bot.avatar
    out.push(peer)
  }
  return out
}

// ── Mentions (`@bot` in a single chat) ────────────────────────────────────────

const MENTION_SOURCE_CHARS = /[.*+?^${}()|[\]\\]/g
function escapeRe(value: string): string {
  return value.replace(MENTION_SOURCE_CHARS, '\\$&')
}

/**
 * Resolve `@botId` / `@botName` against `bots`, in TEXTUAL order, de-duplicated,
 * case-insensitive and bounded on both sides by a non-word character. Mentions
 * are matched by id first and name second; a name may contain spaces.
 *
 * The left boundary is ASCII-only (`[A-Za-z0-9_.+-]`, i.e. an email local part):
 * `user@Alpha.com` / `foo.bar@Alpha` are addressed mail, not mentions. It is NOT
 * `\p{L}`, because CJK text legitimately runs into a mention with no space
 * (`请问@Alpha`), and that must still delegate.
 *
 * `excludeBotId` is how a bot's own mention never becomes a self-delegation.
 */
export function parseBotMentions(
  text: unknown,
  bots: readonly Pick<BotRecord, 'id' | 'name'>[],
  excludeBotId?: string,
): string[] {
  const source = typeof text === 'string' ? text : ''
  if (source === '' || bots.length === 0) return []
  const hits: { at: number; id: string }[] = []
  for (const bot of bots) {
    if (!bot || typeof bot.id !== 'string') continue
    if (excludeBotId !== undefined && bot.id === excludeBotId) continue
    const keys = [bot.id, typeof bot.name === 'string' ? bot.name.trim() : '']
    let best = -1
    for (const key of keys) {
      if (key === '') continue
      const re = new RegExp(`(?<![\\w.+-])@${escapeRe(key)}(?![\\p{L}\\p{N}_-])`, 'giu')
      const m = re.exec(source)
      if (m && (best === -1 || m.index < best)) best = m.index
    }
    if (best >= 0) hits.push({ at: best, id: bot.id })
  }
  hits.sort((a, b) => a.at - b.at)
  const seen = new Set<string>()
  const out: string[] = []
  for (const hit of hits) {
    if (seen.has(hit.id)) continue
    seen.add(hit.id)
    out.push(hit.id)
  }
  return out
}

// ── Traces ───────────────────────────────────────────────────────────────────

export type A2aTraceStatus =
  | 'ok'
  | 'failed'
  | 'timeout'
  | 'cancelled'
  | 'cycle'
  | 'max-hops'
  | 'not-found'
  | 'deleting'

export interface A2aTrace {
  id: string
  callerBotId: string
  targetBotId: string
  parentSessionId?: string
  /** How many bots already had a turn before this call (0 = direct call). */
  hopDepth: number
  status: A2aTraceStatus
  summary: string
  /** Bounded, redacted prompt of the ask; absent on legacy traces. */
  requestSummary?: string
  durationMs: number
  createdAt: number
}

/** What a transcript row keeps: the joins, none of the prose. */
export type A2aTraceRef = Pick<A2aTrace, 'id' | 'callerBotId' | 'targetBotId' | 'hopDepth' | 'status'>

export function traceRef(trace: A2aTrace): A2aTraceRef {
  return {
    id: trace.id,
    callerBotId: trace.callerBotId,
    targetBotId: trace.targetBotId,
    hopDepth: trace.hopDepth,
    status: trace.status,
  }
}

/**
 * Render an A2A delegation chain once per hop. `chain` ends with the caller of
 * the CURRENT hop on a nested call, so appending `callerBotId` unconditionally
 * printed the same bot twice (`botA -> botB -> botB -> botA`).
 */
export function formatA2aErrorChain(
  chain: readonly string[],
  callerBotId: string,
  targetBotId: string,
): string {
  const parts = [...chain]
  if (parts[parts.length - 1] !== callerBotId) parts.push(callerBotId)
  parts.push(targetBotId)
  return parts.join(' -> ')
}

/** Keep the jsonl bounded: over 1 MiB, rewrite the last 2000 rows in place. */
function compactIfHuge(file: string): void {
  try {
    if (statSync(file).size <= TRACE_FILE_MAX_BYTES) return
    const rows = readFileSync(file, 'utf-8').split('\n').filter((l) => l.trim() !== '')
    writeFileSync(file, `${rows.slice(-TRACE_KEEP_ROWS).join('\n')}\n`, { encoding: 'utf-8', mode: 0o600 })
  } catch {
    /* compaction is housekeeping — never fail the A2A call over it */
  }
}

export function appendA2aTrace(dataRoot: string, trace: A2aTrace): void {
  const file = a2aTracesPath(dataRoot)
  try {
    mkdirSync(botsRootDir(dataRoot), { recursive: true })
    compactIfHuge(file)
    appendFileSync(file, `${JSON.stringify(trace)}\n`, { encoding: 'utf-8', mode: 0o600 })
  } catch (error) {
    // The turn already happened; losing its trace line must not fail the caller.
    console.error('[a2a] failed to append trace:', error instanceof Error ? error.message : error)
  }
}

/** Newest-last. Unparsable lines are skipped (a torn append is not a crash). */
export function readA2aTraces(
  dataRoot: string,
  opts: { limit?: number; botId?: string; parentSessionId?: string } = {},
): A2aTrace[] {
  const limit = Math.max(1, Math.min(opts.limit ?? 200, TRACE_KEEP_ROWS))
  let text = ''
  try {
    text = readFileSync(a2aTracesPath(dataRoot), 'utf-8')
  } catch {
    return []
  }
  const rows: A2aTrace[] = []
  for (const line of text.split('\n')) {
    if (line.trim() === '') continue
    try {
      const parsed = JSON.parse(line) as A2aTrace
      if (!parsed || typeof parsed.id !== 'string') continue
      if (opts.botId && parsed.callerBotId !== opts.botId && parsed.targetBotId !== opts.botId) continue
      if (opts.parentSessionId && parsed.parentSessionId !== opts.parentSessionId) continue
      rows.push(parsed)
    } catch {
      /* skip a torn line */
    }
  }
  return rows.slice(-limit)
}

// ── The bus ─────────────────────────────────────────────────────────────────

export interface A2aRunRequest {
  dataRoot: string
  callerBotId: string
  /** Target bot — the run must execute with this botId. */
  botId: string
  /** Isolated A2A session of the TARGET bot (`a2aSessionId`). */
  sessionId: string
  message: string
  /** Bots that already had a turn, in order, EXCLUDING the caller of this hop. */
  hopChain: string[]
  parentSessionId?: string
  signal: AbortSignal
}

export interface A2aRunReply {
  ok?: boolean
  text?: string
  message?: string
}

export type A2aRunTargetFn = (req: A2aRunRequest) => Promise<A2aRunReply | string>

export interface InvokeA2aOpts {
  dataRoot: string
  callerBotId: string
  targetBotId: string
  message: string
  parentSessionId?: string
  hopChain?: readonly string[]
  maxHops?: number
  timeoutMs?: number
  signal?: AbortSignal
  /** Test / pack seam. Omitted ⇒ the real host run of the target bot. */
  runTargetFn?: A2aRunTargetFn
}

export type A2aInvokeResult =
  | { ok: true; reply: string; targetBotId: string; trace: A2aTrace }
  | { ok: false; code: string; message: string; targetBotId: string; trace?: A2aTrace }

/** Pack slug reported to the approval gate for A2A-started runs (audit caller). */
export const A2A_CALLER_SLUG = 'a2a'

/**
 * Run-scoped hop chain, keyed by the A2A session of the TARGET bot. `a2a_send`
 * reads it so a bot invoked over A2A passes the chain on instead of starting a
 * fresh one — that is what makes A→B→A a cycle at runtime, not only in tests.
 */
const hopChains = new Map<string, string[]>()
/**
 * Root chat session that started the A2A cascade, keyed by the child A2A session.
 * A nested `a2a.send` (B -> C inside A -> B's `a2a_<B>` session) reads this map so
 * every hop of the relay carries the ORIGINATING chat's `parentSessionId`.
 */
const rootParentSessions = new Map<string, string>()
const targetQueues = new Map<string, Promise<void>>()

export function a2aHopChainForSession(sessionId: string): string[] {
  return hopChains.get(sessionId) ?? []
}

/** Root chat session for an A2A child session (itself when called directly). */
export function resolveA2aParentSessionId(sessionId: string): string {
  return rootParentSessions.get(sessionId) ?? sessionId
}

/** Test seam: forget every run-scoped chain. */
export function resetA2aState(): void {
  hopChains.clear()
  rootParentSessions.clear()
}

/**
 * The real target runner: a normal host run of the target bot, in that bot's own
 * A2A session (`botId` drives memory, skills, model and soul resolution).
 *
 * `ponytail:` one fixed session per target bot (`a2a_<bot>`), not one per caller
 * pair — bot count bounds the sessions, and the target's A2A history stays one
 * conversation. Upgrade path: per-caller sessions if cross-talk ever matters.
 */
export async function defaultA2aRunTarget(req: A2aRunRequest): Promise<A2aRunReply> {
  const { runAgentGoal } = await import('../agent/runAgentGoal')
  const { runRegistry } = await import('../agent/runRegistry')
  const { getBot } = await import('./store')
  // The signal must reach the RUN, not just this promise: a timeout that only
  // stopped waiting would leave the target bot writing transcripts forever.
  const onAbort = (): void => {
    runRegistry.abortRun(req.sessionId)
  }
  if (req.signal.aborted) return { ok: false, message: 'cancelled' }
  req.signal.addEventListener('abort', onAbort, { once: true })
  try {
    // Best-effort lookup for diagnostic framing; missing bots don't fail the run.
    let callerBotName: string | undefined
    let targetBotName: string | undefined
    try {
      const caller = getBot(req.dataRoot, req.callerBotId)
      if (caller) callerBotName = caller.name
    } catch {}
    try {
      const target = getBot(req.dataRoot, req.botId)
      if (target) targetBotName = target.name
    } catch {}
    const framedGoal = `【A2A 代理：${callerBotName ?? req.callerBotId} → ${targetBotName ?? req.botId}】\n${req.message}`
    console.log(`[a2a] delegate: ${req.callerBotId} → ${req.botId}, session=${req.sessionId}`)
    const res = await runAgentGoal({
      sessionId: req.sessionId,
      goal: framedGoal,
      botId: req.botId,
      callerSlug: A2A_CALLER_SLUG,
      permissionMode: { approvals: 'auto' },
    })
    if (!res.ok) return { ok: false, message: res.message ?? 'a2a target run failed' }
    // The reply text lives in the run's events; join only THIS run's deltas.
    // `runId` rides on the success envelope at runtime but is NOT declared on
    // `RunAgentGoalResult` (an earlier lane pins that type as narrower than the
    // inferred value), so it is read here through a narrow cast.
    const liveRunId = (res as { runId?: unknown }).runId
    const runId = typeof liveRunId === 'string' ? liveRunId : undefined
    const text = runRegistry
      .getEvents(req.sessionId)
      .filter((e) => e.kind === 'assistant_text' && (runId === undefined || e.runId === runId))
      .map((e) => String((e as { text?: string }).text ?? ''))
      .join('')
    return { ok: true, text }
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : String(error) }
  } finally {
    req.signal.removeEventListener('abort', onAbort)
  }
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max)
}

function normalizeChain(chain: readonly string[] | undefined): string[] {
  if (!chain) return []
  const out: string[] = []
  for (const id of chain.slice(0, A2A_MAX_HOPS_CAP)) {
    const safe = assertSafeA2aId(String(id))
    if (out[out.length - 1] !== safe) out.push(safe)
  }
  return out
}

function summarizeReply(text: string, fallback: string): string {
  const flat = String(text ?? '').replace(/\s+/g, ' ').trim()
  const body = flat === '' ? fallback : flat
  return body.length <= A2A_TRACE_SUMMARY_MAX_CHARS
    ? body
    : `${body.slice(0, A2A_TRACE_SUMMARY_MAX_CHARS - 1)}…`
}

/** Reject as soon as the signal fires, even if the runner ignores it. */
function abortRace(signal: AbortSignal): Promise<null> {
  return new Promise((resolve) => {
    if (signal.aborted) resolve(null)
    else signal.addEventListener('abort', () => resolve(null), { once: true })
  })
}

/**
 * Invoke one bot turn over A2A. Never throws: every failure is a deterministic
 * `code` plus (for anything that got past id validation) a trace line.
 */
export async function invokeA2a(opts: InvokeA2aOpts): Promise<A2aInvokeResult> {
  const startedAt = Date.now()
  let callerBotId: string
  let targetBotId: string
  let chain: string[]
  try {
    callerBotId = assertSafeA2aId(String(opts?.callerBotId ?? ''))
    targetBotId = assertSafeBotId(String(opts?.targetBotId ?? ''))
    chain = normalizeChain(opts?.hopChain)
  } catch (error) {
    return {
      ok: false,
      code: E_A2A_INVALID,
      targetBotId: String(opts?.targetBotId ?? ''),
      message: error instanceof Error ? error.message : String(error),
    }
  }
  const message = typeof opts.message === 'string' ? opts.message : ''
  const reqSummary = summarizeRequest(message)
  const maxHops = clamp(Math.trunc(opts.maxHops ?? MAX_A2A_HOPS), 1, A2A_MAX_HOPS_CAP)
  const timeoutMs = clamp(Math.trunc(opts.timeoutMs ?? A2A_DEFAULT_TIMEOUT_MS), A2A_MIN_TIMEOUT_MS, A2A_MAX_TIMEOUT_MS)

  const finish = (
    status: A2aTraceStatus,
    code: string,
    text: string,
    reply = '',
  ): A2aInvokeResult => {
    const trace: A2aTrace = {
      id: randomUUID(),
      callerBotId,
      targetBotId,
      ...(opts.parentSessionId ? { parentSessionId: opts.parentSessionId } : {}),
      hopDepth: chain.length,
      status,
      summary: summarizeReply(reply, text),
      ...(reqSummary ? { requestSummary: reqSummary } : {}),
      durationMs: Date.now() - startedAt,
      createdAt: Date.now(),
    }
    appendA2aTrace(opts.dataRoot, trace)
    return status === 'ok'
      ? { ok: true, reply, targetBotId, trace }
      : { ok: false, code, message: text, targetBotId, trace }
  }

  // 1. The target must be a real bot, and must not be mid-deletion.
  if (!getBot(opts.dataRoot, targetBotId)) {
    return finish('not-found', E_A2A_TARGET_NOT_FOUND, `bot "${targetBotId}" does not exist`)
  }
  try {
    assertBotAcceptingRuns(targetBotId)
  } catch (error) {
    if (error instanceof BotDeletingError) {
      return finish('deleting', E_A2A_TARGET_DELETING, error.message)
    }
    throw error
  }

  // 2. Cycles: self-delegation, or a bot that already had a turn.
  if (targetBotId === callerBotId || chain.includes(targetBotId)) {
    return finish(
      'cycle',
      E_A2A_CYCLE,
      `A2A cycle refused: ${formatA2aErrorChain(chain, callerBotId, targetBotId)}`,
    )
  }

  // 3. Depth: the chain already used `maxHops` turns.
  if (chain.length >= maxHops) {
    return finish(
      'max-hops',
      E_A2A_MAX_HOPS,
      `A2A depth limit reached (${maxHops} hops): ${formatA2aErrorChain(chain, callerBotId, targetBotId)}`,
    )
  }

  // 4. One budget per turn, and the caller's abort propagates.
  const ac = new AbortController()
  // Holder, not a `let`: TS narrows a plain local to `null` after the assignments
  // below and then reports the timeout branch as unreachable.
  const until: { stop: 'timeout' | 'cancelled' | null } = { stop: null }
  const onCallerAbort = (): void => {
    until.stop ??= 'cancelled'
    ac.abort()
  }
  if (opts.signal) {
    if (opts.signal.aborted) until.stop = 'cancelled'
    else opts.signal.addEventListener('abort', onCallerAbort, { once: true })
  }
  const timer = setTimeout(() => {
    until.stop ??= 'timeout'
    ac.abort()
  }, timeoutMs)

  // Already cancelled by the caller: do not start the target at all (a run that
  // nobody can observe is pure cost, and its trace would claim work that never
  // should have begun).
  if (until.stop === 'cancelled') {
    clearTimeout(timer)
    opts.signal?.removeEventListener('abort', onCallerAbort)
    return finish('cancelled', E_A2A_CANCELLED, `A2A to "${targetBotId}" was cancelled`)
  }

  const sessionId = a2aSessionId(targetBotId)
  // The chain for the CHILD run: bots that already had a turn, the caller
  // included — unless the caller is already its last entry (a nested call
  // passes the chain and the caller as the same bot; appending it twice would
  // burn two hops per turn).
  const childChain = chain[chain.length - 1] === callerBotId ? [...chain] : [...chain, callerBotId]
  const runTarget = opts.runTargetFn ?? defaultA2aRunTarget
  let reply: A2aRunReply = {}
  let releaseTail!: () => void
  let myTail!: Promise<void>
  try {
    const prevTail = targetQueues.get(targetBotId)
    myTail = new Promise<void>((r) => { releaseTail = r })
    targetQueues.set(targetBotId, myTail)
    // Wait for the previous turn, but do not stay asleep past a cancellation:
    // abortRace() wakes the waiter so the re-check below can return promptly
    // instead of holding the caller until an unrelated run finishes.
    if (prevTail) await Promise.race([prevTail, abortRace(ac.signal)])
    // Queued behind another turn: the caller may have cancelled / the budget may
    // have expired while we waited. Re-check BEFORE touching hopChains or
    // starting a run nobody can observe (that run would cost tokens and write a
    // trace for work that should never have begun).
    let runPromise: Promise<unknown> | null = null
    const effectiveParentSessionId = opts.parentSessionId ?? sessionId
    try {
      if (!ac.signal.aborted) {
        hopChains.set(sessionId, childChain)
        rootParentSessions.set(sessionId, effectiveParentSessionId)
        runPromise = Promise.resolve().then(() =>
          runTarget({
            dataRoot: opts.dataRoot,
            callerBotId,
            botId: targetBotId,
            sessionId,
            message,
            hopChain: childChain,
            ...(opts.parentSessionId ? { parentSessionId: opts.parentSessionId } : {}),
            signal: ac.signal,
          }),
        )
        const raced = await Promise.race([runPromise, abortRace(ac.signal)])
        reply = raced === null ? {} : typeof raced === 'string' ? { ok: true, text: raced } : ((raced ?? {}) as A2aRunReply)
      }
    } catch (error) {
      reply = { ok: false, message: error instanceof Error ? error.message : String(error) }
    } finally {
      clearTimeout(timer)
      opts.signal?.removeEventListener('abort', onCallerAbort)
      if (hopChains.get(sessionId) === childChain) hopChains.delete(sessionId)
      if (rootParentSessions.get(sessionId) === effectiveParentSessionId) rootParentSessions.delete(sessionId)
      // An aborted run may still be executing (runners are cooperative). Do not
      // hand the target's queue slot to the next caller until it has settled, or
      // two target turns would overlap. Bounded: an uncooperative runner cannot
      // wedge the queue forever.
      if (runPromise && ac.signal.aborted) {
        let settleTimer: ReturnType<typeof setTimeout> | undefined
        const boundedSettle = new Promise<void>((resolve) => {
          settleTimer = setTimeout(resolve, A2A_ABORT_SETTLE_MS)
        })
        try {
          await Promise.race([
            runPromise.then(
              () => undefined,
              () => undefined,
            ),
            boundedSettle,
          ])
        } finally {
          if (settleTimer) clearTimeout(settleTimer)
        }
      }
    }
  } finally {
    releaseTail()
    if (targetQueues.get(targetBotId) === myTail) targetQueues.delete(targetBotId)
  }

  if (until.stop === 'timeout') {
    return finish('timeout', E_A2A_TIMEOUT, `A2A to "${targetBotId}" timed out after ${timeoutMs}ms`)
  }
  if (until.stop === 'cancelled') {
    return finish('cancelled', E_A2A_CANCELLED, `A2A to "${targetBotId}" was cancelled`)
  }
  if (reply.ok === false) {
    return finish('failed', E_A2A_TARGET_FAILED, reply.message ?? `bot "${targetBotId}" run failed`)
  }
  return finish('ok', 'OK', '', String(reply.text ?? ''))
}

// ── Single-chat `@bot` delegation ────────────────────────────────────────────

/** Bound on how many peers one chat turn may consult (cost, not safety). */
export const MAX_A2A_MENTIONS_PER_TURN = 2

/** Structured bot mention for A2A routing. */
export interface StructuredBotMention {
  botId: string
  name?: string
}

/** Warning emitted when a structured mention fails validation. */
export interface SingleChatMentionWarning {
  code: 'self' | 'unknown' | 'duplicate' | 'malformed' | 'limit'
  botId?: string
  name?: string
  message: string
}

export interface SingleChatDelegation {
  /** Host-authored block appended to the run's goal (never to the user bubble). */
  note: string
  addressedBotIds: string[]
  traces: A2aTraceRef[]
  warnings?: SingleChatMentionWarning[]
}

/**
 * `@BotB …` in a chat with BotA: ask B first (in B's own context), then hand its
 * answer to A's run as context. A relays; the user stays in ONE chat.
 *
 * Every failure is reported to the model as a line, not thrown: a bot that is
 * gone or busy must not swallow the user's own turn.
 *
 * When `opts.mentions !== undefined`: STRUCTURED MODE IS AUTHORITATIVE — NEVER
 * fall back to `parseBotMentions(opts.text, ...)` so ordinary text containing `@`
 * (including `@BotName` typed without selecting a command token or `user@example.com`)
 * does NOT trigger A2A!
 */
export async function singleChatDelegation(opts: {
  dataRoot: string
  callerBotId: string
  text: string
  parentSessionId?: string
  signal?: AbortSignal
  runTargetFn?: A2aRunTargetFn
  timeoutMs?: number
  mentions?: readonly unknown[]
}): Promise<SingleChatDelegation | null> {
  let bots: BotRecord[]
  try {
    bots = listBots(opts.dataRoot)
  } catch {
    return null
  }

  // STRUCTURED MODE: validate opts.mentions fail-closed
  if (opts.mentions !== undefined) {
    const targets: string[] = []
    const warnings: SingleChatMentionWarning[] = []
    const seen = new Set<string>()

    for (const m of opts.mentions) {
      // malformed check
      if (!m || typeof m !== 'object') {
        warnings.push({ code: 'malformed', message: 'invalid mention format' })
        continue
      }
      const botId = (m as { botId?: unknown }).botId
      const name = (m as { name?: unknown }).name
      if (typeof botId !== 'string' || typeof name !== 'string') {
        warnings.push({ code: 'malformed', message: 'missing botId or name' })
        continue
      }
      const bid = botId.trim()
      const n = name.trim()
      if (bid.length === 0 || n.length === 0) {
        warnings.push({ code: 'malformed', message: 'empty botId or name' })
        continue
      }

      // self-check
      if (bid === opts.callerBotId) {
        warnings.push({ code: 'self', botId: bid, name: n, message: `cannot mention yourself (${bid})` })
        continue
      }

      // unknown check
      const foundBot = bots.find((b) => b.id === bid)
      if (!foundBot) {
        warnings.push({ code: 'unknown', botId: bid, name: n, message: `unknown bot (${bid})` })
        continue
      }

      // duplicate check
      if (seen.has(bid)) {
        warnings.push({ code: 'duplicate', botId: bid, name: n, message: `duplicate target (${bid})` })
        continue
      }

      seen.add(bid)
      targets.push(bid)
    }

    // limit check - drop extras with warning
    if (targets.length > MAX_A2A_MENTIONS_PER_TURN) {
      const excess = targets.length - MAX_A2A_MENTIONS_PER_TURN
      for (let i = 0; i < excess; i++) {
        const id = targets[MAX_A2A_MENTIONS_PER_TURN + i]
        // Find the name for this bot
        const bot = bots.find((b) => b.id === id)
        const name = bot?.name ?? id
        warnings.push({ code: 'limit', botId: id, name, message: `exceeds max mentions per turn (${MAX_A2A_MENTIONS_PER_TURN})` })
      }
      targets.splice(MAX_A2A_MENTIONS_PER_TURN)
    }

    // No valid targets and no warnings -> null
    if (targets.length === 0 && warnings.length === 0) return null

    // No valid targets but has warnings -> return with warnings only (no A2A call)
    if (targets.length === 0 && warnings.length > 0) {
      return { note: '', addressedBotIds: [], traces: [], warnings }
    }

    // Invoke A2A ONCE per unique valid target in order
    const lines: string[] = []
    const traces: A2aTraceRef[] = []
    for (const targetBotId of targets) {
      const name = bots.find((b) => b.id === targetBotId)?.name ?? targetBotId
      const res = await invokeA2a({
        dataRoot: opts.dataRoot,
        callerBotId: opts.callerBotId,
        targetBotId,
        message: opts.text,
        ...(opts.parentSessionId ? { parentSessionId: opts.parentSessionId } : {}),
        ...(opts.signal ? { signal: opts.signal } : {}),
        ...(opts.runTargetFn ? { runTargetFn: opts.runTargetFn } : {}),
        ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
      })
      if (res.trace) traces.push(traceRef(res.trace))
      lines.push(
        res.ok
          ? `[A2A · ${name} (bot ${targetBotId})]\n${res.reply}`
          : `[A2A · ${name} (bot ${targetBotId})] failed: ${res.code} ${res.message}`,
      )
    }
    return {
      note: `--- host: A2A replies from other bots (not the user) ---\n${lines.join('\n\n')}`,
      addressedBotIds: targets,
      traces,
      ...(warnings.length ? { warnings } : {}),
    }
  }

  // LEGACY MODE: parseBotMentions fallback for backwards-compatible callers
  const targets = parseBotMentions(opts.text, bots, opts.callerBotId).slice(0, MAX_A2A_MENTIONS_PER_TURN)
  if (targets.length === 0) return null

  const lines: string[] = []
  const traces: A2aTraceRef[] = []
  for (const targetBotId of targets) {
    const name = bots.find((b) => b.id === targetBotId)?.name ?? targetBotId
    const res = await invokeA2a({
      dataRoot: opts.dataRoot,
      callerBotId: opts.callerBotId,
      targetBotId,
      message: opts.text,
      ...(opts.parentSessionId ? { parentSessionId: opts.parentSessionId } : {}),
      ...(opts.signal ? { signal: opts.signal } : {}),
      ...(opts.runTargetFn ? { runTargetFn: opts.runTargetFn } : {}),
      ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
    })
    if (res.trace) traces.push(traceRef(res.trace))
    lines.push(
      res.ok
        ? `[A2A · ${name} (bot ${targetBotId})]\n${res.reply}`
        : `[A2A · ${name} (bot ${targetBotId})] failed: ${res.code} ${res.message}`,
    )
  }
  return {
    // Host annotation, not user speech: the model must know these words are the
    // PEER's, and that a delegation already happened (do not re-send it).
    note: `--- host: A2A replies from other bots (not the user) ---\n${lines.join('\n\n')}`,
    addressedBotIds: targets,
    traces,
  }
}

// ── Agent tools (`a2a_list_bots`, `a2a_send`) ────────────────────────────────

const SendArgsSchema = z
  .object({
    targetBotId: z.string().min(1).max(64),
    message: z.string().min(1).max(A2A_MESSAGE_MAX_CHARS),
  })
  .strict()

const LIST_BOTS_DESCRIPTION =
  'List the other bots on this machine as peer cards {id, name, avatar?, soulSummary}: who they are and what they are for. soulSummary is a bounded one-line excerpt of their soul, never a secret. Use it before a2a_send when you do not know which peer can help. The caller is excluded.'

const SEND_DESCRIPTION =
  'Ask ANOTHER bot a question and get its answer. The target bot runs in its OWN context — its own memory, skills, model and soul — and this call returns its reply text. Delegation is bounded: max 4 hops, cycles refused (E_A2A_CYCLE), one wall-clock budget per turn (E_A2A_TIMEOUT), and cancelling your run cancels the target. Send a self-contained request: the target does NOT see your conversation. Every attempt is recorded in bots/a2a-traces.jsonl.'

function toolDataRoot(): string {
  return process.env['FATIAO_DATA_ROOT'] ?? ''
}

function callerBotIdForTools(): string {
  const sessionId = getCurrentAgentSessionId()
  if (!sessionId) return DEFAULT_BOT_ID
  try {
    return sessionBotId(sessionId)
  } catch {
    return DEFAULT_BOT_ID
  }
}

const listBotsTool: ToolDef = {
  name: 'a2a.list_bots',
  description: LIST_BOTS_DESCRIPTION,
  schema: z.object({}).strict(),
  fn: (): Observation => {
    const dataRoot = toolDataRoot()
    if (!dataRoot) return { ok: false, message: 'a2a: data root is not available in this seat' }
    try {
      return { ok: true, value: listPeerBots(dataRoot, callerBotIdForTools()) }
    } catch (error) {
      return { ok: false, message: error instanceof Error ? error.message : String(error) }
    }
  },
}

const sendFn = async (args: unknown, ctx?: { signal?: AbortSignal }): Promise<Observation> => {
  const dataRoot = toolDataRoot()
  if (!dataRoot) return { ok: false, message: 'a2a: data root is not available in this seat' }
  const a = args as z.infer<typeof SendArgsSchema>
  const sessionId = getCurrentAgentSessionId() ?? undefined
  // Inside a child A2A session (`a2a_<bot>`), keep the originating chat session
  // as the trace parent so every hop of an A -> B -> C relay links to the same turn.
  const effectiveParentSessionId = sessionId ? resolveA2aParentSessionId(sessionId) : undefined
  const res = await invokeA2a({
    dataRoot,
    callerBotId: callerBotIdForTools(),
    targetBotId: a.targetBotId,
    message: a.message,
    ...(effectiveParentSessionId ? { parentSessionId: effectiveParentSessionId } : {}),
    // A nested call inherits the chain of the run it is inside, so a real
    // A→B→A delegation is refused at runtime, not only in the selfcheck.
    ...(sessionId ? { hopChain: a2aHopChainForSession(sessionId) } : {}),
    ...(ctx?.signal ? { signal: ctx.signal } : {}),
  })
  if (!res.ok) return { ok: false, message: `${res.code}: ${res.message}`, fatiaoCode: res.code }
  return {
    ok: true,
    value: {
      targetBotId: res.targetBotId,
      reply: res.reply,
      traceId: res.trace.id,
      hopDepth: res.trace.hopDepth,
    },
  }
}

const sendTool: ToolDef = {
  name: 'a2a.send',
  description: SEND_DESCRIPTION,
  schema: SendArgsSchema,
  // `ToolDef.fn` is declared `(args) => unknown`; `invokeTool` really passes the
  // run context (with pi's abort signal) as the second argument — same cast the
  // registry itself applies.
  fn: sendFn as unknown as ToolDef['fn'],
}

export const A2A_TOOLS: ToolDef[] = [listBotsTool, sendTool]

/** Registry names (dots). The model sees them as `a2a_list_bots` / `a2a_send`. */
export const A2A_TOOL_NAMES = A2A_TOOLS.map((t) => t.name)

export function createA2aTools(): ToolDef[] {
  return [...A2A_TOOLS]
}

/**
 * Boot registration — same slot as the other static host tool groups
 * (`registerCustomModelTools`). Idempotent: a second call is a no-op, so a
 * re-registering host (tests, hot reload) does not throw.
 */
export function registerA2aTools(): void {
  for (const def of A2A_TOOLS) {
    try {
      register(def)
    } catch {
      /* already registered */
    }
  }
}

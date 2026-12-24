/**
 * Pure A2A turn-trace matching for the chat transcript.
 *
 * Persisted traces (`window.api.a2a.traces({ parentSessionId })`) and live
 * in-flight `a2a.send` / `a2a_send` tool-call rows describe the SAME delegation.
 * This module attaches them to the right assistant turn (time window
 * `[turnStartMs, nextUserTurnMs)` and/or owning tool call), drops completed
 * tool rows once their persisted trace arrives, and keeps ordering stable so a
 * multi-hop relay renders once, in hop order.
 *
 * Plain-node importable: no React, no DOM, no IPC.
 */

export type A2aTurnTraceStatus =
  | 'running'
  | 'ok'
  | 'failed'
  | 'timeout'
  | 'cancelled'
  | 'cycle'
  | 'max-hops'
  | 'not-found'
  | 'deleting'

export interface A2aTurnTrace {
  id: string
  callerBotId: string
  targetBotId: string
  hopDepth: number
  status: A2aTurnTraceStatus | string
  durationMs?: number
  summary?: string
  requestSummary?: string
  createdAt?: number
  parentSessionId?: string
}

/** Structural subset of a chat transcript row used for matching. */
export interface A2aTurnMessage {
  id: string
  role: string
  createdAt: number
  content?: string
  toolName?: string
  toolArgs?: unknown
  toolRunning?: boolean
  toolOk?: boolean
  toolStartedAt?: number
  toolCallId?: string
  durationMs?: number
  toolValue?: unknown
  runId?: string
  turnId?: string
}

export interface MatchA2aTurnTracesOptions {
  /** Active bot of the chat turn — the caller when a live row does not carry one. */
  callerBotId?: string
  /** Wall clock for live elapsed calculations (defaults to Date.now()). */
  now?: number
}

export interface A2aTurnMatch {
  /** assistant message id → ordered hops belonging to that reply. */
  byAssistantId: Map<string, A2aTurnTrace[]>
  /** Live hops for an active turn with no assistant row yet. */
  orphan: A2aTurnTrace[]
}

const A2A_TOOL_NAMES = new Set(['a2a.send', 'a2a_send', 'delegate_task'])

export function isA2aToolName(name: unknown): boolean {
  return typeof name === 'string' && A2A_TOOL_NAMES.has(name)
}

function asRecord(value: unknown): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  if (typeof value === 'object' && value !== null) {
    for (const [k, v] of Object.entries(value)) out[k] = v
  }
  return out
}

/** Non-empty target bot id from a tool invocation, matching main's arg name first. */
export function a2aTargetBotId(args: unknown): string | undefined {
  const rec = asRecord(args)
  for (const key of ['targetBotId', 'botId', 'targetBot', 'bot']) {
    const raw = rec[key]
    if (typeof raw !== 'string') continue
    const value = raw.trim()
    if (value.length > 0) return value.startsWith('@') ? value.slice(1) : value
  }
  return undefined
}

/** Non-empty request text from a tool invocation, preferring main's arg names. */
export function a2aRequestText(args: unknown): string | undefined {
  const rec = asRecord(args)
  for (const key of ['message', 'prompt', 'task', 'question', 'input']) {
    const raw = rec[key]
    if (typeof raw !== 'string') continue
    const value = raw.trim()
    if (value.length > 0) return value
  }
  return undefined
}

/** Unique participant target ids in hop order; falls back to the first caller. */
export function a2aParticipantBotIds(
  traces: readonly A2aTurnTrace[],
  max = 3,
): string[] {
  const limit = Math.max(0, Math.trunc(max))
  if (limit === 0) return []
  const ordered = sortA2aTurnTraces(traces)
  const targets: string[] = []
  for (const trace of ordered) {
    const target = typeof trace.targetBotId === 'string' ? trace.targetBotId.trim() : ''
    if (!target || targets.includes(target)) continue
    targets.push(target)
    if (targets.length >= limit) break
  }
  if (targets.length > 0) return targets
  for (const trace of ordered) {
    const caller = typeof trace.callerBotId === 'string' ? trace.callerBotId.trim() : ''
    if (caller) return [caller]
  }
  return []
}

function codeStatus(text: string): A2aTurnTraceStatus | undefined {
  if (!text) return undefined
  if (/E_A2A_CYCLE\b/.test(text)) return 'cycle'
  if (/E_A2A_MAX_HOPS\b/.test(text)) return 'max-hops'
  if (/E_A2A_TIMEOUT\b/.test(text)) return 'timeout'
  if (/E_A2A_CANCELLED\b/.test(text)) return 'cancelled'
  if (/E_A2A_TARGET_NOT_FOUND\b/.test(text)) return 'not-found'
  if (/E_BOT_DELETING\b/.test(text)) return 'deleting'
  if (/E_A2A_TARGET_FAILED\b/.test(text)) return 'failed'
  return undefined
}

function unwrapA2aResultText(raw: unknown): string | undefined {
  if (raw == null) return undefined
  if (typeof raw === 'object') {
    const rec = raw as Record<string, unknown>
    for (const key of ['reply', 'message', 'error', 'summary']) {
      if (typeof rec[key] === 'string' && rec[key].trim().length > 0) return rec[key].trim()
    }
    return undefined
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim()
    if (!trimmed) return undefined
    if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
      try {
        const parsed = JSON.parse(trimmed)
        const unwrapped = unwrapA2aResultText(parsed)
        if (unwrapped) return unwrapped
      } catch {
        /* keep raw text */
      }
    }
    return trimmed
  }
  return undefined
}

function resultText(message: A2aTurnMessage): string {
  const fromVal = unwrapA2aResultText(message.toolValue)
  if (fromVal) return fromVal
  const fromContent = unwrapA2aResultText(message.content)
  if (fromContent) return fromContent
  const parts: string[] = []
  if (typeof message.content === 'string') parts.push(message.content)
  if (typeof message.toolValue === 'string') parts.push(message.toolValue)
  else if (message.toolValue != null) {
    try {
      parts.push(JSON.stringify(message.toolValue))
    } catch {
      parts.push(String(message.toolValue))
    }
  }
  return parts.join('\n')
}

function boundSummary(text: string): string | undefined {
  const flat = text.replace(/\s+/g, ' ').trim()
  if (!flat) return undefined
  return flat.length <= 240 ? flat : `${flat.slice(0, 239)}…`
}

function liveStatus(message: A2aTurnMessage): A2aTurnTraceStatus {
  if (message.toolRunning === true) return 'running'
  const fromCode = codeStatus(resultText(message))
  if (fromCode) return fromCode
  if (message.toolOk === true) return 'ok'
  if (message.toolOk === false) return 'failed'
  return 'ok'
}

export function sortA2aTurnTraces(traces: readonly A2aTurnTrace[]): A2aTurnTrace[] {
  return [...traces].sort((a, b) => {
    if (a.hopDepth !== b.hopDepth) return a.hopDepth - b.hopDepth
    const at = typeof a.createdAt === 'number' ? a.createdAt : Number.MAX_SAFE_INTEGER
    const bt = typeof b.createdAt === 'number' ? b.createdAt : Number.MAX_SAFE_INTEGER
    if (at !== bt) return at - bt
    return String(a.id).localeCompare(String(b.id))
  })
}

export function totalA2aDurationMs(traces: readonly A2aTurnTrace[]): number | undefined {
  const timed = traces.filter(
    (t) => typeof t.durationMs === 'number' && Number.isFinite(t.durationMs) && t.durationMs >= 0,
  )
  if (timed.length === 0) return undefined
  const withTimes = timed.filter((t) => typeof t.createdAt === 'number' && Number.isFinite(t.createdAt))
  if (withTimes.length === timed.length) {
    let minStart = Infinity
    let maxEnd = 0
    for (const t of withTimes) {
      const start = t.createdAt as number
      const end = start + (t.durationMs as number)
      if (start < minStart) minStart = start
      if (end > maxEnd) maxEnd = end
    }
    const span = maxEnd - minStart
    if (Number.isFinite(span) && span >= 0) return span
  }
  return timed.reduce((sum, t) => sum + (t.durationMs as number), 0)
}

export function overallA2aStatus(
  traces: readonly A2aTurnTrace[],
): 'running' | 'ok' | 'error' {
  if (traces.some((t) => t.status === 'running')) return 'running'
  if (traces.some((t) => t.status !== 'ok')) return 'error'
  return 'ok'
}

/**
 * Human-readable multi-bot preview, e.g. `Coordinator → Researcher, Writer`
 * (parallel) or `Coordinator → Researcher → Writer` (relay).
 */
export function a2aTracePreview(
  traces: readonly A2aTurnTrace[],
  resolveName: (botId: string) => string,
): string {
  if (traces.length === 0) return ''
  const ordered: string[] = []
  const targetsByCaller = new Map<string, string[]>()
  const allTargets = new Set<string>()
  const remember = (id: string): void => {
    if (!ordered.includes(id)) ordered.push(id)
  }
  for (const trace of sortA2aTurnTraces(traces)) {
    const caller = trace.callerBotId
    const target = trace.targetBotId
    remember(caller)
    remember(target)
    allTargets.add(target)
    const list = targetsByCaller.get(caller) ?? []
    if (!list.includes(target)) list.push(target)
    targetsByCaller.set(caller, list)
  }
  const roots = ordered.filter((id) => !allTargets.has(id))
  const startRoots = roots.length > 0 ? roots : [ordered[0]]
  const render = (id: string, seen: Set<string>): string => {
    const label = resolveName(id) || id
    const children = targetsByCaller.get(id) ?? []
    if (children.length === 0) return label
    const parts = children.map((child) => {
      if (seen.has(child)) return resolveName(child) || child
      return render(child, new Set([...seen, child]))
    })
    return `${label} → ${parts.join(', ')}`
  }
  return startRoots.map((root) => render(root, new Set([root]))).join(' · ')
}

interface TurnBucket {
  index: number
  startMs: number
  endMs: number
  assistants: A2aTurnMessage[]
  tools: A2aTurnMessage[]
}

function buildTurns(messages: readonly A2aTurnMessage[]): {
  turns: TurnBucket[]
  turnOfTool: Map<string, number>
} {
  const turns: TurnBucket[] = []
  const turnOfTool = new Map<string, number>()
  let current: TurnBucket | null = null
  for (const msg of messages) {
    const ts = typeof msg.createdAt === 'number' && Number.isFinite(msg.createdAt) ? msg.createdAt : 0
    if (msg.role === 'user') {
      if (current) current.endMs = ts
      current = { index: turns.length, startMs: ts, endMs: Number.POSITIVE_INFINITY, assistants: [], tools: [] }
      turns.push(current)
      continue
    }
    if (msg.role !== 'assistant' && msg.role !== 'tool-call') continue
    if (!current) {
      current = { index: turns.length, startMs: ts, endMs: Number.POSITIVE_INFINITY, assistants: [], tools: [] }
      turns.push(current)
    }
    if (msg.role === 'assistant') current.assistants.push(msg)
    else {
      current.tools.push(msg)
      turnOfTool.set(msg.id, current.index)
    }
  }
  return { turns, turnOfTool }
}

function findTurnByTime(turns: readonly TurnBucket[], ts: number): TurnBucket | undefined {
  if (turns.length === 0) return undefined
  for (const turn of turns) {
    if (ts >= turn.startMs && ts < turn.endMs) return turn
  }
  // Created just before the first user boundary (or lacking a timestamp): use the
  // nearest earlier turn, else the first one.
  let candidate: TurnBucket | undefined
  for (const turn of turns) {
    if (turn.startMs <= ts) candidate = turn
  }
  return candidate ?? turns[0]
}

function pickAssistant(turn: TurnBucket | undefined, tool?: A2aTurnMessage): A2aTurnMessage | undefined {
  if (!turn || turn.assistants.length === 0) return undefined
  if (tool) {
    const sameTurn = turn.assistants.find(
      (a) =>
        (tool.turnId && a.turnId === tool.turnId) ||
        (tool.runId && a.runId === tool.runId),
    )
    if (sameTurn) return sameTurn
  }
  return turn.assistants[turn.assistants.length - 1]
}

/**
 * Attach persisted traces AND live A2A tool rows to their assistant turn.
 * Completed tool rows are deduplicated against persisted traces so a hop never
 * renders twice.
 */
export function matchA2aTurnTraces(
  messages: readonly A2aTurnMessage[],
  traces: readonly A2aTurnTrace[],
  opts: MatchA2aTurnTracesOptions = {},
): A2aTurnMatch {
  const now = opts.now ?? Date.now()
  const { turns, turnOfTool } = buildTurns(messages)
  const byAssistantId = new Map<string, A2aTurnTrace[]>()
  const orphan: A2aTurnTrace[] = []
  const add = (assistantId: string | undefined, trace: A2aTurnTrace): void => {
    if (!assistantId) {
      orphan.push(trace)
      return
    }
    const list = byAssistantId.get(assistantId) ?? []
    if (!list.some((existing) => existing.id === trace.id)) list.push(trace)
    byAssistantId.set(assistantId, list)
  }

  const persistedByTurn = new Map<number, A2aTurnTrace[]>()
  for (const raw of traces) {
    if (!raw || typeof raw.id !== 'string') continue
    const trace: A2aTurnTrace = {
      id: raw.id,
      callerBotId: raw.callerBotId,
      targetBotId: raw.targetBotId,
      hopDepth: typeof raw.hopDepth === 'number' ? raw.hopDepth : 0,
      status: raw.status,
      ...(typeof raw.durationMs === 'number' ? { durationMs: raw.durationMs } : {}),
      ...(typeof raw.summary === 'string' ? { summary: raw.summary } : {}),
      ...(typeof raw.requestSummary === 'string' && raw.requestSummary.trim().length > 0
        ? { requestSummary: raw.requestSummary.trim() }
        : {}),
      ...(typeof raw.createdAt === 'number' ? { createdAt: raw.createdAt } : {}),
      ...(raw.parentSessionId ? { parentSessionId: raw.parentSessionId } : {}),
    }
    const ts = typeof trace.createdAt === 'number' ? trace.createdAt : now
    const turn = findTurnByTime(turns, ts)
    if (turn) {
      const list = persistedByTurn.get(turn.index) ?? []
      list.push(trace)
      persistedByTurn.set(turn.index, list)
    }
    add(pickAssistant(turn)?.id, trace)
  }

  const usedPersisted = new Set<string>()

  for (const tool of messages) {
    if (tool.role !== 'tool-call' || !isA2aToolName(tool.toolName)) continue
    const turn = turns[turnOfTool.get(tool.id) ?? -1]
    const turnPersisted = turn ? (persistedByTurn.get(turn.index) ?? []) : []
    const targetBotId = a2aTargetBotId(tool.toolArgs) ?? ''
    const status = liveStatus(tool)
    let matchedPersisted: A2aTurnTrace | undefined
    if (status !== 'running') {
      matchedPersisted = turnPersisted.find(
        (t) => !usedPersisted.has(t.id) && (targetBotId === '' || t.targetBotId === targetBotId),
      )
      if (matchedPersisted) {
        usedPersisted.add(matchedPersisted.id)
        // Historical persisted traces may lack requestSummary even though the
        // tool row still carries the prompt; backfill it before dropping the echo.
        if (!matchedPersisted.requestSummary) {
          const backfill = boundSummary(a2aRequestText(tool.toolArgs) ?? '')
          if (backfill) matchedPersisted.requestSummary = backfill
        }
        // The persisted trace is already attached for this turn; the completed
        // tool row is its echo, so do not render the same hop a second time.
        continue
      }
    }
    const callerBotId =
      matchedPersisted?.callerBotId ?? opts.callerBotId ?? 'default'
    const startedAt = typeof tool.toolStartedAt === 'number' ? tool.toolStartedAt : undefined
    const durationMs =
      typeof tool.durationMs === 'number' && Number.isFinite(tool.durationMs) && tool.durationMs >= 0
        ? tool.durationMs
        : status === 'running' && startedAt !== undefined && now >= startedAt
          ? now - startedAt
          : undefined
    const liveRequestSummary = boundSummary(a2aRequestText(tool.toolArgs) ?? '')
    const live: A2aTurnTrace = {
      id: `live:${tool.id}`,
      callerBotId,
      targetBotId,
      hopDepth: matchedPersisted?.hopDepth ?? 0,
      status,
      ...(durationMs !== undefined ? { durationMs } : {}),
      ...(liveRequestSummary ? { requestSummary: liveRequestSummary } : {}),
      ...(boundSummary(resultText(tool)) ? { summary: boundSummary(resultText(tool)) } : {}),
      createdAt: typeof tool.createdAt === 'number' ? tool.createdAt : now,
    }
    add(pickAssistant(turn, tool)?.id, live)
  }

  for (const [id, list] of byAssistantId) byAssistantId.set(id, sortA2aTurnTraces(list))
  return { byAssistantId, orphan: sortA2aTurnTraces(orphan) }
}

import type { Message as ChatMessage } from '../types/session'

/** A thinking step in the rail. */
export interface TurnProcessStepThinking {
  kind: 'thinking'
  id: string
  text: string
  durationMs?: number
  /** U5 — wall-clock start of this thinking block (`thinkingStartedAt ?? createdAt`),
   * so the live rail timer can date itself from the actual first step instead of
   * resetting to 0 on every mount/handoff. */
  startedAt?: number
  streaming?: boolean
}

/** A tool-call step in the rail. */
export interface TurnProcessStepTool {
  kind: 'tool'
  message: ChatMessage
}

export type TurnProcessStep = TurnProcessStepThinking | TurnProcessStepTool

/** One logical turn segment with multiple steps. */
export interface TurnProcessGroup {
  key: string
  /** #318 — stable identity for UI state across the trailing→attached handoff.
   * `key` is built from the segment's CURRENT message ids, so it changes when the
   * first assistant token lands; this one is derived from the turn identity of
   * the segment's first row (or that row's id for legacy id-less rows). */
  turnKey: string
  steps: TurnProcessStep[]
  stepCount: number
  failedCount: number
  totalDurationMs?: number
  isActive: boolean
  postToolWaiting: boolean
}

export type WaitPhase = 'pre-first-token' | 'post-tool' | null

/** Dedupe artifact ids: first-occurrence order kept, blank entries dropped. */
function dedupeArtifactIds(ids: readonly (string | null | undefined)[]): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  for (const raw of ids) {
    if (typeof raw !== 'string') continue
    const id = raw.trim()
    if (!id || seen.has(id)) continue
    seen.add(id)
    out.push(id)
  }
  return out
}

/** Build turn process layout from display messages. Pure deterministic grouping. */
export function buildTurnProcessLayout(
  displayMessages: ChatMessage[],
  isRunningFlag: boolean,
): {
  railByAssistantId: Map<string, TurnProcessGroup>
  suppressOwnThinkingIds: Set<string>
  trailingActiveRail: TurnProcessGroup | null
  consumedMessageIds: Set<string>
  hoistedArtifactIdsByAssistantId: Map<string, string[]>
  trailingArtifactIds: string[]
} {
  const railByAssistantId = new Map<string, TurnProcessGroup>()
  const suppressOwnThinkingIds = new Set<string>()
  const consumedMessageIds = new Set<string>()
  let trailingActiveRail: TurnProcessGroup | null = null
  const hoistedArtifactIdsByAssistantId = new Map<string, string[]>()
  const trailingArtifactIds: string[] = []

  // Partition into chunks between user/system boundaries. `trailingBoundary`
  // records that the list ENDS on such a boundary — a trailing user/system row
  // means the last chunk is not the live turn any more.
  const chunks: ChatMessage[][] = []
  let currentChunk: ChatMessage[] = []
  let trailingBoundary = false

  for (const msg of displayMessages) {
    if (msg.role === 'user' || msg.role === 'system') {
      if (currentChunk.length > 0) {
        chunks.push(currentChunk)
        currentChunk = []
      }
      trailingBoundary = true
    } else {
      currentChunk.push(msg)
      trailingBoundary = false
    }
  }
  if (currentChunk.length > 0) {
    chunks.push(currentChunk)
  }

  // U5 — chronological sub-segmentation. Within a chunk, a non-empty assistant
  // message is a MILESTONE: it closes the current sub-segment (it is that
  // sub-segment's last row, so the rail holding the work that led to it renders
  // directly ABOVE that bubble) and everything after it starts a fresh
  // sub-segment. The previous model kept ONE rail per user turn and therefore
  // floated every intermediate narration above every tool step, inverting the
  // chronology of a multi-stage turn. A single-answer turn is unaffected: its
  // only non-empty assistant is the last row, so it stays one sub-segment.
  const segments: ChatMessage[][] = []
  for (const chunk of chunks) {
    let sub: ChatMessage[] = []
    for (const msg of chunk) {
      sub.push(msg)
      const isMilestone =
        msg.role === 'assistant' &&
        typeof msg.content === 'string' &&
        msg.content.trim().length > 0
      if (isMilestone) {
        segments.push(sub)
        sub = []
      }
    }
    if (sub.length > 0) segments.push(sub)
  }

  for (let segIdx = 0; segIdx < segments.length; segIdx++) {
    const segment = segments[segIdx]
    if (segment.length === 0) continue

    // U5 — only the LAST sub-segment of the LAST chunk (with nothing — least of
    // all a user turn — following it) may be the live/active one.
    const isLastSegment = segIdx === segments.length - 1 && !trailingBoundary

    // Check if this segment has any tool-call rows
    const hasToolCall = segment.some((m) => m.role === 'tool-call')

    // Single-step clean rule: zero tool-call rows → NO wrapper
    if (!hasToolCall) {
      continue
    }

    // Multi-step rail rule: build chronological steps
    const steps: TurnProcessStep[] = []
    const assistantRows: ChatMessage[] = []
    const toolRows: ChatMessage[] = []

    for (const msg of segment) {
      if (msg.role === 'assistant') {
        assistantRows.push(msg)
      } else if (msg.role === 'tool-call') {
        toolRows.push(msg)
      }
    }

    // Compute before building steps
    const lastAssistant = assistantRows.length > 0 ? assistantRows[assistantRows.length - 1] : null

    // Build steps chronologically: single pass over segment
    let suppressOwnThinkingIdsForThisSegment: Set<string> | undefined
    for (const msg of segment) {
      if (msg.role === 'assistant') {
        // If non-empty thinking, push { kind: 'thinking', streaming flag }
        if (typeof msg.thinking === 'string' && msg.thinking.length > 0) {
          const streaming = msg === lastAssistant && isRunningFlag && isLastSegment && !msg.durationMs && !(typeof msg.content === 'string' && msg.content.trim().length > 0)
          steps.push({
            kind: 'thinking',
            id: msg.id,
            text: msg.thinking,
            durationMs: msg.thinkingDurationMs,
            startedAt: msg.thinkingStartedAt ?? msg.createdAt,
            streaming,
          })
          // Track IDs to suppress own thinking on final assistant (and non-empty intermediate assistants with thinking)
          if (msg === lastAssistant || (typeof msg.content === 'string' && msg.content.trim().length > 0)) {
            if (!suppressOwnThinkingIdsForThisSegment) suppressOwnThinkingIdsForThisSegment = new Set()
            suppressOwnThinkingIdsForThisSegment.add(msg.id)
          }
        }
      } else if (msg.role === 'tool-call') {
        steps.push({
          kind: 'tool',
          message: msg,
        })
      }
    }

    // Add suppress IDs from this segment
    if (suppressOwnThinkingIdsForThisSegment) {
      for (const id of suppressOwnThinkingIdsForThisSegment) {
        suppressOwnThinkingIds.add(id)
      }
    }

    if (steps.length === 0) continue

    // Compute stats
    const stepCount = steps.length
    const failedCount = steps.filter((s) => s.kind === 'tool' && s.message.toolOk === false).length

    // U5 — duration must reflect the real elapsed wall clock, not just the few
    // steps that carry an explicit durationMs. The old model summed durations
    // whenever ANY step had one, so a 4m 38s multi-minute run whose rehydrated
    // tool rows had no duration rendered as 8.8s. Compute both measures and keep
    // the larger: `stepSumMs` (sum of measured step durations) and `spanMs`
    // (earliest start → latest end across every row in the sub-segment).
    const durations: number[] = []
    for (const step of steps) {
      const d = step.kind === 'thinking' ? step.durationMs : step.message.durationMs
      if (d != null && Number.isFinite(d) && d > 0) durations.push(d)
    }
    const stepSumMs: number | undefined =
      durations.length > 0 ? durations.reduce((a, b) => a + b, 0) : undefined

    const starts: number[] = []
    const ends: number[] = []
    const isFiniteTs = (v: unknown): v is number =>
      typeof v === 'number' && Number.isFinite(v) && v > 0
    for (const m of segment) {
      if (isFiniteTs(m.createdAt)) {
        starts.push(m.createdAt)
        // Rehydrated assistant rows are stamped when the message COMPLETED, a
        // live assistant row when its bubble started streaming — either way it
        // is a legitimate end of the work that precedes it.
        ends.push(m.createdAt)
      }
      if (isFiniteTs(m.thinkingStartedAt)) {
        starts.push(m.thinkingStartedAt)
        if (isFiniteTs(m.thinkingDurationMs)) {
          ends.push(m.thinkingStartedAt + m.thinkingDurationMs)
        }
      }
      if (m.role === 'tool-call' && isFiniteTs(m.createdAt)) {
        const toolMs = isFiniteTs(m.durationMs) ? m.durationMs : 0
        ends.push(m.createdAt + toolMs)
      }
    }
    const minStart = starts.length > 0 ? Math.min(...starts) : undefined
    const maxEnd = ends.length > 0 ? Math.max(...ends) : undefined
    const spanMs = minStart != null && maxEnd != null && maxEnd > minStart ? maxEnd - minStart : undefined

    let totalDurationMs: number | undefined
    if (spanMs != null && stepSumMs != null) {
      totalDurationMs = Math.max(spanMs, stepSumMs)
    } else {
      totalDurationMs = spanMs ?? stepSumMs
    }
    if (totalDurationMs != null) totalDurationMs = Math.max(0, totalDurationMs)

    // Determine isActive: isRunning AND last segment AND (any tool running OR final assistant no duration OR tool-only awaiting synthesis)
    const hasRunningTool = toolRows.some((t) => t.toolRunning === true)
    const finalAssistant = assistantRows[assistantRows.length - 1]
    const finalStreaming = finalAssistant ? !finalAssistant.durationMs : false
    const isActive = isRunningFlag && isLastSegment && (hasRunningTool || finalStreaming || (assistantRows.length === 0 && toolRows.length > 0))

    // Determine postToolWaiting: true ONLY when isActive && !hasRunningTool && lastStepIsFinishedTool && !finalHasContent
    const lastStepIsFinishedTool = steps.length > 0 && steps[steps.length - 1]?.kind === 'tool' && !toolRows.some((t) => t.toolRunning === true)
    const finalHasContent = finalAssistant && typeof finalAssistant.content === 'string' && finalAssistant.content.trim().length > 0
    const postToolWaiting = isActive && !hasRunningTool && lastStepIsFinishedTool && !finalHasContent

    const firstMsg = segment[0]
    // U5 — `turnKey` must be BOTH stable across the trailing-active → attached
    // handoff (the first row of the sub-segment does not change when the answer
    // lands at its end) AND unique per sub-segment of the same producer turn
    // (several sub-segments share one `runId:turnId`). Adding the first row's id
    // to the turn identity satisfies both: the trailing rail for `[tool1]` and
    // the attached rail for `[tool1, a1]` share it, while two sub-segments that
    // start on different rows never collide in `railUiMemory`.
    const turnKey = firstMsg
      ? firstMsg.turnId
        ? `${firstMsg.runId ?? ''}:${firstMsg.turnId}:${firstMsg.id}`
        : firstMsg.id ?? segment.map((m) => m.id).join('|')
      : segment.map((m) => m.id).join('|')
    const group: TurnProcessGroup = {
      key: segment.map((m) => m.id).join('|'),
      turnKey,
      steps,
      stepCount,
      failedCount,
      totalDurationMs,
      isActive,
      postToolWaiting,
    }

    // Populate consumedMessageIds when rail renders (assistantRows.length > 0 || isActive)
    if (assistantRows.length > 0 || isActive) {
      // Intermediate assistant rows with empty trimmed content are consumed by the
      // rail, but their artifact cards must survive the consumption: hoist their
      // artifactIds onto the segment's final assistant (or trailing rail).
      const intermediateEmptyIds = new Set<string>()
      for (let i = 0; i < assistantRows.length - 1; i++) {
        const assistant = assistantRows[i]
        if (typeof assistant.content === 'string' && assistant.content.trim().length === 0) {
          intermediateEmptyIds.add(assistant.id)
        }
      }
      const consumedInSegment: ChatMessage[] = []
      // Add every tool.id in toolRows and every consumed intermediate assistant in
      // chronological segment order so artifact collection preserves order too.
      for (const msg of segment) {
        if (msg.role === 'tool-call' || (msg.role === 'assistant' && intermediateEmptyIds.has(msg.id))) {
          consumedMessageIds.add(msg.id)
          consumedInSegment.push(msg)
        }
      }
      if (assistantRows.length > 0) {
        const collected = dedupeArtifactIds(
          consumedInSegment
            .filter((msg) => msg.role === 'assistant' && intermediateEmptyIds.has(msg.id))
            .flatMap((msg) => msg.artifactIds ?? []),
        )
        if (collected.length > 0 && finalAssistant) {
          hoistedArtifactIdsByAssistantId.set(finalAssistant.id, collected)
        }
      } else if (isActive) {
        const collected = dedupeArtifactIds(
          consumedInSegment.flatMap((msg) => msg.artifactIds ?? []),
        )
        trailingArtifactIds.push(...collected)
      }
    }
    // Attach to final assistant message
    if (assistantRows.length > 0) {
      const finalAssistant = assistantRows[assistantRows.length - 1]
      railByAssistantId.set(finalAssistant.id, group)
    } else if (isActive) {
      // No final answer yet (tools still running) → trailing active rail
      trailingActiveRail = group
    }
  }

  return {
    railByAssistantId,
    suppressOwnThinkingIds,
    trailingActiveRail,
    consumedMessageIds,
    hoistedArtifactIdsByAssistantId,
    trailingArtifactIds: dedupeArtifactIds(trailingArtifactIds),
  }
}

/** Active reader protection: collapse on finish only if user didn't interact. */
export function shouldCollapseRailOnFinish(
  wasActive: boolean,
  isActive: boolean,
  userInteracted: boolean,
): boolean {
  return wasActive && !isActive && !userInteracted
}

/** Derive pre-first-token hint phase. */
export function derivePreFirstTokenHint(showPending: boolean, isRunning: boolean): WaitPhase {
  return showPending && isRunning ? 'pre-first-token' : null
}

/** Derive post-tool waiting phase. */
export function derivePostToolWaitingPhase(group: TurnProcessGroup | null): WaitPhase {
  if (!group) return null
  return group.postToolWaiting ? 'post-tool' : null
}

/** Should show "Preparing response..." before first assistant/tool-call token. */
export function shouldShowPreFirstTokenPending(
  transcript: readonly { role: string }[],
  running: boolean,
): boolean {
  if (!running) return false
  if (transcript.length === 0) return true
  let lastUserIdx = -1
  for (let i = transcript.length - 1; i >= 0; i--) {
    if (transcript[i].role === 'user') {
      lastUserIdx = i
      break
    }
  }
  const tail = lastUserIdx === -1 ? transcript : transcript.slice(lastUserIdx + 1)
  return !tail.some((m) => m.role === 'assistant' || m.role === 'tool-call')
}

/** Format duration compactly: 1.2s / 450ms / 1m 12s. Clamps negative/NaN, rounds total seconds before split to prevent "1m 60s". */
export function formatRailDuration(ms: number | undefined): string {
  if (ms == null || !Number.isFinite(ms)) return ''
  // #318 — clock skew (a start timestamp captured on another monotonic base)
  // renders "-1.2s" without this. 0 stays a clean "0ms".
  ms = Math.max(0, ms)
  const totalSec = Math.round(ms / 1000)
  if (totalSec < 60) {
    const rounded = Math.round((ms / 1000) * 10) / 10
    return rounded < 1 ? `${Math.round(ms)}ms` : `${rounded}s`
  }
  const m = Math.floor(totalSec / 60)
  const r = totalSec % 60
  return `${m}m ${String(r).padStart(2, '0')}s`
}

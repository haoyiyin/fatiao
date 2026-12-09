import type { Message as ChatMessage } from '../types/session'

/** A thinking step in the rail. */
export interface TurnProcessStepThinking {
  kind: 'thinking'
  id: string
  text: string
  durationMs?: number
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

/** Build turn process layout from display messages. Pure deterministic grouping. */
export function buildTurnProcessLayout(
  displayMessages: ChatMessage[],
  isRunningFlag: boolean,
): {
  railByAssistantId: Map<string, TurnProcessGroup>
  suppressOwnThinkingIds: Set<string>
  trailingActiveRail: TurnProcessGroup | null
  consumedMessageIds: Set<string>
} {
  const railByAssistantId = new Map<string, TurnProcessGroup>()
  const suppressOwnThinkingIds = new Set<string>()
  const consumedMessageIds = new Set<string>()
  let trailingActiveRail: TurnProcessGroup | null = null

  // Partition into segments between user/system boundaries
  const segments: ChatMessage[][] = []
  let currentSegment: ChatMessage[] = []

  for (const msg of displayMessages) {
    if (msg.role === 'user' || msg.role === 'system') {
      if (currentSegment.length > 0) {
        segments.push(currentSegment)
        currentSegment = []
      }
    } else {
      currentSegment.push(msg)
    }
  }
  if (currentSegment.length > 0) {
    segments.push(currentSegment)
  }

  for (const segment of segments) {
    if (segment.length === 0) continue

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
    const isLastSegment = segment === segments[segments.length - 1]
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

    // Duration: sum of available thinking/tool durationMs, or elapsed span
    let totalDurationMs: number | undefined
    const durations: number[] = []
    for (const step of steps) {
      if (step.kind === 'thinking' && step.durationMs != null) {
        durations.push(step.durationMs)
      } else if (step.kind === 'tool' && step.message.durationMs != null) {
        durations.push(step.message.durationMs)
      }
    }
    if (durations.length > 0) {
      totalDurationMs = durations.reduce((a, b) => a + b, 0)
    } else if (steps.length > 0 && assistantRows.length > 0) {
      const firstCreatedAt =
        steps[0].kind === 'thinking'
          ? assistantRows[0]?.createdAt ?? 0
          : steps[0].message.createdAt ?? 0
      const lastCreatedAt = assistantRows[assistantRows.length - 1].createdAt ?? 0
      if (lastCreatedAt > firstCreatedAt) {
        totalDurationMs = lastCreatedAt - firstCreatedAt
      }
    }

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
    const turnKey =
      firstMsg && firstMsg.turnId
        ? `${firstMsg.runId ?? ''}:${firstMsg.turnId}`
        : firstMsg?.id ?? segment.map((m) => m.id).join('|')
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
      // Add every tool.id in toolRows to consumedMessageIds
      for (const tool of toolRows) {
        consumedMessageIds.add(tool.id)
      }
      // For each intermediate assistant (i < assistantRows.length - 1), if trimmed content === '', add to consumedMessageIds
      for (let i = 0; i < assistantRows.length - 1; i++) {
        const assistant = assistantRows[i]
        if (typeof assistant.content === 'string' && assistant.content.trim().length === 0) {
          consumedMessageIds.add(assistant.id)
        }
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

  return { railByAssistantId, suppressOwnThinkingIds, trailingActiveRail, consumedMessageIds }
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

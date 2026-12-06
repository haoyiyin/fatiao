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
  isRunning: boolean,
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

    // #293: track IDs to consume (tool-calls + empty intermediate assistants)
    for (const tool of toolRows) {
      consumedMessageIds.add(tool.id)
    }
    for (let i = 0; i < assistantRows.length - 1; i++) {
      const assistant = assistantRows[i]
      const trimmedContent = typeof assistant.content === 'string' ? assistant.content.trim() : ''
      // Empty text content → consume ID (thinking already in rail steps)
      if (trimmedContent === '') {
        consumedMessageIds.add(assistant.id)
      }
      // Non-empty text with thinking → keep visible, suppress duplicate rendering
      else if (typeof assistant.thinking === 'string' && assistant.thinking.length > 0) {
        suppressOwnThinkingIds.add(assistant.id)
      }
    }

    // Build steps chronologically
    let lastWasTool = false
    let lastAssistantIdx = -1

    for (let i = 0; i < assistantRows.length; i++) {
      const assistant = assistantRows[i]
      const isLastAssistant = i === assistantRows.length - 1

      // Intermediate assistant rows before final answer
      if (!isLastAssistant) {
        // If intermediate row has non-empty thinking, push thinking step
        if (typeof assistant.thinking === 'string' && assistant.thinking.length > 0) {
          steps.push({
            kind: 'thinking',
            id: assistant.id,
            text: assistant.thinking,
            durationMs: assistant.thinkingDurationMs,
            streaming: false,
          })
        }
        // Intermediate rows with empty content are folded (not rendered separately)
      } else {
        // Final assistant row: if it has thinking, include it in rail and mark suppression
        if (typeof assistant.thinking === 'string' && assistant.thinking.length > 0) {
          steps.push({
            kind: 'thinking',
            id: assistant.id,
            text: assistant.thinking,
            durationMs: assistant.thinkingDurationMs,
            streaming: !assistant.durationMs,
          })
          suppressOwnThinkingIds.add(assistant.id)
        }
      }

      // Insert tool calls that occurred after this assistant but before next
      while (lastWasTool && toolRows.length > 0) {
        // Find tools that should come before this position
        break
      }
      lastWasTool = false
      lastAssistantIdx = i
    }

    // Insert tool calls in chronological order
    let toolIdx = 0
    for (const tool of toolRows) {
      steps.push({
        kind: 'tool',
        message: tool,
      })
      toolIdx++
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

    // Determine isActive: isRunning AND last segment AND (any tool running OR final assistant no duration)
    const isLastSegment = segment === segments[segments.length - 1]
    const hasRunningTool = toolRows.some((t) => t.toolRunning === true)
    const finalAssistant = assistantRows[assistantRows.length - 1]
    const finalStreaming = finalAssistant ? !finalAssistant.durationMs : false
    const isActive = isRunning && isLastSegment && (hasRunningTool || finalStreaming)

    // Determine postToolWaiting: isActive AND at least one tool AND NO tool running AND last msg is finished tool-call
    const postToolWaiting = isActive && steps.some((s) => s.kind === 'tool') && !hasRunningTool

    const group: TurnProcessGroup = {
      key: segment.map((m) => m.id).join('|'),
      steps,
      stepCount,
      failedCount,
      totalDurationMs,
      isActive,
      postToolWaiting,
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

/** Format duration compactly: 1.2s / 450ms / 1m 12s. */
export function formatRailDuration(ms: number | undefined): string {
  if (ms == null) return ''
  const s = ms / 1000
  if (s < 60) {
    const rounded = Math.round(s * 10) / 10
    return rounded < 1 ? `${Math.round(ms)}ms` : `${rounded}s`
  }
  const m = Math.floor(s / 60)
  const r = Math.round(s % 60)
  return `${m}m ${String(r).padStart(2, '0')}s`
}

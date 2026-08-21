// Silent renderer warmup: fire agent:warmup once per sessionId, debounced 800ms.
// Fire-and-forget; no UI state, no secrets. No-op outside Electron (api missing).

const warmed = new Set<string>()
const pending = new Map<string, ReturnType<typeof setTimeout>>()

export type WarmupOpts = {
  knowledgeBaseIds?: string[]
  modelOverride?: { providerId: string; modelId: string }
}

// Silent renderer warmup: fire agent:warmup once per sessionId, debounced 800ms.
// Fire-and-forget; no UI state, no secrets. No-op outside Electron (api missing).
// Passes the session's KB ids + model override so the warmup identity matches a
// real run (otherwise a KB session's pooled worker is disposed and cold-spawned).
export function warmupOnce(
  sessionId: string | undefined | null,
  opts?: WarmupOpts,
): void {
  if (!sessionId) return
  const api = (
    window.api as {
      agentWarmup?: (p: {
        sessionId: string
        knowledgeBaseIds?: string[]
        modelOverride?: { providerId: string; modelId: string }
      }) => Promise<unknown>
    } | undefined
  )?.agentWarmup
  if (typeof api !== 'function') return // non-Electron env
  if (warmed.has(sessionId)) return
  const prev = pending.get(sessionId)
  if (prev) clearTimeout(prev)
  pending.set(
    sessionId,
    setTimeout(() => {
      pending.delete(sessionId)
      warmed.add(sessionId)
      const payload: {
        sessionId: string
        knowledgeBaseIds?: string[]
        modelOverride?: { providerId: string; modelId: string }
      } = { sessionId }
      // Best-effort: only include when present so a KB-less session still hits
      // the no-KB warm path (warmup without kbs may match a run without kbs).
      if (opts?.knowledgeBaseIds && opts.knowledgeBaseIds.length > 0) {
        payload.knowledgeBaseIds = opts.knowledgeBaseIds
      }
      if (opts?.modelOverride) {
        payload.modelOverride = opts.modelOverride
      }
      void Promise.resolve(api(payload)).catch(() => {})
    }, 800),
  )
}

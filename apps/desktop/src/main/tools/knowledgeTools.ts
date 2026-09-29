import { FatiaoErrorCode } from '@fatiao/shared'
import type { Observation } from './types'
import { invokePluginService, activePackBackends } from '../plugins/hostBridge'

/**
 * S11: KB execution moved to the knowledge pack backend. These functions
 * are thin delegators that keep the host-side exported signatures the rest of
 * the host calls, but route the work to the pack:
 *   - runPluginRetrieval → pack retrieval handler (kbScope jail + sidecar search)
 *   - setKnowledgeScope / clearKnowledgeScope → pack services (pack owns the jail Map)
 * The host no longer holds the kbScope Map or any sidecar reference.
 */
const KNOWLEDGE_PACK = 'knowledge'

/**
 * Bridge for instance `retrieval` tools (S1.6a). Drives the pack's retrieval
 * handler, which replicates the former host sidecar search path + kbScope jail
 * (pack reads its own per-session scope Map).
 */
export async function runPluginRetrieval(
  sessionId: string,
  args: unknown,
): Promise<Observation> {
  const entry = activePackBackends.get(KNOWLEDGE_PACK)
  if (!entry || !entry.retrieval) {
    return {
      ok: false,
      message: '知识库检索后端未就绪',
      fatiaoCode: FatiaoErrorCode.KB_SIDECAR_UNREACHABLE,
    }
  }
  return entry.retrieval(sessionId, args)
}

/** Attach knowledge-base ids to a session (scope jail for retrieval). */
export function setKnowledgeScope(sessionId: string, ids: string[]): void {
  void invokePluginService(KNOWLEDGE_PACK, 'setKnowledgeScope', { sessionId, kbIds: ids }).catch(
    () => {},
  )
}

/**
 * Detach a session's knowledge-base scope (whole entry) — session deletion.
 * NOTE: this drops chat-mounted KBs too, so do not use it for the run-end
 * cleanup; see clearComposerKnowledgeScope.
 */
export function clearKnowledgeScope(sessionId: string): void {
  void invokePluginService(KNOWLEDGE_PACK, 'clearKnowledgeScope', { sessionId }).catch(() => {})
}

/**
 * Run-end cleanup: drop the composer's `@` selection only. The @ pick is
 * per-send (the renderer re-sends its own list), while KBs the model attached
 * with `plugin.knowledge.mount` are meant to outlive the run that created them —
 * clearing the whole entry here would silently un-mount them one turn later.
 *
 * Fallback: a pack too old to register `clearComposerScope` (or an inactive
 * backend) keeps the previous entry-drop behaviour, so upgrading the host alone
 * never leaves a stale `@` scope behind.
 */
export function clearComposerKnowledgeScope(sessionId: string): void {
  void invokePluginService(KNOWLEDGE_PACK, 'clearComposerScope', { sessionId }).catch(() => {
    clearKnowledgeScope(sessionId)
  })
}

/**
 * S1.6b: the former static `knowledge.ask` tool moved to the knowledge
 * pack (`plugin.knowledge.ask`). runPluginRetrieval is the bridge the
 * pack drives; there is nothing left to register here.
 */
export function registerKnowledgeTools(): void {}

/**
 * KBs attached from the CHAT (`plugin.knowledge.mount`) live in the pack's own
 * per-session kbScope Map — the renderer payload never carries them, so the
 * host asks the pack before composing a run. The returned list feeds the run's
 * `{{kbs}}` appendix and the resident prompt-inputs fingerprint, which is why a
 * chat-attached KB has to surface here (otherwise the model is told nothing is
 * attached while `plugin.knowledge.ask` would happily search it).
 *
 * Fail-soft: a disabled/missing pack, an older pack without the service, or any
 * service error yields [] — the run then behaves exactly as before this seam.
 * Names are re-sanitized here (prompt-injection boundary: the pack sanitizes on
 * write, the host does not trust that alone).
 */
export async function getMountedKnowledgeScope(
  sessionId: string,
): Promise<Array<{ id: string; name: string }>> {
  if (!sessionId) return []
  try {
    const out = await invokePluginService(KNOWLEDGE_PACK, 'getKnowledgeScope', { sessionId })
    if (!Array.isArray(out)) return []
    const seen = new Set<string>()
    const list: Array<{ id: string; name: string }> = []
    for (const raw of out) {
      if (!raw || typeof raw !== 'object') continue
      const id = (raw as { id?: unknown }).id
      if (typeof id !== 'string' || !id || seen.has(id)) continue
      const name = (raw as { name?: unknown }).name
      seen.add(id)
      list.push({ id, name: kbSanitizePromptName(typeof name === 'string' ? name : id) })
    }
    return list
  } catch {
    return []
  }
}

/** Mirror of the pack's kbSanitizeName (collapse whitespace, cap length). */
function kbSanitizePromptName(raw: string): string {
  const cleaned = raw.replace(/\s+/g, ' ').trim().slice(0, 120)
  return cleaned || 'knowledge base'
}

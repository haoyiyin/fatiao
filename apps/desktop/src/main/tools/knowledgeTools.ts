import { FatiaoErrorCode } from '@fatiao/shared'
import type { Observation } from './types'
import { invokePluginService, activePackBackends } from '../plugins/hostBridge'

/**
 * S11: KB execution moved to the fatiao-knowledge pack backend. These functions
 * are thin delegators that keep the host-side exported signatures the rest of
 * the host calls, but route the work to the pack:
 *   - runPluginRetrieval → pack retrieval handler (kbScope jail + sidecar search)
 *   - setKnowledgeScope / clearKnowledgeScope → pack services (pack owns the jail Map)
 * The host no longer holds the kbScope Map or any sidecar reference.
 */
const KNOWLEDGE_PACK = 'fatiao-knowledge'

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

/** Detach a session's knowledge-base scope. */
export function clearKnowledgeScope(sessionId: string): void {
  void invokePluginService(KNOWLEDGE_PACK, 'clearKnowledgeScope', { sessionId }).catch(() => {})
}

/**
 * S1.6b: the former static `knowledge.ask` tool moved to the fatiao-knowledge
 * pack (`plugin.fatiao-knowledge.ask`). runPluginRetrieval is the bridge the
 * pack drives; there is nothing left to register here.
 */
export function registerKnowledgeTools(): void {}

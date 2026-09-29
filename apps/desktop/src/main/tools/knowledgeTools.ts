import { FatiaoErrorCode } from '@fatiao/shared'
import type { Observation } from './types'
import { activePackBackends } from '../plugins/hostBridge'

/**
 * S11: KB execution moved to the knowledge pack backend. This is a thin
 * delegator that keeps the host-side exported signature the rest of the host
 * calls, but routes the work to the pack (which owns the index + python sidecar).
 * The host no longer holds the kbScope Map or any sidecar reference.
 *
 * Since 2026-09-29 the pack is STATELESS about which KBs a conversation uses:
 * the composer `@` picker was removed AND so was the mount scope — the model
 * picks a knowledge base from the conversation history plus `plugin.knowledge.kb`
 * (action list), and `ask` only requires the KB to exist. Nothing to set, nothing
 * to clear on session deletion.
 */
const KNOWLEDGE_PACK = 'knowledge'

/**
 * Bridge for instance `retrieval` tools (S1.6a). Drives the pack's retrieval
 * handler, which owns the index + python sidecar. No jail and no per-session
 * scope: the pack only checks that the knowledge base named in the args exists.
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

/**
 * S1.6b: the former static `knowledge.ask` tool moved to the knowledge
 * pack (`plugin.knowledge.ask`). runPluginRetrieval is the bridge the
 * pack drives; there is nothing left to register here.
 */
export function registerKnowledgeTools(): void {}

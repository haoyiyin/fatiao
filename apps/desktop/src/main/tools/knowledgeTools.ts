import { z } from 'zod'
import { FatiaoErrorCode } from '@fatiao/shared'
import { PLUGIN_ERR, PLUGIN_ERR_ZH } from '../pluginHost/pluginErrors'
import type { Observation } from './types'
import { knowledgeWanted } from '../pluginHost/knowledgePort'
import { tryModelAuthDataRoot } from '../agent/modelAuth'

type SidecarManager = typeof import('../knowledge/sidecarManager')

let sidecar: SidecarManager | null = null

/** Session → attached knowledge-base ids (scope jail for retrieval). */
const kbScope = new Map<string, string[]>()

export function setKnowledgeSidecar(s: SidecarManager): void {
  sidecar = s
}

export function setKnowledgeScope(sessionId: string, ids: string[]): void {
  kbScope.set(sessionId, [...ids])
}

export function clearKnowledgeScope(sessionId: string): void {
  kbScope.delete(sessionId)
}

const searchSchema = z.object({
  kbIds: z.array(z.string().min(1)).min(1).max(8),
  query: z.string().min(1),
  limit: z.number().int().min(1).max(20).optional(),
})

type SearchArgs = z.infer<typeof searchSchema>

async function searchKnowledge(
  sessionId: string | null | undefined,
  args: SearchArgs,
): Promise<Observation> {
  if (!knowledgeWanted(tryModelAuthDataRoot() ?? process.env['FATIAO_DATA_ROOT'])) {
    return {
      ok: false,
      message: PLUGIN_ERR_ZH.E_PLUGIN_DISABLED,
      fatiaoCode: PLUGIN_ERR.DISABLED,
    }
  }
  const attached = sessionId ? (kbScope.get(sessionId) ?? []) : []
  if (attached.length === 0) {
    return { ok: false, message: '当前会话未挂载知识库', fatiaoCode: FatiaoErrorCode.KB_NOT_FOUND }
  }
  for (const id of args.kbIds) {
    if (!attached.includes(id)) {
      return { ok: false, message: '该知识库未挂载到当前会话', fatiaoCode: FatiaoErrorCode.KB_NOT_FOUND }
    }
  }
  if (!sidecar) {
    return { ok: false, message: '知识库服务未初始化', fatiaoCode: FatiaoErrorCode.KB_SIDECAR_UNREACHABLE }
  }

  const ensure = await sidecar.ensureReady()
  if (!ensure.ok) {
    return { ok: false, message: ensure.message ?? '知识库服务不可用', fatiaoCode: ensure.fatiaoCode }
  }

  const res = await sidecar.sidecarFetch('/search', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ kb_ids: args.kbIds, query: args.query, limit: args.limit ?? 5 }),
  })
  const body = (res.data ?? {}) as { ok?: boolean; chunks?: unknown[]; error?: string; code?: string }
  if (!res.ok || body.ok === false) {
    return {
      ok: false,
      message: body.error ?? res.message ?? '知识库检索失败',
      fatiaoCode: body.code ?? res.fatiaoCode,
    }
  }
  const items = (body.chunks ?? []).map((c) => {
    const x = c as { source?: unknown; tag?: unknown; chunk?: unknown; score?: unknown }
    return { source: x.source, tag: x.tag, chunk: x.chunk, score: x.score }
  })
  return { ok: true, value: { items } }
}

/**
 * Bridge for instance `retrieval` tools (S1.6a). Mirrors
 * `plugin.fatiao-knowledge.ask`'s sidecar search path but takes the session
 * id explicitly so pluginRuntime can drive the kbScope jail without the
 * running agent's session context.
 *
 * S1.6b: the former static `knowledge.ask` tool moved to the factory pack
 * fatiao-knowledge as a `retrieval` brick (`plugin.fatiao-knowledge.ask`); this
 * function is the bridge that pack's tool drives, so nothing else registers.
 */
export async function runPluginRetrieval(
  sessionId: string,
  args: unknown,
): Promise<Observation> {
  const parsed = searchSchema.safeParse(args)
  if (!parsed.success) {
    return { ok: false, message: 'retrieval 参数无效（需要 query 与 kbIds）' }
  }
  return searchKnowledge(sessionId, parsed.data)
}

/**
 * S1.6b: the former static `knowledge.ask` tool moved to the fatiao-knowledge
 * pack (`plugin.fatiao-knowledge.ask`). runPluginRetrieval is the bridge the
 * pack drives; there is nothing left to register here.
 */
export function registerKnowledgeTools(): void {}

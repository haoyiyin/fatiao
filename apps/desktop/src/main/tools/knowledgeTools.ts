import { z } from 'zod'
import { FatiaoErrorCode } from '@fatiao/shared'
import type { Observation, ToolDef } from './types'
import { register } from './registry'
import { getCurrentAgentSessionId } from '../agent/runContext'

type SidecarManager = typeof import('../knowledge/sidecarManager')

let sidecar: SidecarManager | null = null

/** Session → attached knowledge-base ids (scope jail for knowledge.ask). */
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

async function knowledgeAsk(args: SearchArgs): Promise<Observation> {
  const sessionId = getCurrentAgentSessionId()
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

export const KNOWLEDGE_ASK_TOOL: ToolDef = {
  name: 'knowledge.ask',
  description:
    'Retrieve-only semantic search over knowledge bases attached to the current session. Returns {items:[{source,tag,chunk,score}]}. score is Chroma cosine distance (lower-better). Cite a chunk iff score < 1.2; otherwise say no relevant notes. Cite the source filename. Never invent KB content. kbIds must be exact ids listed in the prompt KB section. Session must have those KBs attached.',
  schema: searchSchema,
  fn: (args) => knowledgeAsk(args as SearchArgs),
}

export function registerKnowledgeTools(): void {
  register(KNOWLEDGE_ASK_TOOL)
}

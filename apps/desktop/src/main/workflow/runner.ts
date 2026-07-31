import { getWorkflow } from './store'
import { invokeTool } from '../tools/registry'
import type { WorkflowDocument, WorkflowNode } from './schema'
import type { WorkflowEvent, WorkflowEventKind, NodeRunStatus } from './events'
import { resolveValueRef, evalPredicate, type RuntimeCtx } from './expr'

// ── Types ──

export type RunStatus = 'running' | 'done' | 'error' | 'cancelled'

interface RunHandle {
  workflowId: string
  runId: string
  sessionId?: string | null
  controller: AbortController
  status: RunStatus
  events: WorkflowEvent[]
  startedAt: number
}

export interface RunOpts {
  workflowId?: string
  sessionId?: string
  mode?: 'dry' | 'real'
}

// ── Registry (at most 1 concurrent workflow run) ──

const MAX_EVENTS = 500

class WorkflowRunRegistry {
  private run: RunHandle | null = null

  getRun(runKey: string): RunHandle | undefined {
    if (!this.run) return undefined
    const key = this.run.sessionId ?? this.run.workflowId
    return key === runKey ? this.run : undefined
  }

  isRunning(): boolean {
    return this.run?.status === 'running'
  }

  beginRun(runKey: string, workflowId: string, sessionId?: string | null): RunHandle | null {
    if (this.isRunning()) return null

    // abort previous if any (defensive)
    if (this.run) {
      this.run.controller.abort()
      this.run.status = 'cancelled'
    }

    const handle: RunHandle = {
      workflowId,
      runId: `wf_${Date.now()}`,
      sessionId,
      controller: new AbortController(),
      status: 'running',
      events: [],
      startedAt: Date.now(),
    }
    this.run = handle
    return handle
  }

  abortRun(runKey: string): boolean {
    const h = this.run
    if (!h || h.status !== 'running') return false
    const key = h.sessionId ?? h.workflowId
    if (key !== runKey) return false
    h.controller.abort()
    h.status = 'cancelled'
    return true
  }

  finishRun(runKey: string, status: RunStatus, runId: string): void {
    const h = this.run
    if (!h || h.runId !== runId) return
    const key = h.sessionId ?? h.workflowId
    if (key !== runKey) return
    h.status = status
  }

  getEvents(runKey: string): WorkflowEvent[] {
    const h = this.run
    if (!h) return []
    const key = h.sessionId ?? h.workflowId
    if (key !== runKey) return []
    return h.events.slice()
  }

  getStatus(runKey: string): RunStatus | 'idle' {
    const h = this.run
    if (!h) return 'idle'
    const key = h.sessionId ?? h.workflowId
    return key === runKey ? h.status : 'idle'
  }

  pushEvent(runKey: string, event: WorkflowEvent): boolean {
    const h = this.run
    if (!h) return false
    const key = h.sessionId ?? h.workflowId
    if (key !== runKey || h.runId !== event.runId) return false
    h.events.push(event)
    if (h.events.length > MAX_EVENTS) {
      h.events = h.events.slice(-MAX_EVENTS)
    }
    return true
  }
}

export const workflowRunRegistry = new WorkflowRunRegistry()

// ── Helpers ──

function getOutEdges(nodeId: string, edges: WorkflowDocument['edges']) {
  return edges.filter((e) => e.source === nodeId)
}

function pickNextEdge(edges: WorkflowDocument['edges'], nodeId: string): WorkflowDocument['edges'][0] | undefined {
  const outs = getOutEdges(nodeId, edges)
  // prefer sourceHandle 'out', then first
  const byHandle = outs.find((e) => e.sourceHandle === 'out' || !e.sourceHandle)
  return byHandle ?? outs[0]
}

function now(): number {
  return Date.now()
}

// ── Delay (abortable) ──

function delay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(new DOMException('Aborted', 'AbortError'))
      return
    }
    const timer = setTimeout(resolve, ms)
    const onAbort = () => {
      clearTimeout(timer)
      reject(new DOMException('Aborted', 'AbortError'))
    }
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

// ── Runner ──

export async function runWorkflow(opts: {
  doc: WorkflowDocument
  runKey: string
  handle: RunHandle
  emit: (event: WorkflowEvent) => boolean
  mode: 'dry' | 'real'
}): Promise<void> {
  const { doc, runKey, handle, emit, mode } = opts
  const { signal } = handle.controller

  // Build node lookup
  const byId = new Map<string, WorkflowNode>()
  for (const n of doc.nodes) {
    byId.set(n.id, n)
  }

  // Validate start node
  const startNode = byId.get(doc.entryNodeId)
  if (!startNode || startNode.type !== 'start') {
    emitEvent('workflow_error', { message: 'Entry node not found or not a start node' })
    workflowRunRegistry.finishRun(runKey, 'error', handle.runId)
    return
  }

  // Init state
  const nodeStatus: Record<string, NodeRunStatus> = {}
  const nodeOutputs: Record<string, unknown> = {}
  let lastResult: unknown
  const loopState = new Map<string, { i: number }>()
  let visits = 0
  const MAX_VISITS = 10000

  for (const n of doc.nodes) {
    nodeStatus[n.id] = 'idle'
  }

  let currentId: string | undefined = doc.entryNodeId

  function emitEvent(kind: WorkflowEventKind, extra?: Partial<WorkflowEvent>) {
    const event: WorkflowEvent = {
      sessionId: doc.sessionId ?? null,
      workflowId: doc.id,
      runId: handle.runId,
      kind,
      ts: now(),
      nodeStatus: { ...nodeStatus },
      ...extra,
    }
    if (!emit(event)) return // pushEvent returned false (stale)
  }

  function setStatus(nodeId: string, status: NodeRunStatus) {
    nodeStatus[nodeId] = status
  }

  while (currentId) {
    if (signal.aborted) {
      emitEvent('workflow_cancelled')
      workflowRunRegistry.finishRun(runKey, 'cancelled', handle.runId)
      return
    }

    if (visits++ > MAX_VISITS) {
      emitEvent('workflow_error', { message: 'Max visit limit exceeded — possible cycle in linear workflow' })
      workflowRunRegistry.finishRun(runKey, 'error', handle.runId)
      return
    }

    const node = byId.get(currentId)
    if (!node) {
      emitEvent('workflow_error', { message: `Node not found: ${currentId}` })
      workflowRunRegistry.finishRun(runKey, 'error', handle.runId)
      return
    }

    // ── Execute node ──
    setStatus(node.id, 'running')
    emitEvent('node_start', { nodeId: node.id })

    const ctx: RuntimeCtx = { vars: {}, lastResult, nodeOutputs }

    try {
      switch (node.type) {
        case 'start': {
          setStatus(node.id, 'ok')
          emitEvent('node_end', { nodeId: node.id, ok: true })
          currentId = pickNextEdge(doc.edges, currentId)?.target
          break
        }

        case 'end': {
          setStatus(node.id, 'ok')
          emitEvent('node_end', { nodeId: node.id, ok: true })
          emitEvent('workflow_done', { ok: true })
          workflowRunRegistry.finishRun(runKey, 'done', handle.runId)
          return
        }

        case 'tool': {
          const { toolId, args } = node.data
          let result: unknown
          if (mode === 'dry') {
            result = { dry: true, toolId, args }
          } else {
            const obs = await invokeTool(toolId, args)
            if (!obs.ok) {
              setStatus(node.id, 'fail')
              emitEvent('node_end', {
                nodeId: node.id,
                toolId,
                ok: false,
                result: obs,
                message: obs.message,
              })
              emitEvent('workflow_error', { message: `Tool "${toolId}" failed: ${obs.message}` })
              workflowRunRegistry.finishRun(runKey, 'error', handle.runId)
              return
            }
            result = obs
          }

          nodeOutputs[node.id] = result
          lastResult = result
          setStatus(node.id, 'ok')
          emitEvent('node_end', {
            nodeId: node.id,
            toolId,
            ok: true,
            result,
          })
          currentId = pickNextEdge(doc.edges, currentId)?.target
          break
        }

        case 'wait': {
          await delay(node.data.ms, signal)
          setStatus(node.id, 'ok')
          emitEvent('node_end', { nodeId: node.id, ok: true })
          currentId = pickNextEdge(doc.edges, currentId)?.target
          break
        }

        case 'if': {
          const { op, left, right } = node.data
          const lv = resolveValueRef(left, ctx)
          const rv = right ? resolveValueRef(right, ctx) : undefined
          const branch = evalPredicate(op, lv, rv)
          const handle = branch ? 'true' : 'false'
          const outs = getOutEdges(currentId, doc.edges)
          const edge = outs.find((e) => e.sourceHandle === handle) ?? outs.find((e) => !e.sourceHandle || e.sourceHandle === 'out') ?? outs[0]
          currentId = edge?.target
          setStatus(node.id, 'ok')
          emitEvent('node_end', { nodeId: node.id, ok: true })
          break
        }

        case 'switch': {
          const { key, cases, defaultPort } = node.data
          const kv = resolveValueRef(key, ctx)
          const kvStr = String(kv)
          const matched = cases.find(
            (c) => String(c.value) === kvStr || c.port === kvStr,
          )
          const outPort = matched?.port ?? defaultPort
          const outs = getOutEdges(currentId, doc.edges)
          const edge = outs.find(
            (e) => e.sourceHandle === outPort || e.sourceHandle === `case:${outPort}`,
          ) ?? outs[0]
          currentId = edge?.target
          setStatus(node.id, 'ok')
          emitEvent('node_end', { nodeId: node.id, ok: true })
          break
        }

        case 'loop': {
          // Semantics: body subgraph must eventually edge back to this loop node
          // (re-enter). Prefer sourceHandle 'body' / 'done' — no silent fallback to
          // the wrong out edge (avoids taking done when intending body).
          const { mode, count, maxIterations, while: whileCond } = node.data
          let state = loopState.get(node.id)
          if (!state) {
            state = { i: 0 }
            loopState.set(node.id, state)
          }

          let shouldContinue = false
          if (mode === 'count') {
            shouldContinue = state.i < (count ?? 0) && state.i < maxIterations
          } else if (whileCond) {
            const lv = resolveValueRef(whileCond.left, ctx)
            const rv = whileCond.right ? resolveValueRef(whileCond.right, ctx) : undefined
            shouldContinue = evalPredicate(whileCond.op, lv, rv) && state.i < maxIterations
          }

          const outs = getOutEdges(currentId, doc.edges)
          if (shouldContinue) {
            state.i = state.i + 1
            const bodyEdge = outs.find((e) => e.sourceHandle === 'body')
            if (!bodyEdge) {
              setStatus(node.id, 'fail')
              emitEvent('node_end', {
                nodeId: node.id,
                ok: false,
                message: 'loop missing sourceHandle=body edge (body must eventually return to this loop node)',
              })
              emitEvent('workflow_error', {
                message: `Loop node "${node.id}" has no body edge — wire sourceHandle "body" and return edges to this loop`,
              })
              workflowRunRegistry.finishRun(runKey, 'error', handle.runId)
              return
            }
            currentId = bodyEdge.target
          } else {
            loopState.delete(node.id)
            const doneEdge = outs.find((e) => e.sourceHandle === 'done')
            if (!doneEdge) {
              // allow natural finish if no done edge
              currentId = undefined
            } else {
              currentId = doneEdge.target
            }
          }
          setStatus(node.id, 'ok')
          emitEvent('node_end', { nodeId: node.id, ok: true })
          break
        }

        case 'parallel': {
          // v1 sequential all-of: execute each non-done child node once
          const outs = getOutEdges(currentId, doc.edges).sort(
            (a, b) => (a.sourceHandle ?? '').localeCompare(b.sourceHandle ?? ''),
          )
          for (const edge of outs) {
            if (edge.sourceHandle === 'done' || edge.sourceHandle === 'out') continue
            const child = byId.get(edge.target)
            if (!child) continue

            setStatus(child.id, 'running')
            emitEvent('node_start', { nodeId: child.id })
            try {
              if (child.type === 'tool') {
                let childResult: unknown
                if (mode === 'dry') {
                  childResult = { dry: true, toolId: child.data.toolId, args: child.data.args }
                } else {
                  const obs = await invokeTool(child.data.toolId, child.data.args)
                  if (!obs.ok) {
                    setStatus(child.id, 'fail')
                    emitEvent('node_end', {
                      nodeId: child.id,
                      toolId: child.data.toolId,
                      ok: false,
                      result: obs,
                      message: obs.message,
                    })
                    setStatus(node.id, 'fail')
                    emitEvent('node_end', {
                      nodeId: node.id,
                      ok: false,
                      message: `parallel child "${child.data.toolId}" failed: ${obs.message}`,
                    })
                    emitEvent('workflow_error', {
                      message: `Tool "${child.data.toolId}" failed: ${obs.message}`,
                    })
                    workflowRunRegistry.finishRun(runKey, 'error', handle.runId)
                    return
                  }
                  childResult = obs
                }
                nodeOutputs[child.id] = childResult
                lastResult = childResult
                setStatus(child.id, 'ok')
                emitEvent('node_end', { nodeId: child.id, toolId: child.data.toolId, ok: true, result: childResult })
              } else if (child.type === 'wait') {
                await delay(child.data.ms, signal)
                setStatus(child.id, 'ok')
                emitEvent('node_end', { nodeId: child.id, ok: true })
              } else if (child.type === 'start' || child.type === 'end') {
                setStatus(child.id, 'ok')
                emitEvent('node_end', { nodeId: child.id, ok: true })
              }
              // other control types inside parallel: skip silently
            } catch (_err) {
              if (signal.aborted) {
                emitEvent('workflow_cancelled')
                workflowRunRegistry.finishRun(runKey, 'cancelled', handle.runId)
                return
              }
              setStatus(child.id, 'fail')
              emitEvent('node_end', {
                nodeId: child.id,
                ok: false,
                message: _err instanceof Error ? _err.message : String(_err),
              })
            }
          }

          setStatus(node.id, 'ok')
          emitEvent('node_end', { nodeId: node.id, ok: true })
          // follow done/out edge
          const doneEdge = outs.find((e) => e.sourceHandle === 'done') ?? outs.find((e) => e.sourceHandle === 'out') ?? outs[0]
          currentId = doneEdge?.target
          break
        }

        default:
          setStatus(currentId, 'fail')
          emitEvent('node_end', { nodeId: currentId, ok: false, message: `Unknown node type: ${(node as WorkflowNode).type}` })
          emitEvent('workflow_error', { message: `Unknown node type` })
          workflowRunRegistry.finishRun(runKey, 'error', handle.runId)
          return
      }
    } catch (err) {
      if (signal.aborted) {
        emitEvent('workflow_cancelled')
        workflowRunRegistry.finishRun(runKey, 'cancelled', handle.runId)
        return
      }
      setStatus(node.id, 'fail')
      emitEvent('node_end', {
        nodeId: node.id,
        ok: false,
        message: err instanceof Error ? err.message : String(err),
      })
      emitEvent('workflow_error', { message: err instanceof Error ? err.message : String(err) })
      workflowRunRegistry.finishRun(runKey, 'error', handle.runId)
      return
    }

    // ── Advance to next (nodes set currentId or null) ──
    if (!currentId) {
      emitEvent('workflow_done', { ok: true })
      workflowRunRegistry.finishRun(runKey, 'done', handle.runId)
      return
    }
  }
}

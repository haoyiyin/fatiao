import { getWorkflow } from './store'
import { CODE_NODE_TIMEOUT_MS } from './schema'
import type { Observation } from '../tools/types'
import { isDeniedToolName } from '../tools/denyList'
import type { WorkflowDocument, WorkflowNode } from './schema'
import type { WorkflowEvent, WorkflowEventKind, NodeRunStatus } from './events'
import { resolveValueRef, resolveArgsRefs, evalPredicate, resolveInputs, type RuntimeCtx } from './expr'

// ── Types ──

export type RunStatus = 'running' | 'done' | 'error' | 'cancelled'

export interface RunHandle {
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
  mode?: 'real'
}

// ── Registry (multi concurrent workflow runs by runId) ──

const MAX_EVENTS = 500
const MAX_TERMINAL_HANDLES = 64

class WorkflowRunRegistry {
  private byRunId = new Map<string, RunHandle>()
  private bySessionId = new Map<string, Set<string>>()
  private byWorkflowId = new Map<string, Set<string>>()
  private _counter = 0

  // ── helpers ──

  private indexHandle(h: RunHandle): void {
    if (h.sessionId) {
      let s = this.bySessionId.get(h.sessionId)
      if (!s) { s = new Set(); this.bySessionId.set(h.sessionId, s) }
      s.add(h.runId)
    }
    let s = this.byWorkflowId.get(h.workflowId)
    if (!s) { s = new Set(); this.byWorkflowId.set(h.workflowId, s) }
    s.add(h.runId)
  }

  /** latest running for a set of runIds; if none running, latest terminal */
  private latestFor(ids: Set<string>): RunHandle | undefined {
    let best: RunHandle | undefined
    for (const id of ids) {
      const h = this.byRunId.get(id)
      if (!h) continue
      if (!best) { best = h; continue }
      if (h.status === 'running' && best.status !== 'running') { best = h }
      else if (h.status === best.status && h.startedAt > best.startedAt) { best = h }
    }
    return best
  }

  /** running handles for a set of runIds, sorted by startedAt descending */
  private runningFor(ids: Set<string>): RunHandle[] {
    const out: RunHandle[] = []
    for (const id of ids) {
      const h = this.byRunId.get(id)
      if (h && h.status === 'running') out.push(h)
    }
    out.sort((a, b) => b.startedAt - a.startedAt)
    return out
  }

  private resolveIds(runKey: string): Set<string> | undefined {
    return this.bySessionId.get(runKey) ?? this.byWorkflowId.get(runKey)
  }

  private pruneOneTerminal(): void {
    let oldestId: string | undefined
    let oldestTs = Infinity
    for (const [id, h] of this.byRunId) {
      if (h.status === 'running') continue
      if (h.startedAt < oldestTs) { oldestTs = h.startedAt; oldestId = id }
    }
    if (!oldestId) return
    const h = this.byRunId.get(oldestId)!
    this.byRunId.delete(oldestId)
    this.bySessionId.get(h.sessionId ?? '')?.delete(oldestId)
    this.byWorkflowId.get(h.workflowId)?.delete(oldestId)
  }

  // ── public API ──

  getRun(runKey: string): RunHandle | undefined {
    const ids = this.resolveIds(runKey)
    if (!ids) return undefined
    return this.latestFor(ids)
  }

  getHandleByRunId(runId: string): RunHandle | undefined {
    return this.byRunId.get(runId)
  }

  getStatusByRunId(runId: string): RunStatus | 'idle' {
    return this.byRunId.get(runId)?.status ?? 'idle'
  }

  getEventsByRunId(runId: string): WorkflowEvent[] {
    return this.byRunId.get(runId)?.events.slice() ?? []
  }

  isRunning(): boolean {
    return this.countRunning() > 0
  }

  countRunning(): number {
    let n = 0
    for (const h of this.byRunId.values()) {
      if (h.status === 'running') n++
    }
    return n
  }

  beginRun(runKey: string, workflowId: string, sessionId?: string | null): RunHandle {
    // Soft GC
    if (this.byRunId.size >= MAX_TERMINAL_HANDLES) {
      this.pruneOneTerminal()
    }

    const runId = `wf_${Date.now()}_${++this._counter}`
    const handle: RunHandle = {
      workflowId,
      runId,
      sessionId,
      controller: new AbortController(),
      status: 'running',
      events: [],
      startedAt: Date.now(),
    }
    this.byRunId.set(runId, handle)
    this.indexHandle(handle)
    return handle
  }

  abortRun(runKey: string): boolean {
    const ids = this.resolveIds(runKey)
    if (!ids) return false
    const running = this.runningFor(ids)
    const target = running[0] // latest running
    if (!target) return false
    target.controller.abort()
    target.status = 'cancelled'
    return true
  }

  abortRunByRunId(runId: string): boolean {
    const h = this.byRunId.get(runId)
    if (!h || h.status !== 'running') return false
    h.controller.abort()
    h.status = 'cancelled'
    return true
  }

  finishRun(runKey: string, status: RunStatus, runId: string): void {
    // Match by runId first — ignore runKey if runId found
    const h = this.byRunId.get(runId)
    if (!h) return
    h.status = status
    // ponytail: terminal handles stay indexed for getEvents/getStatus until GC prunes them
  }

  getEvents(runKey: string): WorkflowEvent[] {
    const h = this.getRun(runKey)
    return h?.events.slice() ?? []
  }

  getStatus(runKey: string): RunStatus | 'idle' {
    return this.getRun(runKey)?.status ?? 'idle'
  }

  pushEvent(runKey: string, event: WorkflowEvent): boolean {
    // Match by event.runId — runKey ignored when runId matches
    const h = event.runId ? this.byRunId.get(event.runId) : undefined
    if (!h) return false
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

export { type RuntimeCtx } from './expr'

export async function runWorkflow(opts: {
  doc: WorkflowDocument
  runKey: string
  handle: RunHandle
  emit: (event: WorkflowEvent) => boolean
  invokeTool: (toolId: string, args: unknown) => Promise<Observation>
  execCodeNode?: (code: string, params: unknown, signal: AbortSignal) => Promise<Observation>
  expandAction?: (actionId: string, params: unknown, ctx: RuntimeCtx) => Promise<Observation>
  mode: 'real'
  initialVars?: Record<string, unknown>
}): Promise<void> {
  const { doc, runKey, handle, emit, invokeTool, execCodeNode, mode } = opts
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
  const ctx: RuntimeCtx = {
    vars: {
      ...(doc.vars ?? {}),
      ...resolveInputs(doc.inputs, opts.initialVars ?? {}),
      ...(opts.initialVars ?? {}),
    },
    lastResult: undefined as unknown,
    nodeOutputs,
    signal,
  }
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

    ctx.lastResult = lastResult
    // ctx.nodeOutputs already aliased above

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

          // Deny-list backstop (defense in depth; validate gates should already catch)
          if (isDeniedToolName(toolId)) {
            setStatus(node.id, 'fail')
            emitEvent('node_end', {
              nodeId: node.id,
              toolId,
              ok: false,
              message: `该工具不允许在工作流中使用："${toolId}"`,
            })
            emitEvent('workflow_error', {
              message: `该工具不允许在工作流中使用："${toolId}"`,
            })
            workflowRunRegistry.finishRun(runKey, 'error', handle.runId)
            return
          }

          const resolvedArgs = resolveArgsRefs(args, ctx)
          const obs = await invokeTool(toolId, resolvedArgs)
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
          const result = obs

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

        case 'code': {
          const { code, params } = node.data
          if (!execCodeNode) {
            setStatus(node.id, 'fail')
            emitEvent('node_end', {
              nodeId: node.id,
              ok: false,
              message: 'code node executor not wired (execCodeNode is undefined)',
            })
            emitEvent('workflow_error', { message: 'code node executor not wired' })
            workflowRunRegistry.finishRun(runKey, 'error', handle.runId)
            return
          }
          const resolvedParams = params ? resolveArgsRefs(params, ctx) : {}
          const timeoutMs = CODE_NODE_TIMEOUT_MS
          const codeSignal = AbortSignal.any?.([signal, AbortSignal.timeout(timeoutMs)]) ?? signal
          const result = await execCodeNode(code, resolvedParams, codeSignal)
          if (!result.ok) {
            setStatus(node.id, 'fail')
            emitEvent('node_end', {
              nodeId: node.id,
              ok: false,
              result,
              message: result.message,
            })
            emitEvent('workflow_error', { message: `Code node failed: ${result.message}` })
            workflowRunRegistry.finishRun(runKey, 'error', handle.runId)
            return
          }
          nodeOutputs[node.id] = result
          lastResult = result
          setStatus(node.id, 'ok')
          emitEvent('node_end', { nodeId: node.id, ok: true, result })
          currentId = pickNextEdge(doc.edges, currentId)?.target
          break
        }

        case 'action': {
          const { actionId, params } = node.data
          const { expandAction } = opts
          if (!expandAction) {
            setStatus(node.id, 'fail')
            emitEvent('node_end', {
              nodeId: node.id,
              ok: false,
              message: 'action executor not wired',
            })
            emitEvent('workflow_error', { message: 'action executor not wired' })
            workflowRunRegistry.finishRun(runKey, 'error', handle.runId)
            return
          }
          const resolvedParams = params ? resolveArgsRefs(params, ctx) : {}
          const result = await expandAction(actionId, resolvedParams, ctx)
          if (!result.ok) {
            setStatus(node.id, 'fail')
            emitEvent('node_end', {
              nodeId: node.id,
              actionId,
              ok: false,
              result,
              message: result.message,
            })
            emitEvent('workflow_error', { message: `Action "${actionId}" failed: ${result.message}` })
            workflowRunRegistry.finishRun(runKey, 'error', handle.runId)
            return
          }
          nodeOutputs[node.id] = result
          lastResult = result
          setStatus(node.id, 'ok')
          emitEvent('node_end', { nodeId: node.id, actionId, ok: true, result })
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
                // Deny-list backstop (defense in depth)
                if (isDeniedToolName(child.data.toolId)) {
                  setStatus(child.id, 'fail')
                  emitEvent('node_end', {
                    nodeId: child.id,
                    toolId: child.data.toolId,
                    ok: false,
                    message: `该工具不允许在工作流中使用："${child.data.toolId}"`,
                  })
                  setStatus(node.id, 'fail')
                  emitEvent('node_end', {
                    nodeId: node.id,
                    ok: false,
                    message: `该工具不允许在工作流中使用："${child.data.toolId}"`,
                  })
                  emitEvent('workflow_error', {
                    message: `该工具不允许在工作流中使用："${child.data.toolId}"`,
                  })
                  workflowRunRegistry.finishRun(runKey, 'error', handle.runId)
                  return
                }

                const childResolvedArgs = resolveArgsRefs(child.data.args, ctx)
                const obs = await invokeTool(child.data.toolId, childResolvedArgs)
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
                const childResult = obs
                nodeOutputs[child.id] = childResult
                lastResult = childResult
                setStatus(child.id, 'ok')
                emitEvent('node_end', { nodeId: child.id, toolId: child.data.toolId, ok: true, result: childResult })
              } else if (child.type === 'code') {
                const { code, params } = child.data
                if (!execCodeNode) {
                  setStatus(child.id, 'fail')
                  emitEvent('node_end', {
                    nodeId: child.id,
                    ok: false,
                    message: 'code node executor not wired (execCodeNode is undefined)',
                  })
                  setStatus(node.id, 'fail')
                  emitEvent('node_end', {
                    nodeId: node.id,
                    ok: false,
                    message: 'parallel child code node: executor not wired',
                  })
                  emitEvent('workflow_error', { message: 'code node executor not wired' })
                  workflowRunRegistry.finishRun(runKey, 'error', handle.runId)
                  return
                }
                const resolvedParams = params ? resolveArgsRefs(params, ctx) : {}
                const timeoutMs = CODE_NODE_TIMEOUT_MS
                const childCodeSignal = AbortSignal.any?.([signal, AbortSignal.timeout(timeoutMs)]) ?? signal
                const codeResult = await execCodeNode(code, resolvedParams, childCodeSignal)
                if (!codeResult.ok) {
                  setStatus(child.id, 'fail')
                  emitEvent('node_end', {
                    nodeId: child.id,
                    ok: false,
                    result: codeResult,
                    message: codeResult.message,
                  })
                  setStatus(node.id, 'fail')
                  emitEvent('node_end', {
                    nodeId: node.id,
                    ok: false,
                    message: `parallel child code node failed: ${codeResult.message}`,
                  })
                  emitEvent('workflow_error', {
                    message: `Code node failed: ${codeResult.message}`,
                  })
                  workflowRunRegistry.finishRun(runKey, 'error', handle.runId)
                  return
                }
                nodeOutputs[child.id] = codeResult
                lastResult = codeResult
                setStatus(child.id, 'ok')
                emitEvent('node_end', { nodeId: child.id, ok: true, result: codeResult })
              } else if (child.type === 'action') {
                const { actionId, params } = child.data
                const { expandAction } = opts
                if (!expandAction) {
                  setStatus(child.id, 'fail')
                  emitEvent('node_end', {
                    nodeId: child.id,
                    ok: false,
                    message: 'action executor not wired',
                  })
                  setStatus(node.id, 'fail')
                  emitEvent('node_end', {
                    nodeId: node.id,
                    ok: false,
                    message: 'parallel child action node: executor not wired',
                  })
                  emitEvent('workflow_error', { message: 'action executor not wired' })
                  workflowRunRegistry.finishRun(runKey, 'error', handle.runId)
                  return
                }
                const resolvedActionParams = params ? resolveArgsRefs(params, ctx) : {}
                const actionResult = await expandAction(actionId, resolvedActionParams, ctx)
                if (!actionResult.ok) {
                  setStatus(child.id, 'fail')
                  emitEvent('node_end', {
                    nodeId: child.id,
                    actionId,
                    ok: false,
                    result: actionResult,
                    message: actionResult.message,
                  })
                  setStatus(node.id, 'fail')
                  emitEvent('node_end', {
                    nodeId: node.id,
                    ok: false,
                    message: `parallel child action "${actionId}" failed: ${actionResult.message}`,
                  })
                  emitEvent('workflow_error', {
                    message: `Action "${actionId}" failed: ${actionResult.message}`,
                  })
                  workflowRunRegistry.finishRun(runKey, 'error', handle.runId)
                  return
                }
                nodeOutputs[child.id] = actionResult
                lastResult = actionResult
                setStatus(child.id, 'ok')
                emitEvent('node_end', { nodeId: child.id, actionId, ok: true, result: actionResult })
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

import { execFile } from 'child_process'
import { invokeTool } from '../../tools/registry'
import { fromApiToolName, listBridgedToolNames } from '../piTools'
import { checkCircuit, recordResult } from '../toolCircuitBreaker'
import { evaluateTool, riskForTool, resolveSessionCaptureFile, isPluginInstanceTool } from '../bridgePolicy'
import { requestApproval, getRunApproval } from '../approvalQueue'
import { FatiaoErrorMessageZh } from '@fatiao/shared'
import { runWithAskUserContext } from '../askUserUi'
import { ASK_USER_QUESTION_TOOL_NAME, executeAskUserQuestion } from '../askUserTool'
import {
  AGENT_TOOL_NAME,
  GET_SUBAGENT_RESULT_TOOL_NAME,
  STEER_SUBAGENT_TOOL_NAME,
} from '../subagent/types'
import { isHostExtToolName, executeHostExtTool } from '../rpc/rpcHostExt'
import { appendDiag } from '../agentDiag'
import type { AgentEvent } from '../types'
import { invokePluginTool } from '../../pluginRuntime'
import { withAgentSessionId, withAgentRunId } from '../runContext'

export function applyLowIntegrityLabel(dr: string, dir: string): Promise<void> {
  return new Promise((resolve) => {
    try {
      execFile('icacls', [dir, '/T', '/C', '/setintegritylevel', '(OI)(CI)L'], { windowsHide: true }, (err) => {
        if (err) {
          appendDiag(dr, {
            phase: 'sandbox.lowIl',
            ok: false,
            path: dir,
            message: err.message,
          })
        }
        resolve()
      })
    } catch (err) {
      appendDiag(dr, {
        phase: 'sandbox.lowIl',
        ok: false,
        path: dir,
        message: err instanceof Error ? err.message : String(err),
      })
      resolve()
    }
  })
}

/**
 * Host side of one bridged desktop tool_call. Shared by the sandboxed
 * worker JSONL loop (workerHost) so the policy — allowlist, ask_user_question HITL,
 * approval gate, circuit breaker, invocation, vision.capture rewrite,
 * tool_start/tool_end synthesis — exists exactly once.
 */
export function handleHostToolCall(opts: {
  callId: string
  /** api-safe name (mouse_moveTo); converted to registry id via fromApiToolName */
  name: string
  args: unknown
  sessionId: string
  runId: string
  dataRoot: string
  /** true when this host tool bridge can execute subagent tools. Child bridge
   * catalogs stay depth-1: the Agent trio fails closed when false. */
  allowSubagentTools?: boolean
  /** HITL ask_user. Default true (parent + e2e worker). Child RPC sets false. */
  allowAskUser?: boolean
  /** todo / memory / harness. Default true (undefined → execute). Child sets false. */
  allowHostExt?: boolean
  /** true once the run has settled — late replies must be dropped */
  settled: () => boolean
  onEvent: (e: AgentEvent) => void
  reply: (msg: {
    type: 'tool_result'
    callId: string
    ok: boolean
    value?: unknown
    message?: string
  }) => void
}): void {
  const { callId, name, args, sessionId, runId, dataRoot, onEvent, reply } = opts

  // Socket 'data' callbacks lose executeGoal's ALS store — re-enter per call.
  const runBound = <T>(fn: () => Promise<T>): Promise<T> =>
    withAgentSessionId(sessionId, () => withAgentRunId(runId, fn))

  // ── ask_user_question: host-only HITL, not in bridged list ──
  if (name === ASK_USER_QUESTION_TOOL_NAME) {
    if (opts.allowAskUser === false) {
      const msg = `unknown tool: ${name}`
      if (!opts.settled()) {
        reply({ type: 'tool_result', callId, ok: false, message: msg })
      }
      return
    }
    void runBound(async () => {
      try {
        const result = await runWithAskUserContext(sessionId, () =>
          executeAskUserQuestion(args, sessionId),
        )
        const text = result.content?.[0]?.text ?? JSON.stringify(result)
        if (opts.settled()) return
        reply({ type: 'tool_result', callId, ok: true, value: text })
      } catch (err) {
        if (opts.settled()) return
        const errMsg = err instanceof Error ? err.message : String(err)
        reply({ type: 'tool_result', callId, ok: false, message: errMsg })
      }
    })
    return
  }

  // ── Agent trio: parent-only subagent tools (depth-1 guard) ──
  if (
    name === AGENT_TOOL_NAME ||
    name === GET_SUBAGENT_RESULT_TOOL_NAME ||
    name === STEER_SUBAGENT_TOOL_NAME
  ) {
    if (opts.allowSubagentTools !== true) {
      const msg = `unknown tool: ${name}`
      if (!opts.settled()) {
        reply({ type: 'tool_result', callId, ok: false, message: msg })
      }
      return
    }
    void runBound(async () => {
      try {
        const { executeAgent, executeGetResult, executeSteer } = await import(
          '../subagent/subagentTool'
        )
        const exec =
          name === AGENT_TOOL_NAME
            ? executeAgent
            : name === GET_SUBAGENT_RESULT_TOOL_NAME
              ? executeGetResult
              : executeSteer
        const result = await exec(args, sessionId)
        const text = result.content?.[0]?.text ?? JSON.stringify(result)
        if (opts.settled()) return
        reply({ type: 'tool_result', callId, ok: true, value: text })
      } catch (err) {
        if (opts.settled()) return
        const errMsg = err instanceof Error ? err.message : String(err)
        reply({ type: 'tool_result', callId, ok: false, message: errMsg })
      }
    })
    return
  }

  // ── todo / memory / harness: parent-only host-ext (depth-1 guard) ──
  if (isHostExtToolName(name)) {
    if (opts.allowHostExt === false) {
      const msg = `unknown tool: ${name}`
      if (!opts.settled()) {
        reply({ type: 'tool_result', callId, ok: false, message: msg })
      }
      return
    }
    void runBound(async () => {
      try {
        const result = await executeHostExtTool(name, args, { sessionId, dataRoot })
        if (opts.settled()) return
        if (result.ok) {
          reply({ type: 'tool_result', callId, ok: true, value: result.value })
        } else {
          reply({ type: 'tool_result', callId, ok: false, message: result.message })
        }
      } catch (err) {
        if (opts.settled()) return
        const errMsg = err instanceof Error ? err.message : String(err)
        reply({ type: 'tool_result', callId, ok: false, message: errMsg })
      }
    })
    return
  }

  // API-safe names (mouse_moveTo) map to dotted registry ids.
  const registryName = fromApiToolName(name)
  const allowed = new Set(listBridgedToolNames())

  if (!allowed.has(name)) {
    onEvent({
      sessionId,
      runId,
      kind: 'tool_end',
      ts: Date.now(),
      call: { name: registryName },
      ok: false,
      message: `unknown tool: ${name}`,
    })
    if (!opts.settled()) {
      reply({ type: 'tool_result', callId, ok: false, message: `unknown tool: ${name}` })
    }
    return
  }

  // Host synthesizes tool_start/end with product/registry id
  onEvent({
    sessionId,
    runId,
    kind: 'tool_start',
    ts: Date.now(),
    call: { name: registryName, args },
  })

  // P0.2 circuit breaker: check before invoking.
  const cbCheck = checkCircuit(sessionId, runId, registryName)
  if (!cbCheck.allowed) {
    if (opts.settled()) return
    onEvent({
      sessionId,
      runId,
      kind: 'tool_end',
      ts: Date.now(),
      call: { name: registryName },
      ok: false,
      message: cbCheck.message,
    })
    reply({ type: 'tool_result', callId, ok: false, message: cbCheck.message })
    return
  }

  void runBound(async () => {
    try {
      // Phase 2: mode-aware gate — denyList already excluded from allowlist.
      const gate = evaluateTool(registryName, getRunApproval(runId) ?? 'ask')
      if (gate === 'deny') {
        if (opts.settled()) return
        const denyMsg = FatiaoErrorMessageZh.E_SANDBOX_DENIED_RO
        onEvent({
          sessionId,
          runId,
          kind: 'tool_end',
          ts: Date.now(),
          call: { name: registryName },
          ok: false,
          message: denyMsg,
        })
        reply({ type: 'tool_result', callId, ok: false, message: denyMsg })
        return
      }
      if (gate === 'ask') {
        const decision = await requestApproval(runId, {
          toolName: registryName,
          args,
          risk: riskForTool(registryName),
        })
        if (decision !== 'approved') {
          if (opts.settled()) return
          onEvent({
            sessionId,
            runId,
            kind: 'tool_end',
            ts: Date.now(),
            call: { name: registryName },
            ok: false,
            message: `tool approval rejected: ${registryName}`,
          })
          reply({
            type: 'tool_result',
            callId,
            ok: false,
            message: `tool approval rejected: ${registryName}`,
          })
          return
        }
      }

      // vision.capture writes under dataRoot; rewrite relative file to the
      // session cwd BEFORE invoke (same contract as piTools.ts).
      if (
        registryName === 'vision.capture' &&
        args &&
        typeof (args as { file?: unknown }).file === 'string'
      ) {
        const args2 = args as { file: string }
        args2.file = resolveSessionCaptureFile(args2.file, sessionId, dataRoot)
      }
      const result = isPluginInstanceTool(registryName)
        ? await invokePluginTool(dataRoot, registryName, args)
        : await invokeTool(registryName, args, { runId })
      const failMsg = result.ok ? undefined : result.message
      recordResult(sessionId, runId, registryName, result.ok, failMsg)

      if (opts.settled()) return
      onEvent({
        sessionId,
        runId,
        kind: 'tool_end',
        ts: Date.now(),
        call: { name: registryName },
        ok: result.ok,
        result: result.ok ? result.value : undefined,
        message: result.ok ? undefined : result.message,
      })

      reply(
        result.ok
          ? { type: 'tool_result', callId, ok: true, value: result.value }
          : { type: 'tool_result', callId, ok: false, message: result.message },
      )
    } catch (err) {
      if (opts.settled()) return
      const errMsg = err instanceof Error ? err.message : String(err)
      recordResult(sessionId, runId, registryName, false, errMsg)
      onEvent({
        sessionId,
        runId,
        kind: 'tool_end',
        ts: Date.now(),
        call: { name: registryName },
        ok: false,
        message: errMsg,
      })

      reply({ type: 'tool_result', callId, ok: false, message: errMsg })
    }
  })
}

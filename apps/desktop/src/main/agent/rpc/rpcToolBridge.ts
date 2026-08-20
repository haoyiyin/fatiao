/**
 * Slice 5 — loopback TCP tool bridge for the RPC child.
 *
 * The RPC child registers Fatiao desktop tools via `pi -e rpcToolsExt.js`;
 * they speak tool_call/tool_result JSONL over a 127.0.0.1 ephemeral-port
 * socket (FATIAO_TOOL_BRIDGE_PORT) — NEVER over the RPC stdout channel, which
 * pi owns for its own JSONL protocol. Host side of each tool_call reuses
 * handleHostToolCall from hostRunner: identical policy (allowlist, approval,
 * circuit breaker, invocation, event synthesis) — no second policy.
 */
import { createServer, type AddressInfo, type Socket } from 'node:net'
import { listBridgedToolNames, fromApiToolName } from '../piTools'
import { parametersForRegistry } from '../toolTypebox'
import { getTool } from '../../tools/registry'
import { isPluginInstanceTool } from '../bridgePolicy'
import { getPluginToolDef, getPluginToolSchema } from '../../pluginRuntime'
import { handleHostToolCall } from '../sandbox/hostRunner'
import { ASK_USER_QUESTION_TOOL_NAME } from '../askUserTool'
import { parentExtHelloTools } from './rpcHostExt'
import {
  ASK_HEADER_MAX,
  ASK_MAX_QUESTIONS,
  ASK_OPTIONS_MAX,
  ASK_OPTIONS_MIN,
} from '../askUserNormalize'
import type { AgentEvent } from '../types'

/** Same schema as askUserTool ParamsSchema — JSON so the child never imports typebox. */
const ASK_USER_PARAMETERS = {
  type: 'object',
  required: ['questions'],
  properties: {
    questions: {
      type: 'array',
      minItems: 1,
      maxItems: ASK_MAX_QUESTIONS,
      items: {
        type: 'object',
        required: ['question', 'header', 'options'],
        properties: {
          question: { type: 'string', minLength: 1 },
          header: { type: 'string', minLength: 1, maxLength: ASK_HEADER_MAX },
          options: {
            type: 'array',
            minItems: ASK_OPTIONS_MIN,
            maxItems: ASK_OPTIONS_MAX,
            items: {
              type: 'object',
              required: ['label', 'description'],
              properties: {
                label: { type: 'string', minLength: 1, maxLength: 60 },
                description: { type: 'string', minLength: 1 },
                preview: { type: 'string' },
              },
            },
          },
          multiSelect: { type: 'boolean' },
        },
      },
    },
  },
} as const

// Hand-written JSON schemas (same style as ASK_USER_PARAMETERS) — never send
// TypeBox through hello; the child only needs the JSON Schema shape.
const AGENT_PARAMETERS = {
  type: 'object',
  required: ['name', 'prompt', 'description'],
  properties: {
    name: { type: 'string', minLength: 1 },
    prompt: { type: 'string', minLength: 1 },
    description: { type: 'string', minLength: 1 },
    run_in_background: { type: 'boolean' },
  },
} as const

const GET_SUBAGENT_RESULT_PARAMETERS = {
  type: 'object',
  required: ['agent_id'],
  properties: {
    agent_id: { type: 'string', minLength: 1 },
    wait: { type: 'boolean' },
  },
} as const

const STEER_SUBAGENT_PARAMETERS = {
  type: 'object',
  required: ['agent_id', 'message'],
  properties: {
    agent_id: { type: 'string', minLength: 1 },
    message: { type: 'string', minLength: 1 },
  },
} as const

/** Rebinds runId/onEvent/signal on a live bridge — pool reuse without respawn. */
export type RpcBridgeBindRun = (next: {
  runId: string
  onEvent: (e: unknown) => void
  signal: AbortSignal
}) => void

export async function startRpcToolBridge(opts: {
  sessionId: string
  runId: string
  dataRoot: string
  onEvent: (e: AgentEvent) => void
  signal: AbortSignal
  catalog?: 'parent' | 'child' // default 'parent' = today's behavior
  includeMemory?: boolean
  includeHarness?: boolean
}): Promise<{
  port: number
  close: () => void
  waitToolsReady: (ms?: number) => Promise<void>
  bindRun: RpcBridgeBindRun
}> {
  let resolveReady: (() => void) | undefined
  let rejectReady: ((err: Error) => void) | undefined
  let readySettled = false
  const toolsReady = new Promise<void>((resolve, reject) => {
    resolveReady = resolve
    rejectReady = reject
  })
  // close() may reject before anyone awaits waitToolsReady (e2e dispose, abort).
  toolsReady.catch(() => {
    /* expected when bridge closes first */
  })
  const tools = listBridgedToolNames().map((apiName) => {
    const registryName = fromApiToolName(apiName)
    if (isPluginInstanceTool(registryName)) {
      return {
        name: apiName,
        description:
          getPluginToolDef(opts.dataRoot, registryName)?.description ??
          `Fatiao tool: ${apiName}`,
        parameters:
          getPluginToolSchema(opts.dataRoot, registryName) ??
          ({ type: 'object', properties: {} } as Record<string, unknown>),
      }
    }
    return {
      name: apiName,
      description: getTool(registryName)?.description ?? `Fatiao tool: ${apiName}`,
      parameters: parametersForRegistry(registryName) as unknown as Record<string, unknown>,
    }
  })
  // Child catalog: bridged desktop tools only (no ask_user, no Agent trio).
  if (opts.catalog !== 'child') {
    tools.push({
      name: ASK_USER_QUESTION_TOOL_NAME,
      description:
        'Ask the user 1–4 structured questions (2–4 options each) when intent is unclear. Prefer this over guessing.',
      parameters: ASK_USER_PARAMETERS as unknown as Record<string, unknown>,
    })
    tools.push({
      name: 'Agent',
      description:
        'Spawn a subagent for a focused subtask. Prefer parallel background spawns for independent work. name = personified nickname from the subtask; description = short 3–5 word label; prompt = full brief. Returns agent_id immediately when run_in_background (default true).',
      parameters: AGENT_PARAMETERS as unknown as Record<string, unknown>,
    })
    tools.push({
      name: 'get_subagent_result',
      description:
        'Get status/output of a subagent. Set wait=true to block until queued or running agents finish.',
      parameters: GET_SUBAGENT_RESULT_PARAMETERS as unknown as Record<string, unknown>,
    })
    tools.push({
      name: 'steer_subagent',
      description: 'Inject a mid-run message into a still-running subagent to redirect work.',
      parameters: STEER_SUBAGENT_PARAMETERS as unknown as Record<string, unknown>,
    })
    tools.push(
      ...parentExtHelloTools({
        includeMemory: !!opts.includeMemory,
        includeHarness: !!opts.includeHarness,
      }),
    )
  }

  const sockets = new Set<Socket>()

  // Live run binding: rebindable per run without respawning the bridge.
  // handleHostToolCall must read these — spawn-time opts go stale on reuse.
  const live: { runId: string; onEvent: (e: unknown) => void; signal: AbortSignal } = {
    runId: opts.runId,
    onEvent: (e) => opts.onEvent(e as AgentEvent),
    signal: opts.signal,
  }
  const bindRun: RpcBridgeBindRun = (next) => {
    live.runId = next.runId
    live.onEvent = next.onEvent
    live.signal = next.signal
  }

  const server = createServer((socket) => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
    socket.on('error', () => socket.destroy())
    socket.write(JSON.stringify({ type: 'hello', tools }) + '\n')

    // LF-only manual scan — not readline (U+2028/U+2029 split risk).
    let buf = ''
    socket.on('data', (chunk: Buffer) => {
      buf += chunk.toString('utf8')
      let nl: number
      while ((nl = buf.indexOf('\n')) !== -1) {
        let line = buf.slice(0, nl)
        if (line.endsWith('\r')) line = line.slice(0, -1)
        buf = buf.slice(nl + 1)
        let msg: unknown
        try {
          msg = JSON.parse(line)
        } catch {
          continue
        }
        const m = msg as { type?: unknown; callId?: unknown; name?: unknown; args?: unknown } | null
        if (!m) continue
        if (m.type === 'tools_ready') {
          if (!readySettled) {
            readySettled = true
            resolveReady?.()
          }
          continue
        }
        if (m.type !== 'tool_call' || typeof m.callId !== 'string' || typeof m.name !== 'string') {
          continue
        }
        handleHostToolCall({
          callId: m.callId,
          name: m.name,
          args: m.args,
          sessionId: opts.sessionId,
          runId: live.runId,
          dataRoot: opts.dataRoot,
          allowSubagentTools: opts.catalog !== 'child',
          allowAskUser: opts.catalog !== 'child',
          allowHostExt: opts.catalog !== 'child',
          settled: () => live.signal.aborted,
          onEvent: live.onEvent,
          reply: (r) => {
            if (!socket.destroyed) socket.write(JSON.stringify(r) + '\n')
          },
        })
      }
    })
  })

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })

  return {
    port: (server.address() as AddressInfo).port,
    bindRun,
    waitToolsReady: (ms = 8000) =>
      new Promise<void>((resolve, reject) => {
        const t = setTimeout(() => reject(new Error(`tools_ready timed out after ${ms}ms`)), ms)
        void toolsReady.then(
          () => {
            clearTimeout(t)
            resolve()
          },
          (err) => {
            clearTimeout(t)
            reject(err)
          },
        )
      }),
    close: () => {
      if (!readySettled) {
        readySettled = true
        rejectReady?.(new Error('tool bridge closed before tools_ready'))
      }
      for (const s of sockets) s.destroy()
      sockets.clear()
      server.close()
    },
  }
}

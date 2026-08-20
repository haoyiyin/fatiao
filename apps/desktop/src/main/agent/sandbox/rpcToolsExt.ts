/**
 * Slice 5 — `pi -e rpcToolsExt.js` extension injected by Fatiao into the RPC
 * child (ELECTRON_RUN_AS_NODE=1 + cli.js). Runs INSIDE the pi process, not
 * Electron main.
 *
 * pi's jiti extension loader aliases '@earendil-works/pi-coding-agent' to its
 * own dist entry, so a plain require() works here (verified on 0.84.2).
 * Do NOT import workerPiTools.ts — it pulls host-only deps; this file keeps
 * its own small pending-map bridge (<80 lines).
 *
 * Desktop tools speak a dedicated loopback TCP channel
 * (FATIAO_TOOL_BRIDGE_PORT): tool_call/tool_result frames MUST NOT share the
 * RPC stdout JSONL channel (pi owns that stream for its own protocol).
 * Missing port → throw: fail-closed, desktop tools never silently vanish.
 */
import { connect } from 'node:net'
import { randomUUID } from 'node:crypto'
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent'
import { createBashWithHardTimeout, type PiBashFns } from '../bashGuard'
import { buildSystemPrompt } from '../systemPrompt'
import { detectShellRuntime, type ShellRuntime } from '../shellDetect'
import { buildMemoryPolicyAppendix } from '../memory/memoryPolicy'
import { formatEvolutionSubagentsForPrompt } from '../harness/harnessStore'
import { CHILD_SYSTEM_PROMPT } from '../subagent/childPrompt'

type ToolResult = { ok: boolean; value?: unknown; message?: string }

/** Compile-time-only shape; the runtime value comes from pi's own dist entry. */
type BridgeToolDef = {
  name: string
  label: string
  description: string
  parameters: unknown
  execute: (
    toolCallId: string,
    params: unknown,
    signal: AbortSignal | undefined,
  ) => Promise<{ content: Array<{ type: 'text'; text: string }>; details?: unknown }>
}

const { defineTool, createBashTool, createLocalBashOperations } = require('@earendil-works/pi-coding-agent') as {
  defineTool: (tool: BridgeToolDef) => BridgeToolDef
  createBashTool: (cwd: string, opts: { operations: import('@earendil-works/pi-coding-agent').BashOperations }) => unknown
  createLocalBashOperations: (opts?: { shellPath?: string }) => import('@earendil-works/pi-coding-agent').BashOperations
}

/** Minimal clone of workerPiTools.PendingToolBridge — same shape, no host imports. */
class ToolCallBridge {
  private buf = ''
  private socket: import('node:net').Socket | null = null
  private pending = new Map<
    string,
    {
      resolve: (r: ToolResult) => void
      reject: (err: Error) => void
      timer: ReturnType<typeof setTimeout>
    }
  >()

  attach(socket: import('node:net').Socket, onHello: (tools: HelloTool[]) => void): void {
    this.socket = socket
    socket.on('data', (c: Buffer) => this.onData(c.toString('utf8'), onHello))
    socket.on('error', () => this.rejectAll(new Error('tool bridge socket error')))
    socket.on('close', () => this.rejectAll(new Error('tool bridge closed')))
  }

  requestTool(
    name: string,
    args: unknown,
    callId: string,
    signal?: AbortSignal,
    timeoutMs = 120_000,
  ): Promise<ToolResult> {
    if (!this.socket) throw new Error('tool bridge not connected')
    this.socket.write(JSON.stringify({ type: 'tool_call', callId, name, args }) + '\n')
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(callId)
        reject(new Error(`Tool call ${callId} timed out`))
      }, timeoutMs)
      const onAbort = (): void => {
        clearTimeout(timer)
        this.pending.delete(callId)
        reject(new Error('Aborted'))
      }
      signal?.addEventListener('abort', onAbort, { once: true })
      this.pending.set(callId, {
        resolve: (r) => {
          clearTimeout(timer)
          signal?.removeEventListener('abort', onAbort)
          resolve(r)
        },
        reject: (e) => {
          clearTimeout(timer)
          signal?.removeEventListener('abort', onAbort)
          reject(e)
        },
        timer,
      })
    })
  }

  /** LF-only manual scan — not readline (U+2028 split risk). */
  private onData(text: string, onHello: (tools: HelloTool[]) => void): void {
    this.buf += text
    let nl: number
    while ((nl = this.buf.indexOf('\n')) !== -1) {
      let line = this.buf.slice(0, nl)
      if (line.endsWith('\r')) line = line.slice(0, -1)
      this.buf = this.buf.slice(nl + 1)
      let msg: { type?: unknown } | null = null
      try {
        const o = JSON.parse(line) as { type?: unknown } | null
        if (o && typeof o === 'object') msg = o
      } catch {
        /* malformed frame — drop */
      }
      if (!msg) continue
      if (msg.type === 'hello') {
        onHello((msg as { tools?: HelloTool[] }).tools ?? [])
        continue
      }
      if (msg.type !== 'tool_result') continue
      const r = msg as { callId?: unknown } & ToolResult
      if (typeof r.callId !== 'string') continue
      const entry = this.pending.get(r.callId)
      if (!entry) continue
      this.pending.delete(r.callId)
      entry.resolve({ ok: r.ok, value: r.value, message: r.message })
    }
  }

  private rejectAll(err: Error): void {
    for (const [, e] of this.pending) {
      clearTimeout(e.timer)
      e.reject(err)
    }
    this.pending.clear()
  }
}

type HelloTool = { name: string; description: string; parameters: unknown }

type AnyToolDef = Parameters<ExtensionAPI['registerTool']>[0]

const HELLO_TIMEOUT_MS = 8000

/** System prompt for the RPC child — mirrors host prompt plumbing without electron. */
async function buildRpcSystemPrompt(): Promise<string> {
  const catalog = process.env.FATIAO_RPC_CATALOG
  if (catalog === 'child') return CHILD_SYSTEM_PROMPT
  let runtime: ShellRuntime | undefined
  try { runtime = detectShellRuntime() } catch { runtime = undefined }
  const selfImproveOn = process.env.FATIAO_AGENT_SELF_IMPROVE !== '0'
  let kbs: Array<{ id: string; name: string }> = []
  try { kbs = JSON.parse(process.env.FATIAO_RPC_KBS || '[]') } catch { kbs = [] }
  if (!Array.isArray(kbs)) kbs = []
  let prompt = buildSystemPrompt(runtime, selfImproveOn, kbs)
  if (process.env.FATIAO_AGENT_MEMORY !== '0') prompt += buildMemoryPolicyAppendix()
  if (selfImproveOn) {
    const dr = process.env.FATIAO_DATA_ROOT ?? ''
    prompt += await formatEvolutionSubagentsForPrompt(dr)
  }
  return prompt
}

/** pi `await factory(api)` — wait for hello so the first prompt sees desktop tools. */
export default async function rpcToolsExtension(pi: ExtensionAPI): Promise<void> {
  const port = process.env.FATIAO_TOOL_BRIDGE_PORT
  if (!port) {
    // Fail-closed: no host bridge ⇒ desktop tools must not silently vanish.
    throw new Error('FATIAO_TOOL_BRIDGE_PORT not set — desktop tools unavailable')
  }

  const bridge = new ToolCallBridge()
  let socket: import('node:net').Socket
  const tools = await new Promise<HelloTool[]>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`tool bridge hello timed out after ${HELLO_TIMEOUT_MS}ms`)),
      HELLO_TIMEOUT_MS,
    )
    socket = connect({ host: '127.0.0.1', port: Number(port) })
    socket.once('error', (err) => {
      clearTimeout(timer)
      reject(err)
    })
    bridge.attach(socket, (helloTools) => {
      clearTimeout(timer)
      resolve(helloTools)
    })
  })

  for (const t of tools) {
    pi.registerTool(
      defineTool({
        name: t.name,
        label: t.name,
        description: t.description,
        parameters: t.parameters,
        async execute(toolCallId, params, signal) {
          const result = await bridge.requestTool(
            t.name,
            params,
            toolCallId || randomUUID(),
            signal,
          )
          if (!result.ok) {
            throw new Error(result.message || 'tool failed')
          }
          const text = result.value !== undefined ? JSON.stringify(result.value) : 'ok'
          return {
            content: [{ type: 'text' as const, text }],
            details: result.value,
          }
        },
      }) as unknown as AnyToolDef,
    )
  }

  // Reuse jiti-aliased require(pi) — do NOT import(pi) here (deadlocks get_state).
  pi.registerTool(
    createBashWithHardTimeout(process.cwd(), undefined, {
      createBashTool: createBashTool as PiBashFns['createBashTool'],
      createLocalBashOperations,
    }) as Parameters<ExtensionAPI['registerTool']>[0],
  )
  pi.on('before_agent_start', async () => ({ systemPrompt: await buildRpcSystemPrompt() }))
  // Defer past this factory's return: bindExtensions awaits us, then refreshTools.
  // Writing ready before return lets the host prompt against an empty catalog.
  setImmediate(() => {
    if (!socket!.destroyed) {
      socket!.write(JSON.stringify({ type: 'tools_ready', count: tools.length }) + '\n')
    }
  })
}

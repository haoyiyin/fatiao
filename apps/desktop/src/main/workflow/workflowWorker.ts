import * as readline from 'readline'
import { randomUUID } from 'crypto'
import { runWorkflow } from './runner'
import type { RunHandle } from './runner'
import type { WorkflowEvent } from './events'
import type { Observation } from '../tools/types'
import type { HostToWorker, WorkerToHost } from './protocol'
import { encode, parseLine } from './protocol'

const log = (...args: unknown[]) =>
  process.stderr.write(args.map(String).join(' ') + '\n')

function send(msg: WorkerToHost): void {
  process.stdout.write(encode(msg))
}

// ── Pending tool bridge ─────────────────────────────────────────────────
const pendingTools = new Map<
  string,
  {
    resolve: (result: Observation) => void
    reject: (err: Error) => void
    timer: ReturnType<typeof setTimeout>
  }
>()

let aborted = false

function resolveToolResult(callId: string, obs: Observation): void {
  const entry = pendingTools.get(callId)
  if (!entry) return
  pendingTools.delete(callId)
  clearTimeout(entry.timer)
  entry.resolve(obs)
}

function rejectAll(reason: string): void {
  for (const [, entry] of pendingTools) {
    clearTimeout(entry.timer)
    entry.reject(new Error(reason))
  }
  pendingTools.clear()
}

// ── Main ────────────────────────────────────────────────────────────────
function main(): void {
  send({ type: 'ready' })

  const rl = readline.createInterface({
    input: process.stdin,
    crlfDelay: Infinity,
  })

  let started = false
  let controller: AbortController | null = null

  rl.on('line', (line: string) => {
    const msg = parseLine(line)
    if (!msg) return

    if (msg.type === 'tool_result') {
      resolveToolResult(msg.callId, {
        ok: msg.ok,
        value: msg.value,
        message: msg.message,
      })
      return
    }

    if (msg.type === 'start') {
      if (started) {
        log('WARN: duplicate start ignored')
        return
      }
      started = true
      const { runId, doc } = msg

      controller = new AbortController()

      const runKey = doc.sessionId ?? doc.id

      const handle: RunHandle = {
        workflowId: doc.id,
        runId,
        sessionId: doc.sessionId,
        controller,
        status: 'running',
        events: [],
        startedAt: Date.now(),
      }

      const emit = (event: WorkflowEvent): boolean => {
        send({ type: 'workflow_event', event })
        return true
      }

      const invokeTool = async (toolId: string, args: unknown): Promise<Observation> => {
        const id = randomUUID()
        send({ type: 'tool_call', id, toolId, args })

        return new Promise((resolve, reject) => {
          const timer = setTimeout(() => {
            pendingTools.delete(id)
            reject(new Error(`Tool call ${toolId} timed out`))
          }, 120_000)

          pendingTools.set(id, { resolve, reject, timer })
        })
      }

      // Always real invoke — isolation is the process, tools are bridged
      runWorkflow({ doc, runKey, handle, emit, invokeTool, mode: 'real' })
        .then(() => {
          // Terminal event already emitted by runner; exit cleanly
          process.exit(0)
        })
        .catch((err) => {
          if (aborted) {
            process.exit(0)
            return
          }
          const message = err instanceof Error ? err.message : String(err)
          log('FATAL:', message)
          send({ type: 'fatal', message })
          process.exit(1)
        })

      return
    }

    if (msg.type === 'abort') {
      aborted = true
      controller?.abort()
      rejectAll('aborted')
      return
    }
  })

  rl.on('close', () => {
    process.exit(0)
  })
}

main()

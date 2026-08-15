import { createHash } from 'node:crypto'
import {
  createBashTool,
  createLocalBashOperations,
  type BashOperations,
} from '@earendil-works/pi-coding-agent'
import { Type } from 'typebox'
import { FatiaoErrorMessageZh } from '@fatiao/shared'
import { createBashFailGate, BASH_MAX_FAILURES } from './bashFailGate'

/**
 * Hard ceiling for any agent shell command — pi's bash tool has NO default
 * timeout ("optional, no default timeout"), so a `find /` runs until abort.
 * Industry baseline: Claude Code ships BASH_DEFAULT_TIMEOUT_MS=120000.
 * We force 120s when the model omits timeout and cap any model-provided value.
 */
export const BASH_HARD_TIMEOUT_SECONDS = 120

export const BASH_ESCALATION_HINT =
  "[sandbox: bash approval — when the approval policy is 'ask', each bash command pauses for user approval]"

/**
 * P7.1: generic denial line + hint appended to bash output when a worker
 * fs-jail denial reaches the model. Step 4 drops the per-mode variants (the
 * worker token is constant full-access), but the jail itself still denies
 * writes outside the workspace roots, so a generic hint is kept. Pure so the
 * selfcheck can assert the exact wording without spawning a shell.
 */
export function buildSandboxDenialText(): string {
  return `[sandbox: file access denied]\n${BASH_ESCALATION_HINT}`
}

/**
 * Jail signature from fsJail.ts (`E_SANDBOX_DENIED: write outside sandbox roots: <path>`).
 * ponytail: OS-level token denials (win32 `Access is denied` / exit 5) carry no jail
 * signature and are not detected here — add them once token e2e lands in P10.
 */
export function detectSandboxDenial(output: string): boolean {
  return (
    output.includes('E_SANDBOX_DENIED') ||
    output.includes('write outside sandbox roots')
  )
}

/**
 * P7.2c: argsHash = sha256(command) hex. The worker grant store (P7.2b) keys
 * one-shot grants on this same value, so matching is exact per command string.
 */
export function computeEscalationArgsHash(command: string): string {
  return createHash('sha256').update(command).digest('hex')
}

/** Rejection text: user rejected the escalation (no matching grant). */
export function buildRejectedEscalationText(): string {
  return 'the user rejected running this bash command'
}

/** Rejection text: worker has no grant consumer wired. */
export function buildNoApprovalChannelText(): string {
  return 'bash requires approval, but no approval channel is available'
}

/**
 * P7.2c injectable grant consumer. agentWorker (P7.2b) wires this to its
 * `consumeWorkerEscalationGrant(argsHash)` + request-to-host path — a direct
 * import here would cycle (agentWorker already imports bashGuard), so the
 * consumer flows in this way. Step 4: no mode — the approval object is the
 * whole command, so the grant only carries its TTL.
 */
export type WorkerGrantConsumer = (
  argsHash: string,
  justification: string,
) => Promise<{ expiresAt: number } | null>

let workerGrantConsumer: WorkerGrantConsumer | null = null

export function setWorkerGrantConsumer(fn: WorkerGrantConsumer): void {
  workerGrantConsumer = fn
}

export type EscalationValidationResult =
  | { ok: true }
  | { ok: false; message: string }

/**
 * P5.2 escalation args gate (Step 4): the approval object is the whole command,
 * so `sandbox_permissions` is gone. `justification` is the only model-supplied
 * escalation field and must be a non-empty string.
 */
export function validateEscalationArgs(args: unknown): EscalationValidationResult {
  const a = (args ?? {}) as Record<string, unknown>
  if (typeof a.justification !== 'string' || a.justification.trim() === '') {
    return { ok: false, message: FatiaoErrorMessageZh.E_ESCALATION_INVALID }
  }
  return { ok: true }
}

export function createBashWithHardTimeout(
  cwd: string,
  shellPath?: string,
  approve?: (command: string) => Promise<'approved' | 'rejected'>,
) {
  const base = createLocalBashOperations(shellPath ? { shellPath } : undefined)
  const gate = createBashFailGate()
  // Closure-scoped: set by execute() wrapper for the current invocation, read by
  // exec() synchronously in the same tick (createBashTool calls ops.exec before
  // its first await), so concurrent subagent runs each read their own value.
  let pendingEscalation: { justification: string } | null = null
  const operations: BashOperations = {
    async exec(command, c, opts) {
      const t =
        opts.timeout === undefined
          ? BASH_HARD_TIMEOUT_SECONDS
          : Math.min(opts.timeout, BASH_HARD_TIMEOUT_SECONDS)
      if (!gate.allow(command)) {
        opts.onData(
          Buffer.from(
            `命令已连续失败 ${BASH_MAX_FAILURES} 次，系统强制停止。请换方案或向用户报告，勿重试同一命令。\n`,
            'utf-8',
          ),
        )
        return { exitCode: 1 }
      }
      const chunks: string[] = []
      const wrapOnData = (data: Buffer) => {
        chunks.push(data.toString('utf-8'))
        opts.onData(data)
      }
      const runBase = () =>
        base.exec(command, c, { ...opts, timeout: t, onData: wrapOnData }).then((r) => {
          gate.record(command, r.exitCode)
          if (detectSandboxDenial(chunks.join(''))) {
            // Append after base output so the denial + hint land in the text
            // the model sees (pi merges stdout/stderr into a single stream).
            opts.onData(Buffer.from(`\n${buildSandboxDenialText()}\n`, 'utf-8'))
          }
          return r
        })

      // Step 5: in-proc approval gate. approve is wired only on the in-process
      // path (piSession/childSession); the worker path passes undefined and
      // relies on the escalation gate below instead.
      if (approve) {
        const decision = await approve(command)
        if (decision !== 'approved') {
          opts.onData(Buffer.from('bash 审批被拒绝，未执行\n', 'utf-8'))
          return { exitCode: 1 }
        }
      }

      // Step 4: every bash command is an approval object (worker path). Request
      // a one-shot grant from the host approval queue before running the base exec.
      const esc = pendingEscalation
      if (!esc) return runBase()

      const argsHash = computeEscalationArgsHash(command)
      if (!workerGrantConsumer) {
        opts.onData(Buffer.from(`\n${buildNoApprovalChannelText()}\n`, 'utf-8'))
        return { exitCode: 1 }
      }

      const grant = await workerGrantConsumer(argsHash, esc.justification)
      if (!grant) {
        opts.onData(Buffer.from(`\n${buildRejectedEscalationText()}\n`, 'utf-8'))
        return { exitCode: 1 }
      }
      return runBase()
    },
  }

  const tool = createBashTool(cwd, { operations })
  const execute = tool.execute
  const escalationSchema = Type.Object({
    ...tool.parameters.properties,
    justification: Type.Optional(Type.String()),
  })

  return {
    ...tool,
    description: `${tool.description} ${BASH_ESCALATION_HINT}`,
    parameters: escalationSchema,
    execute(toolCallId: string, params: unknown, signal?: AbortSignal, onUpdate?: any) {
      // Step 5: escalation is worker-only. In-process runs have no worker grant
      // consumer (setWorkerGrantConsumer is wired once in agentWorker.main());
      // their approval gate lives in operations.exec via the `approve` callback.
      if (!workerGrantConsumer) {
        return execute(toolCallId, params as never, signal, onUpdate)
      }
      const v = validateEscalationArgs(params)
      if (!v.ok) throw new Error(v.message)
      const a = (params ?? {}) as Record<string, unknown>
      pendingEscalation = { justification: a.justification as string }
      try {
        return execute(toolCallId, params as never, signal, onUpdate)
      } finally {
        pendingEscalation = null
      }
    },
  }
}

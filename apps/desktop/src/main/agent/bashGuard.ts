import { createHash } from 'node:crypto'
import {
  createBashTool,
  createLocalBashOperations,
  type BashOperations,
} from '@earendil-works/pi-coding-agent'
import { Type } from 'typebox'
import { FatiaoErrorMessageZh } from '@fatiao/shared'
import { createBashFailGate, BASH_MAX_FAILURES } from './bashFailGate'
import { resolveSandboxMode } from './sandboxToolGuards'
import {
  setActiveEscalation,
  type ActiveEscalation,
  type EscalationMode,
} from './sandbox/fsJail'
import { isWiderThan } from './approvalQueue'

/**
 * Hard ceiling for any agent shell command — pi's bash tool has NO default
 * timeout ("optional, no default timeout"), so a `find /` runs until abort.
 * Industry baseline: Claude Code ships BASH_DEFAULT_TIMEOUT_MS=120000.
 * We force 120s when the model omits timeout and cap any model-provided value.
 */
export const BASH_HARD_TIMEOUT_SECONDS = 120

export const BASH_ESCALATION_HINT =
  "[sandbox: escalation available — retry this exact command once with sandbox_permissions set to 'workspace-write' or 'danger-full-access' and a non-empty justification]"

/**
 * P7.1: deepseek-style denial line + retry hint appended to bash output when a
 * worker fs-jail denial reaches the model. Pure so the selfcheck can assert the
 * exact wording without spawning a shell.
 */
export function buildSandboxDenialText(mode: string): string {
  return `[sandbox: file access denied under ${mode} mode]\n${BASH_ESCALATION_HINT}`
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

/** deepseek rejection text: user rejected the escalation (no matching grant). */
export function buildRejectedEscalationText(mode: string): string {
  return `the user rejected escalating this command to "${mode}"`
}

/** deepseek rejection text: worker has no grant consumer wired. */
export function buildNoApprovalChannelText(mode: string): string {
  return `sandbox escalation to "${mode}" requires approval, but no approval channel is available`
}

/** deepseek rejection text: requested mode is not strictly wider than current. */
export function buildNotWiderEscalationText(
  currentMode: string,
  requestedMode: string,
): string {
  return `sandbox escalation to "${requestedMode}" is not strictly wider than this call's current "${currentMode}" mode`
}

/**
 * P7.2c injectable grant consumer. agentWorker (P7.2b) wires this to its
 * `consumeWorkerEscalationGrant(argsHash)` — a direct import here would cycle
 * (agentWorker already imports bashGuard), so the consumer flows in this way.
 */
export type WorkerGrantConsumer = (
  argsHash: string,
  requestedMode: EscalationMode,
  justification: string,
) => Promise<ActiveEscalation | null>

let workerGrantConsumer: WorkerGrantConsumer | null = null

export function setWorkerGrantConsumer(fn: WorkerGrantConsumer): void {
  workerGrantConsumer = fn
}

export type EscalationValidationResult =
  | { ok: true }
  | { ok: false; message: string }

/**
 * P5.2 escalation args gate: sandbox_permissions + justification must be
 * supplied together, sandbox_permissions must be a known mode, and
 * justification must be a non-empty string. P7 owns the grant/approval flow.
 */
export function validateEscalationArgs(args: unknown): EscalationValidationResult {
  const a = (args ?? {}) as Record<string, unknown>
  const hasPerm = a.sandbox_permissions !== undefined
  const hasJust = a.justification !== undefined
  if (hasPerm !== hasJust) {
    return { ok: false, message: FatiaoErrorMessageZh.E_ESCALATION_INVALID }
  }
  if (!hasPerm) return { ok: true }
  if (a.sandbox_permissions !== 'workspace-write' && a.sandbox_permissions !== 'danger-full-access') {
    return { ok: false, message: FatiaoErrorMessageZh.E_ESCALATION_INVALID }
  }
  if (typeof a.justification !== 'string' || a.justification.trim() === '') {
    return { ok: false, message: FatiaoErrorMessageZh.E_ESCALATION_INVALID }
  }
  return { ok: true }
}

export function createBashWithHardTimeout(cwd: string, shellPath?: string) {
  const base = createLocalBashOperations(shellPath ? { shellPath } : undefined)
  const gate = createBashFailGate()
  // P7.1: worker learns its mode from FATIAO_TOKEN_MODE (set by spawnSandboxedWorker);
  // the in-process agent has no such env → danger-full-access (no jail, no hint).
  const sandboxMode = resolveSandboxMode(
    process.env['FATIAO_TOKEN_MODE'],
    'danger-full-access',
  )
  // Closure-scoped: set by execute() wrapper for the current invocation, read by
  // exec() synchronously in the same tick (createBashTool calls ops.exec before
  // its first await), so concurrent subagent runs each read their own value.
  let pendingEscalation: { mode: EscalationMode; justification: string } | null = null
  const operations: BashOperations = {
    exec(command, c, opts) {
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
        return Promise.resolve({ exitCode: 1 })
      }
      const chunks: string[] = []
      const wrapOnData = (data: Buffer) => {
        chunks.push(data.toString('utf-8'))
        opts.onData(data)
      }
      const runBase = () =>
        base.exec(command, c, { ...opts, timeout: t, onData: wrapOnData }).then((r) => {
          gate.record(command, r.exitCode)
          if (
            sandboxMode !== 'danger-full-access' &&
            detectSandboxDenial(chunks.join(''))
          ) {
            // Append after base output so the denial + retry hint land in the text
            // the model sees (pi merges stdout/stderr into a single stream).
            opts.onData(Buffer.from(`\n${buildSandboxDenialText(sandboxMode)}\n`, 'utf-8'))
          }
          return r
        })

      // P7.2c: escalation request handling for THIS single exec only.
      const esc = pendingEscalation
      if (!esc) return runBase()

      const argsHash = computeEscalationArgsHash(command)

      const rejectEscalation = (rejection: string) => {
        opts.onData(Buffer.from(`\n${rejection}\n`, 'utf-8'))
        return Promise.resolve({ exitCode: 1 })
      }

      if (!workerGrantConsumer) {
        return rejectEscalation(buildNoApprovalChannelText(esc.mode))
      }

      return (async () => {
        const grant = await workerGrantConsumer(argsHash, esc.mode, esc.justification)
        if (!grant) {
          opts.onData(Buffer.from(`\n${buildRejectedEscalationText(esc.mode)}\n`, 'utf-8'))
          return { exitCode: 1 }
        }
        if (!isWiderThan(sandboxMode, grant.mode)) {
          opts.onData(
            Buffer.from(`\n${buildNotWiderEscalationText(sandboxMode, grant.mode)}\n`, 'utf-8'),
          )
          return { exitCode: 1 }
        }
        setActiveEscalation({ mode: grant.mode, expiresAt: grant.expiresAt })
        return runBase().finally(() => setActiveEscalation(null))
      })()
    },
  }

  const tool = createBashTool(cwd, { operations })
  const execute = tool.execute
  const escalationSchema = Type.Object({
    ...tool.parameters.properties,
    sandbox_permissions: Type.Optional(
      Type.Enum(['workspace-write', 'danger-full-access'] as const),
    ),
    justification: Type.Optional(Type.String()),
  })

  return {
    ...tool,
    description: `${tool.description} ${BASH_ESCALATION_HINT}`,
    parameters: escalationSchema,
    execute(toolCallId: string, params: unknown, signal?: AbortSignal, onUpdate?: any) {
      const v = validateEscalationArgs(params)
      if (!v.ok) throw new Error(v.message)
      const a = (params ?? {}) as Record<string, unknown>
      pendingEscalation =
        a.sandbox_permissions !== undefined
          ? {
              mode: a.sandbox_permissions as EscalationMode,
              justification: a.justification as string,
            }
          : null
      try {
        return execute(toolCallId, params as never, signal, onUpdate)
      } finally {
        pendingEscalation = null
      }
    },
  }
}

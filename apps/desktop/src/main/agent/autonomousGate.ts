/**
 * Autonomous quality gate for automations v2.
 *
 * Loop (plan §4.6): run once → gate command in session cwd → exit 0 = ok,
 * else re-feed the agent with the gate output, bounded by maxRetries and a
 * wall-clock timeout, deduped by output hash so a non-progressing loop stops
 * early.
 *
 * Electron-independent (node:child_process/crypto + zod only) so
 * autonomousGate.selfcheck.mjs runs on host node. Session cwd is injected by
 * the caller (scheduler) to avoid a value import of session/store here.
 */
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { z } from 'zod'

export const gateConfigSchema = z.object({
  command: z.string().min(1),
  maxRetries: z.number().int().min(0).max(10).optional(),
  timeoutMs: z.number().int().min(1000).max(3_600_000).optional(),
})

export type GateConfig = z.infer<typeof gateConfigSchema>

/** Shape mirrors runAgentGoal's RunAgentGoalResult (ok/fatiaoCode/message). */
export type RunGoalResult = {
  ok: boolean
  message?: string
  value?: unknown
  fatiaoCode?: string
}

export type GateExecResult = {
  exitCode: number
  stdout: string
  stderr: string
}

export type GatedGoalResult = {
  status: 'ok' | 'gate_failed' | 'run_failed'
  attempts: number
  gateOutput?: string
}

export type RunGatedGoalOpts = {
  sessionId: string
  goal: string
  gate?: GateConfig
  runOnce: (sessionId: string, goal: string) => Promise<RunGoalResult>
  execInCwd?: (
    command: string,
    cwd: string,
    timeoutMs: number,
  ) => Promise<GateExecResult>
  /** Gate command cwd. ponytail: default process.cwd(); scheduler passes the real session dir. */
  sessionCwd?: string
}

const MAX_OUTPUT = 8000

function sha256Hex(text: string): string {
  return createHash('sha256').update(text).digest('hex')
}

function truncateOutput(stdout: string, stderr: string): string {
  const combined = `${stdout}\n${stderr}`.trim()
  return combined.length > MAX_OUTPUT ? combined.slice(0, MAX_OUTPUT) : combined
}

function defaultExecInCwd(
  command: string,
  cwd: string,
  timeoutMs: number,
): Promise<GateExecResult> {
  return new Promise((resolve) => {
    execFile(
      command,
      [],
      {
        cwd,
        timeout: timeoutMs,
        shell: process.platform === 'win32',
        windowsHide: true,
        maxBuffer: 1024 * 1024,
      },
      (err, stdout, stderr) => {
        const out = stdout != null ? String(stdout) : ''
        const errOut = stderr != null ? String(stderr) : ''
        const exitCode = err ? ((err as { code?: number }).code ?? -1) : 0
        resolve({ exitCode, stdout: out, stderr: errOut })
      },
    )
  })
}

export async function runGatedGoal(opts: RunGatedGoalOpts): Promise<GatedGoalResult> {
  const { sessionId, goal, gate, runOnce, sessionCwd } = opts
  const exec = opts.execInCwd ?? defaultExecInCwd

  let attempts = 1
  const first = await runOnce(sessionId, goal)
  if (!first.ok) return { status: 'run_failed', attempts }
  if (!gate) return { status: 'ok', attempts }

  const maxRetries = gate.maxRetries ?? 2
  const timeoutMs = gate.timeoutMs ?? 300_000
  const cwd = sessionCwd ?? process.cwd()

  let prevHash: string | null = null
  const loopStart = Date.now()

  while (true) {
    const { exitCode, stdout, stderr } = await exec(gate.command, cwd, timeoutMs)
    const output = truncateOutput(stdout, stderr)

    if (exitCode === 0) {
      return { status: 'ok', attempts }
    }

    const hash = sha256Hex(output)
    if (prevHash !== null && hash === prevHash) {
      return { status: 'gate_failed', attempts, gateOutput: output }
    }
    prevHash = hash

    if (attempts > maxRetries) {
      return { status: 'gate_failed', attempts, gateOutput: output }
    }
    if (Date.now() - loopStart > timeoutMs) {
      return { status: 'gate_failed', attempts, gateOutput: output }
    }

    attempts++
    const reRun = await runOnce(
      sessionId,
      `<gate failed>\n${output}\nFix and verify, then report.`,
    )
    if (!reRun.ok) {
      return { status: 'run_failed', attempts }
    }
  }
}

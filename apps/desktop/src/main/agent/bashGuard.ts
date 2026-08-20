import { spawn } from 'node:child_process'
import { accessSync, constants, existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import type { BashOperations } from '@earendil-works/pi-coding-agent'
import { createBashFailGate, BASH_MAX_FAILURES } from './bashFailGate'

/** Restricted-token Git Bash/MSYS cannot create \\BaseNamedObjects (0xC0000022). */
function resolveSandboxCmdPath(): string | undefined {
  if (process.platform !== 'win32') return undefined
  if (!process.env.FATIAO_FS_ROOTS) return undefined
  const comspec = process.env.ComSpec || process.env.COMSPEC
  if (comspec && existsSync(comspec)) return comspec
  const fallback = 'C:\\Windows\\System32\\cmd.exe'
  return existsSync(fallback) ? fallback : undefined
}

/** argv after cmd.exe — pi getShellConfig always uses `-c`, which cmd treats as interactive. */
export function cmdExecArgv(command: string): string[] {
  return ['/d', '/s', '/c', command]
}

function createCmdOperations(cmdPath: string): BashOperations {
  return {
    async exec(command, cwd, { onData, signal, timeout, env }) {
      if (signal?.aborted) throw new Error('aborted')
      try {
        accessSync(cwd, constants.F_OK)
      } catch {
        throw new Error(`Working directory does not exist: ${cwd}\nCannot execute bash commands.`)
      }
      const child = spawn(cmdPath, cmdExecArgv(command), {
        cwd,
        env: env ?? process.env,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      })
      let timedOut = false
      const timeoutMs = timeout !== undefined ? timeout * 1000 : undefined
      const onAbort = () => {
        try {
          child.kill()
        } catch {
          /* ignore */
        }
      }
      let timeoutHandle: ReturnType<typeof setTimeout> | undefined
      if (timeoutMs !== undefined) {
        timeoutHandle = setTimeout(() => {
          timedOut = true
          onAbort()
        }, timeoutMs)
      }
      if (signal) {
        if (signal.aborted) onAbort()
        else signal.addEventListener('abort', onAbort, { once: true })
      }
      child.stdout?.on('data', onData)
      child.stderr?.on('data', onData)
      try {
        const exitCode = await new Promise<number>((resolve, reject) => {
          child.on('error', reject)
          child.on('close', (code) => resolve(code ?? 1))
        })
        if (signal?.aborted) throw new Error('aborted')
        if (timedOut) throw new Error(`timeout:${timeout}`)
        return { exitCode }
      } finally {
        if (timeoutHandle) clearTimeout(timeoutHandle)
        if (signal) signal.removeEventListener('abort', onAbort)
      }
    },
  }
}

// Host (Electron CJS): pi is ESM-only — require() throws, so preload via import().
// RPC child (jiti aliases the package): require() works. Do NOT import() there —
// jiti is already loading this extension from inside pi, and import(pi) deadlocks
// get_state (probe timeout, empty stderr).
let piBashTools: typeof import('@earendil-works/pi-coding-agent') | null = null
const nodeRequire = createRequire(__filename)
function tryRequirePi(): typeof import('@earendil-works/pi-coding-agent') | null {
  try {
    return nodeRequire('@earendil-works/pi-coding-agent') as typeof import('@earendil-works/pi-coding-agent')
  } catch {
    return null
  }
}
if (!process.env.FATIAO_TOOL_BRIDGE_PORT) {
  void import('@earendil-works/pi-coding-agent').then((m) => {
    piBashTools = m
  })
}

/** Explicit await for callers that must guarantee pi is loaded before first use. */
export async function ensurePiBashTools(): Promise<void> {
  if (piBashTools) return
  piBashTools = tryRequirePi() ?? (await import('@earendil-works/pi-coding-agent'))
}

function getPiBashTools() {
  if (!piBashTools) {
    throw new Error(
      'pi-coding-agent not loaded yet — createBashWithHardTimeout ran before module init',
    )
  }
  return piBashTools
}

/**
 * Hard ceiling for any agent shell command — pi's bash tool has NO default
 * timeout ("optional, no default timeout"), so a `find /` runs until abort.
 * Industry baseline: Claude Code ships BASH_DEFAULT_TIMEOUT_MS=120000.
 * We force 120s when the model omits timeout and cap any model-provided value.
 */
export const BASH_HARD_TIMEOUT_SECONDS = 120

/**
 * Bare denial line appended to bash output when a worker fs-jail denial
 * reaches the model. Pure so the selfcheck can assert the exact wording
 * without spawning a shell.
 */
export function buildSandboxDenialText(): string {
  return '[sandbox: file access denied]'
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

export type PiBashFns = {
  createBashTool: (cwd: string, opts: { operations: BashOperations }) => unknown
  createLocalBashOperations: (opts?: { shellPath?: string }) => BashOperations
}

export function createBashWithHardTimeout(
  cwd: string,
  shellPath?: string,
  piFns?: PiBashFns,
) {
  const { createBashTool, createLocalBashOperations } = piFns ?? getPiBashTools()
  // Restricted-token Git Bash dies 0xC0000022; FATIAO_FS_ROOTS ⇒ cmd.exe /d /s /c.
  const cmdPath = resolveSandboxCmdPath()
  const base = cmdPath
    ? createCmdOperations(cmdPath)
    : createLocalBashOperations(shellPath ? { shellPath } : undefined)
  const gate = createBashFailGate()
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
      return base.exec(command, c, { ...opts, timeout: t, onData: wrapOnData }).then((r) => {
        gate.record(command, r.exitCode)
        if (detectSandboxDenial(chunks.join(''))) {
          // Append after base output so the denial line lands in the text
          // the model sees (pi merges stdout/stderr into a single stream).
          opts.onData(Buffer.from(`\n${buildSandboxDenialText()}\n`, 'utf-8'))
        }
        return r
      })
    },
  }

  return createBashTool(cwd, { operations })
}

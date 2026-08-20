import type { BashOperations } from '@earendil-works/pi-coding-agent'
import { createBashFailGate, BASH_MAX_FAILURES } from './bashFailGate'

// Phase 1 peel: pi is ESM-only (require() throws ERR_REQUIRE_ESM). Preload at
// module init so createBashWithHardTimeout stays sync — it is called inline in
// extension factories, and every call site (rpc child / host-bridged tools /
// childSession factories arm) primes the pi module before running its factories.
let piBashTools: typeof import('@earendil-works/pi-coding-agent') | null = null
void import('@earendil-works/pi-coding-agent').then((m) => {
  piBashTools = m
})

/** Explicit await for callers that must guarantee pi is loaded before first use. */
export async function ensurePiBashTools(): Promise<void> {
  if (piBashTools) return
  piBashTools = await import('@earendil-works/pi-coding-agent')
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

export function createBashWithHardTimeout(cwd: string, shellPath?: string) {
  const { createBashTool, createLocalBashOperations } = getPiBashTools()
  const base = createLocalBashOperations(shellPath ? { shellPath } : undefined)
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

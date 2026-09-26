import { spawn } from 'node:child_process'
import { accessSync, constants, existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import type { BashOperations } from '@earendil-works/pi-coding-agent'
import { createBashFailGate, BASH_MAX_FAILURES } from './bashFailGate'

/** Resolve cmd.exe path without FATIAO_FS_ROOTS gate (ComSpec → fallback). */
export function resolveCmdExePath(): string | undefined {
  if (process.platform !== 'win32') return undefined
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

// Electron CJS extra entries (main + agentWorker) are CJS; pi is ESM-only
// so preload via import(). CJS host AND agentWorker extra entry both need await import().
let piBashTools: typeof import('@earendil-works/pi-coding-agent') | null = null
const nodeRequire = createRequire(__filename)
function tryRequirePi(): typeof import('@earendil-works/pi-coding-agent') | null {
  try {
    return nodeRequire('@earendil-works/pi-coding-agent') as typeof import('@earendil-works/pi-coding-agent')
  } catch {
    return null
  }
}
void import('@earendil-works/pi-coding-agent').then((m) => {
  piBashTools = m
})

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

// ── MSYS sandbox crash detection + fallback ──

const MSYS_CRASH_SIGNS = ['NtCreateDirectoryObject', 'msys-2.0', 'BaseNamedObjects']
// 3221225477 = 0xC0000005 STATUS_ACCESS_VIOLATION — Windows 报告 bash.exe 进程崩溃的 exit code；
// stderr 内文本的 0xC0000022 (STATUS_ACCESS_DENIED) 是 NtCreateDirectoryObject 被拒的内因，不是 exit code。
const CRASH_EXIT_05 = 3221225477 // 0xC0000005 STATUS_ACCESS_VIOLATION
const CRASH_EXIT_22 = 3221225506 // 0xC0000022 STATUS_ACCESS_DENIED (defensive: token-restricted exit)
const CRASH_EXIT_142 = 3221225794 // 0xC0000142 DLL_INIT_FAILED

export function detectMsysSandboxCrash(output: string, exitCode: number | null | undefined): boolean {
  if (exitCode !== CRASH_EXIT_05 && exitCode !== CRASH_EXIT_22 && exitCode !== CRASH_EXIT_142) return false
  // Signature path: bash.exe spewed the MSYS fatal text before dying.
  if (MSYS_CRASH_SIGNS.some((s) => output.includes(s))) return true
  // Bare child-init crash: the token blocks the shell before it can print
  // anything, so a known crash exit code with empty/whitespace output still
  // counts. A normal command failure (exit 1 with output) never reaches here.
  return output.trim() === ''
}

export function buildMsysFallbackText(): string {
  return '⚠ Git bash 在当前沙箱不可用（进程崩溃/访问受限），已自动改用 cmd.exe；后续命令请用 cmd 语法 (dir/type/echo)，勿用 POSIX (ls/cat/grep)。'
}

/**
 * cmd.exe fallback ALSO failed to initialise — the sandbox token blocks every
 * shell. Actionable guidance, not a fake "fallback worked" annotation.
 */
export function buildMsysFallbackCrashText(): string {
  return (
    '⚠ cmd.exe 备用通道也返回崩溃特征：沙箱令牌下 Git Bash 与 cmd.exe 都无法启动（子进程初始化失败）。' +
    '可选方案：安装 Git Bash；或将本次任务改为非沙箱运行（设置 → 沙箱）。' +
    '注意以管理员身份运行本应用会让该问题更严重，请勿提权。'
  )
}

function fallbackEnabled(): boolean {
  return process.env.FATIAO_BASH_CMD_FALLBACK !== '0'
}

// Module-level memo: once Git bash crashes, subsequent calls go straight to cmd.
let gitBashCrashed = false
export function __resetGitBashCrashedForTest(): void {
  gitBashCrashed = false
}
export function __setGitBashCrashedForTest(v: boolean): void {
  gitBashCrashed = v
}
export function __isGitBashCrashedForTest(): boolean {
  return gitBashCrashed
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
  const gate = createBashFailGate()

  // Helper to build base ops (for fallback path, memo path, or normal path)
  const getBaseOps = (): BashOperations =>
    createLocalBashOperations(shellPath ? { shellPath } : undefined)

  const getCmdOps = (): BashOperations | null => {
    const cmdPath = resolveCmdExePath()
    return cmdPath ? createCmdOperations(cmdPath) : null
  }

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

      // Memo: if we already know bash is broken, go straight to cmd
      // ponytail: unified with non-memo path — buffer first, annotate only after confirming cmd didn't double-crash
      if (gitBashCrashed && fallbackEnabled()) {
        const cmdOps = getCmdOps()
        if (cmdOps) {
          const fbChunks: string[] = []
          const fbBuffers: Buffer[] = []
          const fbWrapOnData = (data: Buffer) => {
            fbChunks.push(data.toString('utf-8'))
            fbBuffers.push(data)
          }
          let r: { exitCode: number | null }
          try {
            r = await cmdOps.exec(command, c, { ...opts, timeout: t, onData: fbWrapOnData })
          } catch (e) {
            if (e instanceof Error && /^(timeout:|aborted$|Working directory)/.test(e.message)) {
              for (const b of fbBuffers) opts.onData(b)
              throw e
            }
            return { exitCode: 1 }
          }
          const fbOutput = fbChunks.join('')
          if (detectMsysSandboxCrash(fbOutput, r.exitCode)) {
            gitBashCrashed = false
            opts.onData(Buffer.from(`\n${buildMsysFallbackCrashText()}\n`, 'utf-8'))
            for (const b of fbBuffers) opts.onData(b)
            return r
          }
          opts.onData(Buffer.from(`${buildMsysFallbackText()}\n`, 'utf-8'))
          for (const b of fbBuffers) opts.onData(b)
          gate.record(command, r.exitCode)
          if (detectSandboxDenial(fbOutput)) {
            opts.onData(Buffer.from(`\n${buildSandboxDenialText()}\n`, 'utf-8'))
          }
          return r
        }
      }

      const base = getBaseOps()
      const chunks: string[] = []
      const wrapOnData = (data: Buffer) => {
        chunks.push(data.toString('utf-8'))
        opts.onData(data)
      }
      const r = await base.exec(command, c, { ...opts, timeout: t, onData: wrapOnData })
      gate.record(command, r.exitCode)

      const output = chunks.join('')
      if (detectSandboxDenial(output)) {
        opts.onData(Buffer.from(`\n${buildSandboxDenialText()}\n`, 'utf-8'))
      }

      // Check for MSYS sandbox crash — fallback to cmd
      if (fallbackEnabled() && detectMsysSandboxCrash(output, r.exitCode)) {
        const cmdOps = getCmdOps()
        if (cmdOps) {
          // Buffer fallback output; only stream + annotate if not double-crash
          const fbChunks: string[] = []
          const fbBuffers: Buffer[] = []
          const fbWrapOnData = (data: Buffer) => {
            fbChunks.push(data.toString('utf-8'))
            fbBuffers.push(data)
          }
          let fbResult: { exitCode: number | null }
          try {
            fbResult = await cmdOps.exec(command, c, { ...opts, timeout: t, onData: fbWrapOnData })
          } catch {
            return r as { exitCode: number | null }
          }
          const fbOutput = fbChunks.join('')
          if (detectMsysSandboxCrash(fbOutput, fbResult.exitCode)) {
            // Both shells crashed: keep both raw outputs, never set the memo,
            // and give the model an actionable next step.
            opts.onData(Buffer.from(`\n${buildMsysFallbackCrashText()}\n`, 'utf-8'))
            for (const b of fbBuffers) opts.onData(b)
            return r
          }
          gitBashCrashed = true
          // Annotate before replaying buffered fallback output so toolResult is前置
          opts.onData(Buffer.from(`${buildMsysFallbackText()}\n`, 'utf-8'))
          for (const b of fbBuffers) opts.onData(b)
          if (detectSandboxDenial(fbOutput)) {
            opts.onData(Buffer.from(`\n${buildSandboxDenialText()}\n`, 'utf-8'))
          }
          gate.record(command, fbResult.exitCode)
          return fbResult
        }
      }

      return r
    },
  }

  return createBashTool(cwd, { operations })
}

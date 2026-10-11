import { spawn } from 'node:child_process'
import { accessSync, constants, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createRequire } from 'node:module'
import type { BashOperations } from '@earendil-works/pi-coding-agent'
import { createBashFailGate, BASH_MAX_FAILURES } from './bashFailGate'
import {
  buildShellCandidates,
  buildShellFloorText,
  buildShellSwitchText,
  isResolvableShellPath,
  resolveCmdExePath,
  resolveFloorLocale,
  shellArgv,
  shellToolDescriptionNote,
  type ShellCandidate,
  type ShellKind,
} from './shellLadder'

// Kept exported at the historical path (selfchecks import it from here).
export { resolveCmdExePath }

/** argv after cmd.exe — pi getShellConfig always uses `-c`, which cmd treats as interactive. */
export function cmdExecArgv(command: string): string[] {
  return shellArgv('cmd', command)
}

/**
 * Spawn a non-bash shell (cmd / PowerShell) with the argv its CLI expects.
 * Used both as the picked shell when the machine has no bash and as the
 * fallback target when a shell cannot start.
 */
function createSpawnOperations(cand: ShellCandidate): BashOperations {
  return {
    async exec(command, cwd, { onData, signal, timeout, env }) {
      if (signal?.aborted) throw new Error('aborted')
      try {
        accessSync(cwd, constants.F_OK)
      } catch {
        throw new Error(`Working directory does not exist: ${cwd}\nCannot execute bash commands.`)
      }
      const child = spawn(cand.path, shellArgv(cand.kind, command), {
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

/**
 * UI locale for floor / switch / fail-stop text.
 *
 * Worker is a separate process and cannot import tray.ts (electron). TitleBar
 * already pushes locale via tray:setLocale; tray.ts mirrors it to
 * FATIAO_UI_LOCALE and `<FATIAO_DATA_ROOT>/ui-locale`. File wins over a stale
 * spawn-time env so a mid-session language switch reaches a resident worker.
 * Default zh keeps existing asserts green.
 */
export function readUiLocale(): string {
  const dr = process.env.FATIAO_DATA_ROOT
  if (dr) {
    try {
      const fromFile = readFileSync(join(dr, 'ui-locale'), 'utf8').trim()
      if (fromFile) return fromFile
    } catch {
      /* file missing / unreadable → env / default */
    }
  }
  return process.env.FATIAO_UI_LOCALE || 'zh'
}

export function buildMsysFallbackText(locale: string = 'zh'): string {
  return resolveFloorLocale(locale) === 'en'
    ? '⚠ Git Bash is unavailable in this sandbox (process crash / access denied); switched to cmd.exe. Use cmd syntax (dir/type/echo) from here, not POSIX (ls/cat/grep).'
    : '⚠ Git bash 在当前沙箱不可用（进程崩溃/访问受限），已自动改用 cmd.exe；后续命令请用 cmd 语法 (dir/type/echo)，勿用 POSIX (ls/cat/grep)。'
}

/**
 * cmd.exe fallback ALSO failed to initialise — the sandbox token blocks every
 * shell. Actionable guidance, not a fake "fallback worked" annotation.
 */
export function buildMsysFallbackCrashText(locale: string = 'zh'): string {
  return resolveFloorLocale(locale) === 'en'
    ? '⚠ cmd.exe fallback also returned a crash signature: neither Git Bash nor cmd.exe can start under the sandbox token (child-process init failed). Options: install Git Bash; or run this task unsandboxed (Settings → Sandbox). Running the app as Administrator makes this worse — do not elevate.'
    : (
      '⚠ cmd.exe 备用通道也返回崩溃特征：沙箱令牌下 Git Bash 与 cmd.exe 都无法启动（子进程初始化失败）。' +
      '可选方案：安装 Git Bash；或将本次任务改为非沙箱运行（设置 → 沙箱）。' +
      '注意以管理员身份运行本应用会让该问题更严重，请勿提权。'
    )
}

export function buildFailStopText(locale: string = 'zh'): string {
  return resolveFloorLocale(locale) === 'en'
    ? `Command failed ${BASH_MAX_FAILURES} times in a row; the system stopped it. Change approach or report to the user — do not retry the same command.\n`
    : `命令已连续失败 ${BASH_MAX_FAILURES} 次，系统强制停止。请换方案或向用户报告，勿重试同一命令。\n`
}

function fallbackEnabled(): boolean {
  return process.env.FATIAO_BASH_CMD_FALLBACK !== '0'
}

// Module-level memo: the ladder's FIRST rung is known-broken in this process
// (historically Git Bash under the sandbox token) → later calls start one step
// down instead of paying the crash again. Cleared when the whole ladder fails.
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

export type ShellLadderOption = {
  platform?: NodeJS.Platform
  pwshPath?: string | null
  windowsPowerShellPath?: string | null
  cmdPath?: string | null
}

/**
 * The bash tool, backed by the best shell this machine actually has.
 *
 * Shell selection is the N1 fix: pi resolves the shell at exec time and throws
 * `No bash shell found` on Windows without Git Bash, so the tool was dead there.
 * We own the operations, so we walk our own ladder (git-bash → pwsh →
 * powershell → cmd) and advance on evidence that a shell cannot start.
 */
export function createBashWithHardTimeout(
  cwd: string,
  shellPath?: string,
  piFns?: PiBashFns,
  ladderOpts?: ShellLadderOption,
) {
  const { createBashTool, createLocalBashOperations } = piFns ?? getPiBashTools()
  const gate = createBashFailGate()
  const isWin = (ladderOpts?.platform ?? process.platform) === 'win32'
  const candidates = buildShellCandidates({ ...ladderOpts, preferredShell: shellPath ?? null })
  const preferred = candidates[0]
  // One-time per session: tell the model which shell it got when there is no bash.
  let floorNoted = false

  const opsFor = (c: ShellCandidate): BashOperations =>
    c.kind === 'git-bash' || c.kind === 'posix'
      ? createLocalBashOperations(isResolvableShellPath(c.path) ? { shellPath: c.path } : undefined)
      : createSpawnOperations(c)

  /** Memo = the Git Bash candidate is known-broken process-wide → start one step down. */
  const memoApplies = (): boolean =>
    gitBashCrashed && fallbackEnabled() && preferred.kind === 'git-bash'

  const loc = (): string => readUiLocale()
  const switchText = (from: ShellKind, to: ShellKind): string =>
    from === 'git-bash' && to === 'cmd'
      ? buildMsysFallbackText(loc())
      : buildShellSwitchText(from, to, loc())

  const operations: BashOperations = {
    async exec(command, c, opts) {
      const t =
        opts.timeout === undefined
          ? BASH_HARD_TIMEOUT_SECONDS
          : Math.min(opts.timeout, BASH_HARD_TIMEOUT_SECONDS)

      if (!gate.allow(command)) {
        opts.onData(Buffer.from(buildFailStopText(readUiLocale()), 'utf-8'))
        return { exitCode: 1 }
      }

      // One shell attempt. `held` buffers output whenever a hint must be printed
      // first, so the annotation can never end up after the command's own output.
      type Attempt = { exitCode: number | null; output: string; threw: unknown; held: Buffer[] }
      const attempt = async (cand: ShellCandidate, buffered: boolean): Promise<Attempt> => {
        const chunks: string[] = []
        const held: Buffer[] = []
        const onChunk = (data: Buffer): void => {
          chunks.push(data.toString('utf-8'))
          if (buffered) held.push(data)
          else opts.onData(data)
        }
        try {
          const r = await opsFor(cand).exec(command, c, { ...opts, timeout: t, onData: onChunk })
          return { exitCode: r.exitCode, output: chunks.join(''), threw: null, held }
        } catch (e) {
          return { exitCode: null, output: chunks.join(''), threw: e, held }
        }
      }
      const flush = (a: Attempt): void => {
        for (const b of a.held) opts.onData(b)
      }
      const say = (text: string | null): void => {
        if (text) opts.onData(Buffer.from(`${text}\n`, 'utf-8'))
      }

      let i = memoApplies() ? 1 : 0
      let prevKind: ShellKind | null = null
      let first: Attempt | null = null

      for (;;) {
        const cand = candidates[i]
        const floorHint =
          !prevKind && i === 0 && isWin && !floorNoted && !!shellToolDescriptionNote(cand.kind)
        const hint = prevKind
          ? switchText(prevKind, cand.kind)
          : i > 0
            ? switchText(preferred.kind, cand.kind)
            : floorHint
              ? buildShellFloorText(cand.kind, loc())
              : null
        if (floorHint) floorNoted = true

        const res = await attempt(cand, hint !== null)
        if (first === null) first = res

        if (res.threw) {
          const msg = res.threw instanceof Error ? res.threw.message : String(res.threw)
          // timeout/abort/missing-cwd are the command's fault, not the shell's.
          const shellDidNotStart = !/^(timeout:|aborted$|Working directory)/.test(msg)
          // A user abort is not a command failure — never feed it to the breaker.
          if (!/^aborted$/.test(msg)) gate.record(command, 1)
          if (shellDidNotStart && fallbackEnabled() && i + 1 < candidates.length) {
            if (i === 0) gitBashCrashed = true
            prevKind = cand.kind
            i++
            continue
          }
          say(hint)
          flush(res)
          throw res.threw
        }

        const crashed = detectMsysSandboxCrash(res.output, res.exitCode)
        if (crashed && fallbackEnabled() && i + 1 < candidates.length) {
          if (i === 0) gitBashCrashed = true
          prevKind = cand.kind
          i++
          continue
        }
        if (crashed && i > 0) {
          gitBashCrashed = false
          if (isWin) {
            // Every shell we tried failed to start (memo start counts as tried).
            say(buildMsysFallbackCrashText(loc()))
            flush(res)
            return { exitCode: (first ?? res).exitCode }
          }
        }

        say(hint)
        flush(res)
        gate.record(command, res.exitCode)
        if (detectSandboxDenial(res.output)) say(buildSandboxDenialText())
        return { exitCode: res.exitCode }
      }
    },
  }

  const tool = createBashTool(cwd, { operations }) as { description?: string }
  const descNote = shellToolDescriptionNote(preferred.kind, loc())
  if (isWin && descNote && typeof tool?.description === 'string') {
    tool.description = `${tool.description}\n\n${descNote}`
  }
  return tool
}

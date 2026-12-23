import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { AsyncLocalStorage } from 'node:async_hooks'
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
import { readUiLocale } from './uiLocale'
import { buildSecretVariants, redactSecrets, REDACTION_MARKER } from '../bots/credentials/redact'

// Kept exported at the historical path (selfchecks import it from here).
export { resolveCmdExePath }

/** argv after cmd.exe — pi getShellConfig always uses `-c`, which cmd treats as interactive. */
export function cmdExecArgv(command: string): string[] {
  return shellArgv('cmd', command)
}

/** Max wait for the stdout/stderr pipes to fall idle after the shell exits. */
export const SPAWN_EXIT_STDIO_GRACE_MS = 400

/**
 * Kill the whole process tree of a shell spawn (not just the direct child).
 * The wedged case is `cmd /c start notepad`: the shell (cmd.exe) exits, but the
 * detached GRANDCHILD (notepad.exe) holds the inherited stdout/stderr write
 * handles, so waiting for the pipes to close blocks forever and the whole bash
 * channel looks dead. taskkill /T kills descendants; the sync form is
 * deliberate: it must finish before we resolve the promise and stop reading.
 */
function killTree(pid: number | undefined): void {
  if (!pid) return
  try {
    if (process.platform === 'win32') {
      spawnSync('taskkill', ['/F', '/T', '/PID', String(pid)], {
        stdio: 'ignore',
        windowsHide: true,
        timeout: 5_000,
      })
    } else {
      // own group (detached: true below) → negative pid kills the group
      try {
        process.kill(-pid, 'SIGKILL')
      } catch {
        process.kill(pid, 'SIGKILL')
      }
    }
  } catch {
    /* already dead */
  }
}

/**
 * Wait for the shell to terminate without hanging on inherited stdio.
 *
 * Mirrors pi's `waitForChildProcess` semantics (child-process.js, pi#5303):
 * resolve when 'close' arrives, or after 'exit' once the pipes fall idle for
 * the grace window (re-armed on every chunk). A detached grandchild that never
 * writes (the #124 notepad case) therefore releases the call ~400ms after the
 * shell exits, instead of wedging the channel forever.
 *
 * On top of pi's semantics this adds the missing kill paths: the command
 * deadline and an abort both kill the whole TREE (pi's `child.kill()` only
 * reaches the direct shell, leaving the grandchild and its inherited handles
 * behind), and each arms a fallback finalize so the call still returns even if
 * a foreign process keeps a pipe handle open.
 */
function waitForShellExit(
  child: ChildProcess,
  opts: {
    timeoutMs?: number
    signal?: AbortSignal
    /** Called when the command deadline fires, before the tree kill. */
    onTimeoutKill: () => void
  },
): Promise<number | null> {
  return new Promise<number | null>((resolve, reject) => {
    let settled = false
    let exited = false
    let exitCode: number | null = null
    let postExitTimer: ReturnType<typeof setTimeout> | undefined
    let killTimer: ReturnType<typeof setTimeout> | undefined
    let killFallbackTimer: ReturnType<typeof setTimeout> | undefined
    let stdoutEnded = child.stdout === null
    let stderrEnded = child.stderr === null

    const cleanup = () => {
      if (postExitTimer) clearTimeout(postExitTimer)
      if (killTimer) clearTimeout(killTimer)
      if (killFallbackTimer) clearTimeout(killFallbackTimer)
      child.removeListener('close', onClose)
      child.removeListener('exit', onExit)
      child.removeListener('error', onError)
      child.stdout?.removeListener('data', onData)
      child.stderr?.removeListener('data', onData)
      child.stdout?.removeListener('end', onStdoutEnd)
      child.stderr?.removeListener('end', onStderrEnd)
      opts.signal?.removeEventListener('abort', onAbort)
    }
    const finalize = (code: number | null) => {
      if (settled) return
      settled = true
      cleanup()
      // Release our read side so the fd cannot leak past the call; the write
      // side in a surviving grandchild only sees EPIPE (pi does the same).
      child.stdout?.destroy()
      child.stderr?.destroy()
      resolve(code)
    }
    const maybeFinalizeAfterExit = () => {
      if (!exited || settled) return
      if (stdoutEnded && stderrEnded) finalize(exitCode)
    }
    const armIdle = () => {
      if (postExitTimer) clearTimeout(postExitTimer)
      postExitTimer = setTimeout(() => finalize(exitCode), SPAWN_EXIT_STDIO_GRACE_MS)
    }
    const onData = () => {
      if (exited && !settled) armIdle() // still writing → keep reading, defer
    }
    const onStdoutEnd = () => {
      stdoutEnded = true
      maybeFinalizeAfterExit()
    }
    const onStderrEnd = () => {
      stderrEnded = true
      maybeFinalizeAfterExit()
    }
    const onExit = (code: number | null) => {
      exited = true
      exitCode = code
      maybeFinalizeAfterExit()
      if (!settled) armIdle()
    }
    const onError = (err: Error) => {
      if (settled) return
      settled = true
      cleanup()
      reject(err)
    }
    const onClose = (code: number | null) => finalize(code ?? exitCode ?? 1)
    const onAbort = () => {
      // Kill the whole tree; resolve after a short grace unless close already
      // fired — a kill must never leave the call hanging on a held pipe.
      killTree(child.pid)
      killFallbackTimer = setTimeout(() => finalize(exitCode), SPAWN_EXIT_STDIO_GRACE_MS * 2)
    }

    child.once('close', onClose)
    child.once('exit', onExit)
    child.once('error', onError)
    child.stdout?.on('data', onData)
    child.stderr?.on('data', onData)
    child.stdout?.once('end', onStdoutEnd)
    child.stderr?.once('end', onStderrEnd)

    // Command-level timeout: kill the TREE (not just the shell). If the kill
    // still leaves the pipes held (some foreign process kept a handle), resolve
    // anyway after a grace so the caller surfaces `timeout:` instead of hanging.
    if (opts.timeoutMs !== undefined && opts.timeoutMs > 0) {
      killTimer = setTimeout(() => {
        opts.onTimeoutKill()
        killFallbackTimer = setTimeout(() => finalize(exitCode), SPAWN_EXIT_STDIO_GRACE_MS * 2)
      }, opts.timeoutMs)
    }
    if (opts.signal) {
      if (opts.signal.aborted) onAbort()
      else opts.signal.addEventListener('abort', onAbort, { once: true })
    }
  })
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
        // New process group on POSIX so killTree(-pid) can reap descendants.
        detached: process.platform !== 'win32',
      })
      let timedOut = false
      const timeoutMs = timeout !== undefined ? timeout * 1000 : undefined
      const timeouts = () => {
        timedOut = true
        // Kill the TREE (not just the shell): a spawned console app holding the
        // inherited pipes is what wedges the channel (issue #124).
        killTree(child.pid)
      }
      child.stdout?.on('data', onData)
      child.stderr?.on('data', onData)
      try {
        const exitCode = await waitForShellExit(child, { timeoutMs, signal, onTimeoutKill: timeouts })
        if (signal?.aborted) throw new Error('aborted')
        if (timedOut) throw new Error(`timeout:${timeout}`)
        return { exitCode }
      } finally {
        /* listeners are removed inside waitForShellExit's cleanup */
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
// Best-effort eager load (the first bash tool call awaits ensurePiBashTools).
// `.catch` is load-bearing: on a broken/partial install this import rejects and
// an unhandled rejection takes the whole main process down before any run.
void import('@earendil-works/pi-coding-agent')
  .then((m) => {
    piBashTools = m
  })
  .catch(() => {
    /* keep the lazy path in ensurePiBashTools as the real loader */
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

export { readUiLocale } from './uiLocale'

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

/** Host-side resolver for `bash.credentialIds` (API key Channel B). */
export type BashCredentialResolver = (
  credentialIds: readonly string[],
) => Promise<
  | { ok: true; env: Record<string, string>; secrets: string[] }
  | { ok: false; error: string }
>

type BashCredentialRuntime = {
  extraEnv: Record<string, string>
  secrets: string[]
}

const bashCredentialAls = new AsyncLocalStorage<BashCredentialRuntime>()

/**
 * Streaming secret scrubber for `onData` chunks: holds back the longest
 * variant's overlap so a secret split across two OS pipe chunks is still
 * replaced with `[REDACTED]`.
 */
class StreamSecretRedactor {
  private readonly variants: string[]
  private readonly maxLen: number
  private pending = ''

  constructor(private readonly secrets: readonly string[]) {
    this.variants = buildSecretVariants(secrets)
    this.maxLen = this.variants.reduce((max, v) => Math.max(max, v.length), 0)
  }

  feed(data: Buffer): Buffer {
    if (this.variants.length === 0) return data
    this.pending += data.toString('utf8')
    let out = ''
    for (;;) {
      let hitIdx = -1
      let hitVar = ''
      for (const variant of this.variants) {
        const idx = this.pending.indexOf(variant)
        if (idx >= 0 && (hitIdx < 0 || idx < hitIdx || (idx === hitIdx && variant.length > hitVar.length))) {
          hitIdx = idx
          hitVar = variant
        }
      }
      if (hitIdx >= 0) {
        out += this.pending.slice(0, hitIdx) + REDACTION_MARKER
        this.pending = this.pending.slice(hitIdx + hitVar.length)
        continue
      }
      const keep = Math.max(0, this.maxLen - 1)
      if (this.pending.length > keep) {
        const emitLen = this.pending.length - keep
        out += this.pending.slice(0, emitLen)
        this.pending = this.pending.slice(emitLen)
      }
      break
    }
    return Buffer.from(out, 'utf8')
  }

  flush(): Buffer {
    if (!this.pending) return Buffer.alloc(0)
    const out = redactSecrets(this.pending, this.secrets)
    this.pending = ''
    return Buffer.from(out, 'utf8')
  }
}

function bashCredentialIdsFromArgs(args: unknown): string[] {
  if (!args || typeof args !== 'object') return []
  const raw = (args as { credentialIds?: unknown }).credentialIds
  if (raw === undefined) return []
  if (!Array.isArray(raw)) {
    throw new Error('credentialIds must be an array of non-empty strings')
  }
  const out: string[] = []
  for (const item of raw) {
    if (typeof item !== 'string' || item.trim().length === 0) {
      throw new Error('credentialIds must be an array of non-empty strings')
    }
    out.push(item)
  }
  return out
}

function scrubTextValue(value: unknown, secrets: readonly string[]): unknown {
  if (typeof value === 'string') return redactSecrets(value, secrets)
  if (Array.isArray(value)) return value.map((item) => scrubTextValue(item, secrets))
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
      out[key] = scrubTextValue(val, secrets)
    }
    return out
  }
  return value
}

// ── #124 test seams ─────────────────────────────────────────────────────────
// The wedge (detached grandchild holding the inherited pipes) is exercised on
// the primitives directly; createSpawnOperations' ladder walk stays private.
export function __killTreeForTest(pid: number | undefined): void {
  killTree(pid)
}
export function __waitForShellExitForTest(
  child: ChildProcess,
  opts: { timeoutMs?: number; signal?: AbortSignal; onTimeoutKill: () => void },
): Promise<number | null> {
  return waitForShellExit(child, opts)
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
  resolveCredentials?: BashCredentialResolver,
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
      const credentialRuntime = bashCredentialAls.getStore()
      const redactor =
        credentialRuntime && credentialRuntime.secrets.length > 0
          ? new StreamSecretRedactor(credentialRuntime.secrets)
          : null
      const rawOnData = opts.onData
      const emitData = (data: Buffer): void => {
        if (!redactor) {
          rawOnData(data)
          return
        }
        const out = redactor.feed(data)
        if (out.length > 0) rawOnData(out)
      }
      if (redactor) opts = { ...opts, onData: emitData }

      const runExec = async (): Promise<{ exitCode: number | null }> => {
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
          const extraEnv = credentialRuntime?.extraEnv
          const mergedEnv =
            extraEnv && Object.keys(extraEnv).length > 0
              ? { ...process.env, ...(opts.env ?? {}), ...extraEnv }
              : opts.env
          try {
            const r = await opsFor(cand).exec(command, c, {
              ...opts,
              timeout: t,
              onData: onChunk,
              ...(mergedEnv !== undefined ? { env: mergedEnv } : {}),
            })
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
      }

      try {
        return await runExec()
      } finally {
        if (redactor) {
          const rest = redactor.flush()
          if (rest.length > 0) rawOnData(rest)
        }
      }
    },
  }
  const rawTool = createBashTool(cwd, { operations }) as {
    description?: string
    parameters?: Record<string, unknown>
    execute?: (
      toolCallId: string,
      args: Record<string, unknown>,
      signal?: AbortSignal,
      onUpdate?: unknown,
      ctx?: unknown,
    ) => Promise<unknown>
  }

  // Channel B: add optional credentialIds to the bash schema + wrap execute so
  // credentials resolve host-side, are injected only into this child process,
  // and every streamed/final/thrown byte is scrubbed of the secret.
  if (typeof rawTool.execute === 'function') {
    const originalExecute = rawTool.execute.bind(rawTool)
    if (rawTool.parameters && typeof rawTool.parameters === 'object') {
      const params = rawTool.parameters as {
        properties?: Record<string, unknown>
        required?: string[]
      }
      rawTool.parameters = {
        ...params,
        properties: {
          ...(params.properties ?? {}),
          credentialIds: {
            type: 'array',
            items: { type: 'string', minLength: 1 },
            description:
              'Optional vault credential ids whose allowBashEnv secrets are injected into this single child process environment.',
          },
        },
      }
    }
    rawTool.execute = async (toolCallId, args, signal, onUpdate, ctx) => {
      let credentialIds: string[]
      try {
        credentialIds = bashCredentialIdsFromArgs(args)
      } catch (err) {
        throw new Error(err instanceof Error ? err.message : String(err))
      }
      const cleanArgs: Record<string, unknown> = { ...(args ?? {}) }
      delete cleanArgs['credentialIds']
      if (credentialIds.length === 0) {
        return originalExecute(toolCallId, cleanArgs, signal, onUpdate, ctx)
      }
      if (!resolveCredentials) {
        throw new Error('Refusing bash credential injection: credential resolver is unavailable')
      }
      let resolved: Awaited<ReturnType<BashCredentialResolver>>
      try {
        resolved = await resolveCredentials(credentialIds)
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        throw new Error(`Refusing bash credential injection: ${msg}`)
      }
      if (!resolved.ok) {
        throw new Error(`Refusing bash credential injection: ${resolved.error}`)
      }
      const runtime: BashCredentialRuntime = {
        extraEnv: resolved.env,
        secrets: resolved.secrets,
      }
      const secrets = resolved.secrets
      try {
        const result = await bashCredentialAls.run(runtime, () =>
          originalExecute(toolCallId, cleanArgs, signal, onUpdate, ctx),
        )
        return scrubTextValue(result, secrets)
      } catch (err) {
        const raw = err instanceof Error ? err.message : String(err)
        throw new Error(redactSecrets(raw, secrets))
      } finally {
        for (const key of Object.keys(resolved.env)) delete resolved.env[key]
        resolved.secrets.length = 0
      }
    }
  }

  const descNote = shellToolDescriptionNote(preferred.kind, loc())
  if (isWin && descNote && typeof rawTool?.description === 'string') {
    rawTool.description = `${rawTool.description}\n\n${descNote}`
  }
  return rawTool
}

// bots/cliA2aAdapter.ts — External CLI A2A adapter (#256).
//
// A bot whose seat is an *external* coding CLI (Claude Code, Codex, pi, or a
// user-supplied command) is addressed the same way as an in-process bot: one
// A2A turn in, one reply out. This module is the whole host-side surface for
// that: the Agent Card, a PATH probe, the argv builder, a tolerant JSONL
// parser, and a driver that owns one child process per turn.
//
// Three rules are the point of the module, in this order:
//
//   · NEVER read or log a secret. The probe answers "is a credential present"
//     with `existsSync` / `Boolean(process.env.X)` and nothing else — no file
//     contents, no environment values, no token in a result or a message.
//   · NEVER widen the permission model by default. `readonly` maps to each
//     driver's own read-only switch (`--permission-mode plan`,
//     `--sandbox read-only`); the `--dangerously-*` escape hatches are simply
//     not in this file's vocabulary (`UNSAFE_FLAG` below is the assertion, not
//     an option).
//   · A cancelled turn kills the WHOLE tree. The CLIs spawn grandchildren, and
//     a turn that "finished" while an orphan still writes to the worktree is a
//     worse bug than a hang, so POSIX turns are spawned detached and cancelled
//     with `kill(-pid)` + a SIGKILL fallback; Windows uses `taskkill /T /F`.
//
// ELECTRON-FREE and dependency-free (node stdlib only) so
// `cliA2aAdapter.selfcheck.mjs` drives the real code with fake CLIs on disk.
// `spawnFn` is injectable for the same reason; nothing else is.

import { spawn as nodeSpawn, type ChildProcess } from 'node:child_process'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { createInterface } from 'node:readline'

// ── Vocabulary ──────────────────────────────────────────────────────────────

export type CliDriverKind = 'claude-code' | 'codex' | 'pi' | 'custom'
export type CliPermissionMode = 'readonly' | 'edit'

export interface CliAgentCard {
  id: string
  name: string
  driver: CliDriverKind
  protocol: 'a2a/1.0'
  workdir: string
  worktreePath?: string
  branch?: string
  permissionMode: CliPermissionMode
  capabilities: { streaming: boolean; sessionResume: boolean; cancel: boolean }
}

export interface CliProbeResult {
  driver: CliDriverKind
  available: boolean
  binaryPath?: string
  version?: string
  authStatus: 'authenticated' | 'unauthenticated' | 'unknown'
  authHint?: string
  error?: string
}

export interface CliProgressEvent {
  kind: 'status' | 'tool' | 'thought' | 'delta'
  summary: string
  timestamp: number
}

export interface CliTurnRequest {
  participantId: string
  driver: CliDriverKind
  prompt: string
  workdir: string
  permissionMode: CliPermissionMode
  sessionHandle?: string
  modelOverride?: string
  customCommand?: string
  signal?: AbortSignal
  timeoutMs?: number
  onProgress?: (ev: CliProgressEvent) => void
  spawnFn?: typeof import('node:child_process').spawn
}

export type CliTurnResult =
  | { ok: true; reply: string; sessionHandle?: string; progress: CliProgressEvent[] }
  | {
      ok: false
      code: 'E_CLI_NOT_FOUND' | 'E_CLI_CANCELLED' | 'E_CLI_TIMEOUT' | 'E_CLI_FAILED'
      message: string
      sessionHandle?: string
      progress: CliProgressEvent[]
    }

export const CLI_DRIVER_KINDS: readonly CliDriverKind[] = ['claude-code', 'codex', 'pi', 'custom']

/** Executable each built-in driver resolves on PATH. `custom` supplies its own. */
export const CLI_BINARIES: Record<Exclude<CliDriverKind, 'custom'>, string> = {
  'claude-code': 'claude',
  codex: 'codex',
  pi: 'pi'
}

export const CLI_DEFAULT_TIMEOUT_MS = 300_000
export const CLI_MAX_TIMEOUT_MS = 900_000
export const CLI_MIN_TIMEOUT_MS = 1_000
/** SIGTERM → SIGKILL grace for a cancelled POSIX turn. */
export const CLI_KILL_GRACE_MS = 500
export const CLI_PROGRESS_SUMMARY_MAX_CHARS = 200
export const CLI_VERSION_MAX_CHARS = 120
export const CLI_STDERR_TAIL_MAX_CHARS = 2_000
const PROBE_DEFAULT_TIMEOUT_MS = 5_000
const PROBE_CAPTURE_MAX_BYTES = 64 * 1024

const IS_WIN = process.platform === 'win32'

/**
 * The flags this adapter must never emit. Kept as a value (not as an option)
 * because "did some pack pass a bypass flag" is a grep-able invariant, and the
 * selfcheck asserts argv never matches it.
 */
export const UNSAFE_FLAG = /--dangerously|--yolo|bypass-approvals|skip-permissions/i

const SECRET_LIKE =
  /\b(sk-[A-Za-z0-9_-]{8,}|gh[pousr]_[A-Za-z0-9]{8,}|xox[baprs]-[A-Za-z0-9-]{8,}|Bearer\s+[A-Za-z0-9._-]{8,})\b/gi

// ── Small helpers ───────────────────────────────────────────────────────────

function clip(text: string, max: number): string {
  const flat = String(text).replace(/\s+/g, ' ').trim()
  return flat.length <= max ? flat : `${flat.slice(0, max - 1)}…`
}

/** Secret-shaped tokens never leave this module, even inside an error message. */
function redact(text: string): string {
  return String(text).replace(SECRET_LIKE, '[redacted]')
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

function asString(value: unknown): string | undefined {
  if (typeof value === 'string') return value
  if (typeof value === 'number') return String(value)
  return undefined
}

function progressEvent(kind: CliProgressEvent['kind'], summary: string): CliProgressEvent {
  return { kind, summary: clip(summary, CLI_PROGRESS_SUMMARY_MAX_CHARS), timestamp: Date.now() }
}

function clampTimeout(timeoutMs: number | undefined, fallback: number): number {
  const value = Number(timeoutMs)
  if (!Number.isFinite(value) || value <= 0) return fallback
  return Math.min(Math.max(value, CLI_MIN_TIMEOUT_MS), CLI_MAX_TIMEOUT_MS)
}

function firstLine(text: string): string | undefined {
  for (const line of String(text).split(/\r?\n/)) {
    const trimmed = line.trim()
    if (trimmed) return trimmed
  }
  return undefined
}

// ── Agent Card ──────────────────────────────────────────────────────────────

/**
 * What a peer bot sees before it talks to this one. Capabilities are a property
 * of the adapter (all four drivers stream, resume and cancel through it), so
 * they are not caller-supplied — a card that lied about `cancel` would let a
 * scheduler start turns it cannot stop.
 */
export function buildCliAgentCard(input: {
  id: string
  name: string
  driver: CliDriverKind
  workdir: string
  worktreePath?: string
  branch?: string
  permissionMode: CliPermissionMode
}): CliAgentCard {
  const card: CliAgentCard = {
    id: input.id,
    name: input.name,
    driver: input.driver,
    protocol: 'a2a/1.0',
    workdir: input.workdir,
    permissionMode: input.permissionMode === 'edit' ? 'edit' : 'readonly',
    capabilities: { streaming: true, sessionResume: true, cancel: true }
  }
  if (input.worktreePath) card.worktreePath = input.worktreePath
  if (input.branch) card.branch = input.branch
  return card
}

// ── argv ────────────────────────────────────────────────────────────────────

/**
 * One argv per (driver, permission, resume) triple. `edit` is opt-in; the
 * default maps to each CLI's read-only mode, never to a bypass switch.
 */
export function buildCliCommandArgs(
  req: Pick<
    CliTurnRequest,
    'driver' | 'prompt' | 'permissionMode' | 'sessionHandle' | 'modelOverride' | 'customCommand'
  >
): { command: string; args: string[] } {
  const edit = req.permissionMode === 'edit'
  const args: string[] = []

  switch (req.driver) {
    case 'claude-code':
      args.push('-p', req.prompt, '--output-format', 'stream-json', '--verbose')
      if (req.sessionHandle) args.push('--resume', req.sessionHandle)
      if (req.modelOverride) args.push('--model', req.modelOverride)
      args.push('--permission-mode', edit ? 'acceptEdits' : 'plan')
      return { command: CLI_BINARIES['claude-code'], args }

    case 'codex':
      if (req.sessionHandle) args.push('exec', 'resume', req.sessionHandle, req.prompt, '--json')
      else args.push('exec', req.prompt, '--json')
      args.push('--sandbox', edit ? 'workspace-write' : 'read-only')
      if (req.modelOverride) args.push('-m', req.modelOverride)
      return { command: CLI_BINARIES.codex, args }

    case 'pi':
      args.push('-p', req.prompt, '--mode', 'json')
      if (req.sessionHandle) args.push('--session', req.sessionHandle)
      if (req.modelOverride) args.push('--model', req.modelOverride)
      return { command: CLI_BINARIES.pi, args }

    case 'custom': {
      const command = (req.customCommand ?? '').trim()
      if (!command) throw new Error('E_CLI_NOT_FOUND: custom driver requires a customCommand')
      args.push('-p', req.prompt)
      if (req.sessionHandle) args.push('--session', req.sessionHandle)
      if (req.modelOverride) args.push('--model', req.modelOverride)
      return { command, args }
    }

    default: {
      // Exhaustiveness: a new driver must add its argv here, not fall through.
      const never: never = req.driver
      throw new Error(`unsupported CLI driver: ${String(never)}`)
    }
  }
}

// ── JSONL parsing ───────────────────────────────────────────────────────────

type ParsedCliLine = {
  textDelta?: string
  finalReply?: string
  sessionHandle?: string
  progress?: CliProgressEvent
}

/** Last assistant text inside a pi-style `messages[]` transcript. */
function lastAssistantText(messages: unknown): string | undefined {
  if (!Array.isArray(messages)) return undefined
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = asRecord(messages[i])
    if (!message || asString(message.role) !== 'assistant') continue
    const content = message.content
    const flat = asString(content)
    if (flat) return flat
    if (!Array.isArray(content)) continue
    const texts: string[] = []
    for (const block of content) {
      const record = asRecord(block)
      if (record && asString(record.type) === 'text') {
        const text = asString(record.text)
        if (text) texts.push(text)
      }
    }
    if (texts.length) return texts.join('')
  }
  return undefined
}

/**
 * Tolerant on purpose: every CLI in this list has changed its JSONL shape at
 * least once, and a turn must not fail because a field moved. Unknown lines
 * yield `{}`; a non-JSON line from `custom` is reply text, from a known driver
 * it is a status line (their stdout is JSONL by contract).
 */
export function parseCliJsonLine(driver: CliDriverKind, line: string): ParsedCliLine {
  const raw = String(line ?? '')
  const trimmed = raw.trim()
  if (!trimmed) return {}

  let value: unknown
  try {
    value = JSON.parse(trimmed)
  } catch {
    // Plain text keeps its leading whitespace: a streamed reply is assembled
    // from these lines and `hello` + ` world` must not become `helloworld`.
    return driver === 'custom'
      ? { textDelta: raw.replace(/\s+$/, '') }
      : { progress: progressEvent('status', trimmed) }
  }
  if (typeof value === 'string') return { textDelta: value }

  const obj = asRecord(value)
  if (!obj) return {}

  const out: ParsedCliLine = {}
  const handle =
    asString(obj.session_id) ??
    asString(obj.sessionId) ??
    asString(obj.thread_id) ??
    asString(obj.threadId)
  if (handle) out.sessionHandle = handle

  const type = asString(obj.type)

  if (driver === 'claude-code') {
    if (type === 'result') {
      const reply = asString(obj.result) ?? asString(obj.text)
      if (reply !== undefined) out.finalReply = reply
      if (obj.is_error === true) out.progress = progressEvent('status', 'error reported by claude')
    } else if (type === 'assistant' || type === 'user') {
      const message = asRecord(obj.message)
      const content = message?.content
      const flat = asString(content)
      if (flat && type === 'assistant') out.textDelta = flat
      else if (Array.isArray(content)) {
        const texts: string[] = []
        for (const block of content) {
          const record = asRecord(block)
          const blockType = asString(record?.type)
          if (blockType === 'text' && type === 'assistant') {
            const text = asString(record?.text)
            if (text) texts.push(text)
          } else if (blockType === 'tool_use') {
            out.progress = progressEvent('tool', asString(record?.name) ?? 'tool')
          }
        }
        if (texts.length) out.textDelta = texts.join('')
      }
    } else if (type === 'tool_use') {
      out.progress = progressEvent('tool', asString(obj.name) ?? 'tool')
    } else if (type === 'system') {
      out.progress = progressEvent('status', asString(obj.subtype) ?? 'system')
    }
  } else if (driver === 'codex') {
    const item = asRecord(obj.item) ?? asRecord(obj.msg)
    const itemType = asString(item?.type)
    if (type === 'item.completed' || type === 'item.started') {
      if (itemType === 'agent_message') {
        const text = asString(item?.text)
        if (text) {
          if (type === 'item.completed') out.finalReply = text
          else out.textDelta = text
        }
      } else if (itemType === 'command_execution') {
        out.progress = progressEvent('tool', asString(item?.command) ?? 'command')
      } else if (itemType === 'reasoning') {
        out.progress = progressEvent('thought', asString(item?.text) ?? 'reasoning')
      }
    } else if (type === 'agent_message' || type === 'message') {
      const text = asString(obj.text) ?? asString(obj.message)
      if (text) out.finalReply = text
    } else if (type === 'exec_command_begin' || type === 'command_execution') {
      out.progress = progressEvent('tool', asString(obj.command) ?? 'command')
    }
  } else if (driver === 'pi') {
    if (type === 'message_update') {
      const event = asRecord(obj.assistantMessageEvent)
      const delta = asString(event?.delta) ?? asString(obj.delta)
      if (delta) out.textDelta = delta
    } else if (type === 'text_delta') {
      const delta = asString(obj.delta) ?? asString(obj.text)
      if (delta) out.textDelta = delta
    } else if (type === 'tool_execution_start') {
      out.progress = progressEvent(
        'tool',
        asString(obj.toolName) ?? asString(obj.name) ?? 'tool'
      )
    } else if (type === 'agent_end' || type === 'result') {
      const reply = asString(obj.result) ?? asString(obj.text) ?? lastAssistantText(obj.messages)
      if (reply !== undefined) out.finalReply = reply
    }
  }

  // Generic shape every driver may emit (and `custom` is expected to): a
  // terminal `result` line. Driver-specific handling above wins.
  if (out.finalReply === undefined && type === 'result') {
    const reply =
      asString(obj.result) ?? asString(obj.text) ?? asString(obj.reply) ?? asString(obj.message)
    if (reply !== undefined) out.finalReply = reply
  }

  return out
}

// ── Process-tree kill ───────────────────────────────────────────────────────

/**
 * Terminate a child and everything it spawned. POSIX picks the negative pid
 * (the child is spawned detached ⇒ it leads its own group) and escalates to
 * SIGKILL after `CLI_KILL_GRACE_MS`; Windows has no groups we can use, so it
 * asks `taskkill` for the tree. Idempotent and never throws.
 */
export function killProcessTree(pid: number): void {
  if (!Number.isFinite(pid) || pid <= 0) return

  if (IS_WIN) {
    try {
      const killer = nodeSpawn('taskkill', ['/pid', String(pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true
      })
      killer.on('error', () => {
        try {
          process.kill(pid, 'SIGTERM')
        } catch {
          /* already gone */
        }
      })
      killer.unref()
    } catch {
      try {
        process.kill(pid, 'SIGTERM')
      } catch {
        /* already gone */
      }
    }
    return
  }

  const signalGroup = (signal: NodeJS.Signals): void => {
    try {
      process.kill(-pid, signal)
    } catch {
      try {
        process.kill(pid, signal)
      } catch {
        /* already gone */
      }
    }
  }

  signalGroup('SIGTERM')
  const escalate = setTimeout(() => signalGroup('SIGKILL'), CLI_KILL_GRACE_MS)
  escalate.unref()
}

// ── Spawn helpers ───────────────────────────────────────────────────────────

const WIN_CMD_SHIM = /\.(cmd|bat)$/i
const WIN_EXE_EXT = /\.exe$/i
const HAS_PATH_SEP = /[\\/]/

/**
 * One token, quoted for `cmd.exe`. Newlines are collapsed because cmd.exe ends
 * the command line at the first CR/LF: a multi-line prompt would silently
 * arrive as its first line only.
 */
function quoteForCmd(token: string): string {
  return `"${String(token).replace(/\r?\n/g, ' ').replace(/"/g, '\\"')}"`
}

/**
 * CVE-2024-27980: since Node 22, `spawn('claude', …)` against a `.cmd` shim
 * throws `EINVAL` synchronously — Node refuses to run a batch file without a
 * shell. npm installs `claude`/`codex`/`pi` as `.cmd` shims on Windows, so both
 * the probe and the turn have to route through `cmd.exe /d /s /c`.
 *
 * A bare name is wrapped too: `where claude` resolves to `…\claude.cmd`, but a
 * caller passing `claude` straight through hits the same EINVAL. Explicit
 * `.exe` paths are spawned directly — a shell there only adds a quoting layer
 * that can mangle argv.
 */
export function planCliSpawn(
  command: string,
  args: readonly string[],
  platform: NodeJS.Platform = process.platform
): { command: string; args: string[]; windowsVerbatimArguments?: boolean } {
  if (platform !== 'win32') return { command, args: [...args] }

  const isBatchShim = WIN_CMD_SHIM.test(command)
  const isBareName = !HAS_PATH_SEP.test(command) && !WIN_EXE_EXT.test(command)
  if (!isBatchShim && !isBareName) return { command, args: [...args] }

  const commandLine = [command, ...args].map(quoteForCmd).join(' ')
  return {
    command: process.env.ComSpec || 'cmd.exe',
    // `/s` strips the outer pair of quotes, so the executable path stays quoted
    // even when it contains spaces (C:\Program Files\…).
    args: ['/d', '/s', '/c', `"${commandLine}"`],
    windowsVerbatimArguments: true
  }
}

interface CaptureResult {
  code: number | null
  stdout: string
  stderr: string
  timedOut: boolean
}

/** Bounded `command args...` capture. Never rejects, never prints. */
function runCapture(command: string, args: string[], timeoutMs: number): Promise<CaptureResult> {
  return new Promise((resolve) => {
    const planned = planCliSpawn(command, args)
    let child: ChildProcess
    try {
      child = nodeSpawn(planned.command, planned.args, {
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
        detached: !IS_WIN,
        windowsVerbatimArguments: planned.windowsVerbatimArguments
      })
    } catch {
      resolve({ code: null, stdout: '', stderr: '', timedOut: false })
      return
    }

    let stdout = ''
    let stderr = ''
    let settled = false
    let timedOut = false
    let timer: NodeJS.Timeout | undefined

    const finish = (code: number | null): void => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      resolve({ code, stdout, stderr, timedOut })
    }

    timer = setTimeout(() => {
      timedOut = true
      if (child.pid) killProcessTree(child.pid)
      // The tree is dying; don't wait on a grandchild holding the pipes open.
      setTimeout(() => finish(null), CLI_KILL_GRACE_MS + 500).unref()
    }, timeoutMs)

    child.stdout?.on('data', (chunk: Buffer) => {
      if (stdout.length < PROBE_CAPTURE_MAX_BYTES) stdout += chunk.toString('utf8')
    })
    child.stderr?.on('data', (chunk: Buffer) => {
      if (stderr.length < PROBE_CAPTURE_MAX_BYTES) stderr += chunk.toString('utf8')
    })
    child.on('error', () => finish(null))
    child.on('close', (code) => finish(code))
  })
}

// ── Probe ───────────────────────────────────────────────────────────────────

function probeConfigAuth(driver: CliDriverKind): {
  authStatus: CliProbeResult['authStatus']
  authHint?: string
} {
  // Existence only — a credential file is never opened by this module.
  const files: Partial<Record<CliDriverKind, string[]>> = {
    'claude-code': [join(homedir(), '.claude.json'), join(homedir(), '.claude', '.credentials.json')],
    codex: [join(homedir(), '.codex', 'auth.json')],
    pi: [join(homedir(), '.pi', 'auth.json')]
  }
  const envs: Partial<Record<CliDriverKind, string>> = {
    'claude-code': 'ANTHROPIC_API_KEY',
    codex: 'OPENAI_API_KEY',
    pi: 'PI_API_KEY'
  }
  const env = envs[driver]
  if (env && process.env[env]) {
    return { authStatus: 'authenticated', authHint: `${env} is set in the environment` }
  }
  for (const file of files[driver] ?? []) {
    if (existsSync(file)) {
      return { authStatus: 'authenticated', authHint: `credentials present at ${file}` }
    }
  }
  const binary = driver === 'custom' ? 'this CLI' : CLI_BINARIES[driver]
  return {
    authStatus: 'unknown',
    authHint: `sign in with \`${binary}\` or set ${env ?? 'a credential'}`
  }
}

async function probeClaudeAuth(
  binaryPath: string,
  timeoutMs: number
): Promise<{ authStatus: CliProbeResult['authStatus']; authHint?: string }> {
  const status = await runCapture(binaryPath, ['auth', 'status'], timeoutMs)
  if (status.code === 0) {
    // Newer `claude auth status` prints JSON; older ones print prose. Both are
    // read as a verdict only — the payload never leaves this function. Parse ONCE:
    // a second bare JSON.parse used to throw on prose and reject the whole probe.
    try {
      const payload = asRecord(JSON.parse(status.stdout.trim()))
      const loggedIn = payload?.loggedIn ?? payload?.logged_in
      if (loggedIn === false) {
        return { authStatus: 'unauthenticated', authHint: 'run `claude auth login`' }
      }
      if (loggedIn === true) return { authStatus: 'authenticated' }
      const authMethod = asString(payload?.authMethod)
      if (authMethod) return { authStatus: 'authenticated', authHint: `auth method: ${clip(authMethod, 40)}` }
    } catch {
      /* prose: fall through to the env/config check */
    }
  }
  return probeConfigAuth('claude-code')
}

/**
 * Resolve a driver on PATH and answer three questions the UI needs: is it
 * installed (path + version), and is a credential *present* — never its value.
 */
export async function probeCliDriver(
  driver: CliDriverKind,
  opts: { customCommand?: string; timeoutMs?: number } = {}
): Promise<CliProbeResult> {
  const timeoutMs = clampTimeout(opts.timeoutMs, PROBE_DEFAULT_TIMEOUT_MS)
  const command =
    driver === 'custom' ? (opts.customCommand ?? '').trim() : CLI_BINARIES[driver as 'codex']

  if (!command) {
    return {
      driver,
      available: false,
      authStatus: 'unknown',
      error: 'E_CLI_NOT_FOUND: no custom command configured'
    }
  }

  let binaryPath: string
  if (isAbsolute(command) || HAS_PATH_SEP.test(command)) {
    // `where`/`which` treat a path as a NAME lookup on Windows and fail for a
    // valid absolute `customCommand` (e.g. C:\fatiao-qa\qa259-cli.cmd). A path
    // is already the answer: resolve it directly, exactly as `runCliTurn` will.
    if (!existsSync(command)) {
      return {
        driver,
        available: false,
        authStatus: 'unknown',
        error: `E_CLI_NOT_FOUND: ${clip(command, CLI_VERSION_MAX_CHARS)} not found on PATH`
      }
    }
    binaryPath = command
  } else {
    const located = await runCapture(IS_WIN ? 'where' : 'which', [command], timeoutMs)
    binaryPath = firstLine(located.stdout) ?? ''
    if (located.code !== 0 || !binaryPath) {
      return {
        driver,
        available: false,
        authStatus: 'unknown',
        error: `E_CLI_NOT_FOUND: ${clip(command, CLI_VERSION_MAX_CHARS)} not found on PATH`
      }
    }
  }

  const versionOut = await runCapture(binaryPath, ['--version'], timeoutMs)
  const version = firstLine(versionOut.stdout) ?? firstLine(versionOut.stderr)
  const auth = driver === 'claude-code' ? await probeClaudeAuth(binaryPath, timeoutMs) : probeConfigAuth(driver)

  const result: CliProbeResult = {
    driver,
    available: true,
    binaryPath,
    authStatus: auth.authStatus
  }
  if (version) result.version = clip(redact(version), CLI_VERSION_MAX_CHARS)
  if (auth.authHint) result.authHint = auth.authHint
  return result
}

export async function probeAllCliDrivers(): Promise<CliProbeResult[]> {
  return Promise.all(CLI_DRIVER_KINDS.map((driver) => probeCliDriver(driver)))
}

// ── Turn driver ─────────────────────────────────────────────────────────────

interface ActiveTurn {
  cancel: () => void
}

const activeTurns = new Map<string, ActiveTurn>()

/** Cancel a running turn by participant id. Returns false when none is running. */
export function cancelCliTurn(participantId: string): boolean {
  const turn = activeTurns.get(participantId)
  if (!turn) return false
  turn.cancel()
  return true
}

/**
 * Run one non-interactive turn. The child is tracked by `participantId` so a
 * caller that lost the AbortSignal can still stop it (`cancelCliTurn`), and
 * every exit path — cancel, timeout, spawn failure, non-zero exit — resolves
 * exactly once with the same shape.
 */
export async function runCliTurn(req: CliTurnRequest): Promise<CliTurnResult> {
  const progress: CliProgressEvent[] = []
  const emit = (event: CliProgressEvent): void => {
    progress.push(event)
    try {
      req.onProgress?.(event)
    } catch {
      /* a throwing progress sink must not kill the turn */
    }
  }

  let command: string
  let args: string[]
  try {
    ;({ command, args } = buildCliCommandArgs(req))
  } catch (error) {
    return {
      ok: false,
      code: 'E_CLI_NOT_FOUND',
      message: redact(error instanceof Error ? error.message : String(error)),
      progress
    }
  }

  if (req.signal?.aborted) {
    return { ok: false, code: 'E_CLI_CANCELLED', message: 'cancelled before start', progress }
  }

  const timeoutMs = clampTimeout(req.timeoutMs, CLI_DEFAULT_TIMEOUT_MS)
  const spawnFn = req.spawnFn ?? nodeSpawn
  const planned = planCliSpawn(command, args)
  let child: ChildProcess
  try {
    child = spawnFn(planned.command, planned.args, {
      cwd: req.workdir,
      env: process.env,
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: !IS_WIN,
      windowsHide: true,
      windowsVerbatimArguments: planned.windowsVerbatimArguments
    })
  } catch (error) {
    return {
      ok: false,
      code: 'E_CLI_NOT_FOUND',
      message: redact(`${command}: ${error instanceof Error ? error.message : String(error)}`),
      progress
    }
  }

  emit(progressEvent('status', `started ${req.driver}`))

  return await new Promise<CliTurnResult>((resolve) => {
    let settled = false
    let cancelled = false
    let timedOut = false
    let sessionHandle: string | undefined
    let deltas = ''
    let finalReply: string | undefined
    let stderrTail = ''
    let hardStop: NodeJS.Timeout | undefined

    const replyText = (): string => (finalReply ?? deltas).trim()

    const finish = (result: CliTurnResult): void => {
      if (settled) return
      settled = true
      if (watchdog) clearTimeout(watchdog)
      if (hardStop) clearTimeout(hardStop)
      req.signal?.removeEventListener('abort', onAbort)
      activeTurns.delete(req.participantId)
      try {
        lines?.close()
      } catch {
        /* already closed */
      }
      // Drop the pipe handles: if the kill somehow failed, a surviving child must
      // not keep this process's event loop (or a reviewer's terminal) alive.
      child.stdout?.destroy()
      child.stderr?.destroy()
      resolve(result)
    }

    /** Recomputed per call: `sessionHandle` is discovered mid-stream. */
    const base = (): { progress: CliProgressEvent[]; sessionHandle?: string } =>
      sessionHandle ? { progress, sessionHandle } : { progress }
    const succeed = (): void => finish({ ok: true, reply: replyText(), ...base() })
    const fail = (code: Extract<CliTurnResult, { ok: false }>['code'], message: string): void =>
      finish({ ok: false, code, message: redact(message), ...base() })

    const killNow = (): void => {
      if (child.pid) killProcessTree(child.pid)
      if (hardStop) clearTimeout(hardStop)
      // A grandchild can hold the pipes open; never hang the caller on it.
      hardStop = setTimeout(
        () =>
          timedOut
            ? fail('E_CLI_TIMEOUT', `timed out after ${timeoutMs}ms`)
            : fail('E_CLI_CANCELLED', 'cancelled'),
        CLI_KILL_GRACE_MS + 1_000
      )
    }

    function onAbort(): void {
      if (settled) return
      cancelled = true
      killNow()
    }

    const watchdog = setTimeout(() => {
      if (settled) return
      timedOut = true
      killNow()
    }, timeoutMs)

    req.signal?.addEventListener('abort', onAbort, { once: true })

    activeTurns.set(req.participantId, {
      cancel: () => {
        if (settled) return
        cancelled = true
        killNow()
      }
    })

    const lines = child.stdout ? createInterface({ input: child.stdout }) : undefined
    lines?.on('line', (line: string) => {
      const parsed = parseCliJsonLine(req.driver, line)
      if (parsed.sessionHandle) sessionHandle = parsed.sessionHandle
      if (parsed.textDelta) deltas += parsed.textDelta
      if (parsed.finalReply !== undefined) finalReply = parsed.finalReply
      if (parsed.progress) emit(parsed.progress)
    })

    child.stderr?.on('data', (chunk: Buffer) => {
      stderrTail = (stderrTail + chunk.toString('utf8')).slice(-CLI_STDERR_TAIL_MAX_CHARS)
    })

    child.on('error', (error: NodeJS.ErrnoException) => {
      if (cancelled) return fail('E_CLI_CANCELLED', 'cancelled')
      fail('E_CLI_NOT_FOUND', `${command}: ${error.code ?? error.message}`)
    })

    child.on('close', (code, signal) => {
      if (cancelled) return fail('E_CLI_CANCELLED', 'cancelled')
      if (timedOut) return fail('E_CLI_TIMEOUT', `timed out after ${timeoutMs}ms`)
      if (code === 0) return succeed()
      if (replyText()) return succeed()
      const tail = clip(stderrTail, 400)
      fail('E_CLI_FAILED', `${command} exited with ${code ?? signal ?? 'no code'}${tail ? `: ${tail}` : ''}`)
    })
  })
}

// ── Session reset ───────────────────────────────────────────────────────────

/**
 * A CLI's session id is only meaningful while its own state file lives. Reset
 * returns a copy: the caller's record is the stored one, and mutating it in
 * place would leave the UI showing a handle that is no longer being used.
 */
export function resetCliSessionHandle<T extends { sessionHandle?: string }>(meta: T): T {
  const next = { ...meta }
  delete next.sessionHandle
  return next
}

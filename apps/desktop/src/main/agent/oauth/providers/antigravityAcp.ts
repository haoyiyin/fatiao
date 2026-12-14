/**
 * Google AI (Antigravity ACP) OAuth adapter — CLI bridge via official `agy` binary.
 *
 * CRITICAL: ALL auth, keyring, model discovery, inference, quota go through agy >= 1.5.19.
 * ZERO direct HTTP to undocumented Google Code Assist OAuth or quota endpoints.
 */

import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { MIN_AGY_VERSION, ANTIGRAVITY_FALLBACK_MODELS, classifyAgyError, parseAntigravityModelsOutput, parseAntigravityUsageReport } from './antigravityUsage.js'
import { ensureAgyInstalled, resolveAgyBinary } from '../../acp/agyInstaller.js'
import type { AgyBinaryResolution, AgyInstallStage } from '../../acp/agyInstaller.js'
import { createAcpSessionPool } from '../../acp/acpSessionPool.js'
import type { AcpSessionPool } from '../../acp/acpSessionPool.js'
import type {
  OAuthAdapterContext,
  OAuthLoginContext,
  OAuthStoredCredential,
  OAuthForwardRequest,
  OAuthForwardContext,
  OAuthSubscriptionAdapter,
  OAuthModelDef,
  QuotaSnapshot,
  FatiaoCredentialStore,
} from '../types.js'
import { sanitizeOAuthError } from '../types.js'

import { getOAuthCredentialStore } from '../storeRef'


let pendingLoginAbort: AbortController | null = null

export function createAntigravityAcpAdapter(opts?: {
  dataRoot?: string
  credentialStore?: FatiaoCredentialStore
  spawn?: typeof import('node:child_process').spawn
  execFile?: typeof import('node:child_process').execFile
  killTree?: (pid: number) => Promise<void>
  agyPath?: string
  /** Auto-download `agy` into `<dataRoot>/bin` when none is found (default true). */
  autoInstall?: boolean
  fetchFn?: typeof fetch
  manifestBaseUrl?: string
  /** Forwarded to the ACP pool (fake-agy selfcheck seam). */
  argsOverride?: string[]
  maxProcesses?: number
  idleTimeoutMs?: number
}): OAuthSubscriptionAdapter {
  const dataRoot = opts?.dataRoot ?? process.env.FATIAO_DATA_ROOT ?? '.'
  const credentialStore = opts?.credentialStore
  const customSpawn = opts?.spawn
  const customKillTree = opts?.killTree
  const agyPath = opts?.agyPath

  // Per-adapter state (never module-level: a second adapter instance in the
  // same process - e.g. a selfcheck fake - must not share this binary/pool).
  let resolvedBinary: AgyBinaryResolution | null = null
  let pool: AcpSessionPool | null = null
  let poolBinaryPath: string | null = null

  const getStore = () => credentialStore ?? getOAuthCredentialStore()

  function formatInstallProgress(stage: AgyInstallStage, message: string): string {
    switch (stage) {
      case 'checking':
        return `Checking for Antigravity CLI (agy >= ${MIN_AGY_VERSION})...`
      case 'downloading':
        return `Downloading Antigravity CLI: ${message}`
      case 'verifying':
        return `Verifying Antigravity CLI download (SHA-512): ${message}`
      case 'extracting':
        return `Installing Antigravity CLI: ${message}`
      case 'ready':
        return `Antigravity CLI ready: ${message}`
      default:
        return message
    }
  }

  /**
   * Resolve (and, unless disabled, auto-install) the `agy` binary:
   *  1. per-adapter cache, revalidated on disk;
   *  2. `resolveAgyBinary` (explicit `agyPath`, managed `<dataRoot>/bin`, PATH);
   *  3. `ensureAgyInstalled` - manifest download with SHA-512 verification.
   * An explicit `agyPath` that does not exist is respected verbatim (no
   * silent download, no fallback scan): callers/tests pinning a path get a
   * deterministic "not found at ..." error.
   */
  async function ensureAgyBinary(signal?: AbortSignal, onNotify?: (msg: string) => void): Promise<string> {
    if (resolvedBinary && existsSync(resolvedBinary.path)) return resolvedBinary.path
    resolvedBinary = null

    if (agyPath && !existsSync(agyPath)) {
      throw new Error(`agy binary >= ${MIN_AGY_VERSION} not found at ${agyPath}`)
    }

    const resolved = await resolveAgyBinary({
      dataRoot,
      agyPath,
      spawnFn: opts?.spawn,
      minVersion: MIN_AGY_VERSION,
      signal,
    })
    if (resolved) {
      resolvedBinary = resolved
      return resolved.path
    }

    if (agyPath) {
      throw new Error(`agy binary >= ${MIN_AGY_VERSION} not found at ${agyPath}`)
    }
    if (opts?.autoInstall === false) {
      throw new Error(`agy binary >= ${MIN_AGY_VERSION} not found in PATH or common locations`)
    }

    const installed = await ensureAgyInstalled({
      dataRoot,
      spawnFn: opts?.spawn,
      fetchFn: opts?.fetchFn,
      manifestBaseUrl: opts?.manifestBaseUrl,
      minVersion: MIN_AGY_VERSION,
      signal,
      onProgress: (stage, message) => {
        if (onNotify) onNotify(formatInstallProgress(stage, message))
      },
    })
    resolvedBinary = installed
    return installed.path
  }

  /** Lazily create the multi-session pool; recreate (disposing the old one) if the binary changed. */
  function getOrCreatePool(binaryPath: string): AcpSessionPool {
    if (pool && poolBinaryPath === binaryPath) return pool
    const stale = pool
    pool = createAcpSessionPool({
      dataRoot,
      resolveBinary: async () => binaryPath,
      maxProcesses: opts?.maxProcesses,
      idleTtlMs: opts?.idleTimeoutMs,
      spawnFn: opts?.spawn,
      killTreeFn: customKillTree ?? killTreeDefault,
      argsOverride: opts?.argsOverride,
    })
    poolBinaryPath = binaryPath
    if (stale) void stale.disposeAll().catch(() => {})
    return pool
  }

  return {
    id: 'google-antigravity-acp',
    displayName: 'Google AI (Antigravity ACP)',
    authKinds: ['cli_bridge'] as const,
    quotaSupport: 'active' as const,
    defaultApi: 'openai-completions',

    async login(ctx: OAuthLoginContext): Promise<void> {
      const store = getStore()
      if (!store) throw new Error('No credential store available')
      const binaryPath = await ensureAgyBinary(ctx.signal, (message) => ctx.notify({ type: 'info', message }))

      cancelPendingLogin()

      let exchangeTimeout: NodeJS.Timeout | undefined
      const abortCtrl = new AbortController()
      pendingLoginAbort = abortCtrl

      // Wire ctx.signal to abortCtrl so user cancel aborts promptForCode too
      const onCtxAbort = () => abortCtrl.abort(new Error('Login cancelled by user'))
      ctx.signal.addEventListener('abort', onCtxAbort, { once: true })

      ctx.notify({ type: 'info', message: 'Starting agy acp --login...' })

      let timeoutLink: NodeJS.Timeout | undefined
      try {
        timeoutLink = setTimeout(() => {
          abortCtrl.abort(new Error(sanitizeOAuthError('Timeout waiting for agy acp login URL (30s)')))
        }, 30_000)

        const [urlLine] = await runAgyCommand(binaryPath, ['acp', '--login'], abortCtrl.signal, customSpawn)

        if (!timeoutLink) throw new Error('Timeout cleared unexpectedly')
        clearTimeout(timeoutLink)
        timeoutLink = undefined

        const urlMatch = urlLine.match(/(https:\/\/accounts\.google\.com\/[^\s"'<>]+)/)
        if (!urlMatch) throw new Error('agy acp --login did not emit Google auth URL')

        const authUrl = urlMatch[1]
        ctx.notify({ type: 'auth_url', url: authUrl })

        let opened = false
        if (ctx.openExternal) {
          try {
            opened = await ctx.openExternal(authUrl)
          } catch {
            opened = false
          }
        }
        if (!opened) console.warn('Open browser failed; user must copy URL manually.')

        const codeOrCallback = await promptForCode(ctx, abortCtrl.signal)
        if (!codeOrCallback) throw new Error('Authentication code not provided within 15m')

        ctx.notify({ type: 'info', message: 'Exchanging code for token...' })

        exchangeTimeout = setTimeout(() => {
          abortCtrl.abort(new Error(sanitizeOAuthError('Timeout exchanging auth code (60s)')))
        }, 60_000)

        const exchangeLines = await runAgyCommand(binaryPath, ['acp', '--code', codeOrCallback], abortCtrl.signal, customSpawn)
        clearTimeout(exchangeTimeout)

        const successLine = exchangeLines.find((l) => /success|token received/i.test(l))
        if (!successLine) {
          const errClass = classifyAgyError(exchangeLines.join('\n'))
          if (errClass.kind === 'LICENSE_REFUSED' || errClass.kind === 'ACCOUNT_DISABLED_REFUSED') {
            throw new Error(errClass.message)
          }
          throw new Error('Token exchange failed: ' + exchangeLines.join('\n').slice(0, 200))
        }

        await storeConnectionMetadata(store, dataRoot, { authMode: 'acp' })

      } finally {
        if (timeoutLink) clearTimeout(timeoutLink)
        if (exchangeTimeout) clearTimeout(exchangeTimeout)
        ctx.signal.removeEventListener('abort', onCtxAbort)
        if (pendingLoginAbort === abortCtrl) pendingLoginAbort = null
      }
    },

    async logout(_ctx: OAuthAdapterContext): Promise<void> {
      cancelPendingLogin()
      const dying = pool
      pool = null
      poolBinaryPath = null
      resolvedBinary = null
      await dying?.disposeAll().catch(() => {})
      const store = getStore()
      await store?.delete('google-antigravity-acp')
    },

    async status(_ctx, cred) {
      const store = getStore()
      const effective = cred ?? await store?.read('google-antigravity-acp')
      if (effective && effective.type === 'oauth') {
        return { signedIn: true, status: 'connected', accountLabel: effective.accountLabel, plan: effective.plan ?? 'Antigravity ACP' }
      }
      return { signedIn: false, status: 'signed_out' }
    },

    needsRefresh(_cred: OAuthStoredCredential, _nowMs: number): boolean {
      return false
    },

    async readQuota(ctx: OAuthAdapterContext, cred: OAuthStoredCredential): Promise<QuotaSnapshot> {
      const store = getStore()
      const effectiveCred = cred ?? await store?.read('google-antigravity-acp')
      if (!effectiveCred) return { providerId: 'google-antigravity-acp', status: 'unavailable', windows: [], source: 'unavailable' }
      const binaryPath = await ensureAgyBinary(ctx.signal)

      const fallbackArgs = ['-p', '/usage', '--output-format', 'json']
      let stdout: string[]
      try {
        stdout = await runAgyCommand(binaryPath, ['usage', '--json'], ctx.signal, customSpawn, 45_000, 1_048_576)
      } catch (err) {
        if (ctx.signal?.aborted) throw err
        stdout = await runAgyCommand(binaryPath, fallbackArgs, ctx.signal, customSpawn, 45_000, 1_048_576)
      }
      let text = stdout.join('\n')
      if (isUnknownUsageCommandError(text)) {
        const fallbackStdout = await runAgyCommand(binaryPath, fallbackArgs, ctx.signal, customSpawn, 45_000, 1_048_576)
        text = fallbackStdout.join('\n')
      }

      const errClass = classifyAgyError(text)
      if (errClass.kind !== 'UNKNOWN') {
        return {
          providerId: 'google-antigravity-acp',
          status: errClass.kind === 'AUTH_REQUIRED' ? 'expired' : 'error',
          windows: [],
          source: 'unavailable',
          error: errClass.message,
          actionUrl: errClass.actionUrl,
          readAt: new Date().toISOString(),
        }
      }

      return parseAntigravityUsageReport(text)
    },

    async forwardRequest(ctx: OAuthForwardContext, req: OAuthForwardRequest): Promise<Response> {
      let binaryPath: string
      try {
        binaryPath = await ensureAgyBinary(ctx.signal)
      } catch (err) {
        return jsonError(502, 'E_OAUTH_GATEWAY_UNAVAILABLE', sanitizeOAuthError(err instanceof Error ? err.message : String(err)))
      }
      const sessionPool = getOrCreatePool(binaryPath)
      try {
        return await sessionPool.handleChatCompletions({ dataRoot, signal: ctx.signal }, req)
      } catch (err) {
        return jsonError(502, 'E_OAUTH_GATEWAY_UNAVAILABLE', sanitizeOAuthError(err instanceof Error ? err.message : String(err)))
      }
    },

    async listModels(ctx?: OAuthAdapterContext, _cred?: OAuthStoredCredential): Promise<OAuthModelDef[]> {
      try {
        const binaryPath = await ensureAgyBinary(ctx?.signal)
        const stdout = await runAgyCommand(binaryPath, ['models'], ctx?.signal, customSpawn, 15_000, 524_288)
        const parsed = parseAntigravityModelsOutput(stdout.join('\n'))
        if (parsed.length > 0) return parsed
      } catch {
        // agy missing or model listing failed: fall back to the bundled catalog.
      }
      return [...ANTIGRAVITY_FALLBACK_MODELS]
    },

    async disposeSession(sessionId: string): Promise<void> {
      await pool?.disposeSession(sessionId).catch(() => {})
    },

    async dispose(): Promise<void> {
      cancelPendingLogin()
      const dying = pool
      pool = null
      poolBinaryPath = null
      resolvedBinary = null
      await dying?.disposeAll().catch(() => {})
    },
  }
}

function isUnknownUsageCommandError(text: string): boolean {
  return /unknown\s+(?:sub)?command|unknown\s+(?:shorthand\s+)?flag|flag provided but not defined|unrecognized\s+(?:flag|command|subcommand|option)|invalid\s+flag|no such\s+(?:command|subcommand)|unknown option/i.test(
    text,
  )
}

function jsonError(status: number, code: string, message: string): Response {
  return new Response(JSON.stringify({ error: { message: `${code}: ${message}`, code, type: 'upstream_error' } }), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

async function runAgyCommand(
  binaryPath: string,
  args: string[],
  signal: AbortSignal | undefined,
  spawnFn = spawn,
  timeoutMs = 30_000,
  maxBytes = 10_000_000,
): Promise<string[]> {
  const proc = spawnFn(binaryPath, args, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
  let stdoutChunks: Buffer[] = []
  let stderrChunks: Buffer[] = []
  let stdoutBytes = 0
  let stderrBytes = 0
  let timedOut = false
  let cleanupDone = false

  const timeoutId = setTimeout(() => {
    timedOut = true
    try { proc.kill('SIGTERM') } catch {}
  }, timeoutMs)

  proc.stdout.on('data', (chunk: Buffer) => {
    if (stdoutBytes >= maxBytes) return
    const room = maxBytes - stdoutBytes
    const piece = chunk.length > room ? chunk.subarray(0, room) : chunk
    stdoutChunks.push(piece)
    stdoutBytes += piece.length
  })

  proc.stderr.on('data', (chunk: Buffer) => {
    if (stderrBytes >= maxBytes) return
    const room = maxBytes - stderrBytes
    const piece = chunk.length > room ? chunk.subarray(0, room) : chunk
    stderrChunks.push(piece)
    stderrBytes += piece.length
  })

  await new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      if (cleanupDone) return
      cleanup()
      reject(new Error('agy command aborted'))
    }
    const cleanup = () => {
      if (cleanupDone) return
      cleanupDone = true
      clearTimeout(timeoutId)
      signal?.removeEventListener('abort', onAbort)
      try { proc.kill('SIGTERM') } catch {}
    }

    proc.on('error', (err: Error) => {
      if (cleanupDone) return
      cleanup()
      reject(new Error(sanitizeOAuthError(`agy command error: ${err.message}`)))
    })



    proc.on('close', (_code: number | null) => {
      if (cleanupDone) return
      cleanup()
      if (timedOut) reject(new Error('agy command timed out'))
      else resolve()
    })

    signal?.addEventListener('abort', onAbort, { once: true })
  })

  if (!cleanupDone) {
    cleanupDone = true
    try { proc.kill('SIGTERM') } catch {}
  }

  const stdout = Buffer.concat(stdoutChunks).toString('utf8')
  const stderr = Buffer.concat(stderrChunks).toString('utf8')

  return [...stdout.split('\n'), ...stderr.split('\n')]
}



async function promptForCode(ctx: OAuthLoginContext, signal: AbortSignal): Promise<string | null> {
  const timeoutId = setTimeout(() => {
    signal.dispatchEvent(new Event('abort'))
  }, 15 * 60 * 1000)

  try {
    const response = await ctx.prompt({
      type: 'text',
      message: 'Enter authorization code or callback URL from Google:',
      placeholder: 'gvcp-... or https://developers.google.com/...#code=...',
      signal,
    })
    return response.trim() || null
  } finally {
    clearTimeout(timeoutId)
  }
}

async function storeConnectionMetadata(
  store: FatiaoCredentialStore | undefined,
  dataRoot: string,
  options: { authMode: string },
): Promise<void> {
  if (!store) return
  await store.modify('google-antigravity-acp', async (current) => ({
    type: 'oauth',
    access: 'agy-keyring',
    refresh: '',
    expires: Number.MAX_SAFE_INTEGER,
    plan: 'Antigravity ACP',
    authMode: options.authMode,
    extra: { lastSyncAt: Date.now() },
  }))
}

function cancelPendingLogin(): void {
  if (pendingLoginAbort) {
    pendingLoginAbort.abort()
    pendingLoginAbort = null
  }
}

function killTreeDefault(pid: number): Promise<void> {
  return new Promise((resolve) => {
    if (process.platform === 'win32') {
      import('node:child_process').then(({ spawn }) => {
        try {
          const child = spawn('taskkill', ['/T', '/F', '/PID', String(pid)])
          child.on('close', resolve)
        } catch {
          resolve()
        }
      })
    } else {
      try { process.kill(pid, 'SIGTERM') } catch {}
      setTimeout(() => {
        try { process.kill(pid, 'SIGKILL') } catch {}
        resolve()
      }, 5000).unref()
    }
  })
}

export const antigravityAcpAdapter = createAntigravityAcpAdapter()

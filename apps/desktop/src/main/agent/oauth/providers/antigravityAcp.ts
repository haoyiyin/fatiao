/**
 * Google AI (Antigravity ACP) OAuth adapter — CLI bridge via official `agy` binary.
 *
 * CRITICAL: ALL auth, keyring, model discovery, inference, quota go through agy >= 1.5.19.
 * ZERO direct HTTP to undocumented Google Code Assist OAuth or quota endpoints.
 */

import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { MIN_AGY_VERSION, getMinAgyVersion, setMinAgyVersion, ANTIGRAVITY_FALLBACK_MODELS, classifyAgyError, parseAntigravityModelsOutput, parseAntigravityUsageReport } from './antigravityUsage.js'
export { getMinAgyVersion, setMinAgyVersion } from './antigravityUsage.js'
import { ensureAgyInstalled, resolveAgyBinary } from '../../acp/agyInstaller.js'
import type { AgyBinaryResolution, AgyInstallStage } from '../../acp/agyInstaller.js'
import { createAcpSessionPool } from '../../acp/acpSessionPool.js'
import { withAgyAutoUpdateDisabled } from '../../acp/acpClient.js'
import { readMadeAcpSessionIds } from '../../acp/acpHistoryGc.js'
import { quietAcpSummariesFile } from '../../acp/acpQuietSummaries.js'
import { resolveAgyDataDir } from '../../acp/acpWorkspace.js'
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
import { markFallbackModelList } from './shared.js'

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
  const credentialStore = opts?.credentialStore
  const customSpawn = opts?.spawn
  const customKillTree = opts?.killTree
  const agyPath = opts?.agyPath

  // Per-adapter state (never module-level: a second adapter instance in the
  // same process - e.g. a selfcheck fake - must not share this binary/pool).
  let resolvedBinary: AgyBinaryResolution | null = null
  let resolvedBinaryDataRoot: string | null = null
  let pool: AcpSessionPool | null = null
  let poolBinaryPath: string | null = null
  let poolDataRoot: string | null = null

  const getStore = () => credentialStore ?? getOAuthCredentialStore()

  /**
   * Resolve the runtime data root lazily (never freeze `'.'` at import time).
   * `ctx.dataRoot` wins so a host/selfcheck can point an existing adapter at a
   * freshly created root; opts.dataRoot is the test seam, env the fallback.
   */
  function resolveDataRoot(ctx?: { dataRoot?: string }): string {
    const root = ctx?.dataRoot || opts?.dataRoot || process.env.FATIAO_DATA_ROOT
    if (!root || root === '.') {
      throw new Error('Antigravity ACP requires a resolved dataRoot')
    }
    return root
  }

  async function quietAgySummariesBeforeCommand(dataRoot: string): Promise<void> {
    try {
      const agyDataDir = resolveAgyDataDir(process.env)
      const trackedIds = await readMadeAcpSessionIds(dataRoot)
      if (agyDataDir && trackedIds.size > 0) {
        await quietAcpSummariesFile(agyDataDir, { onlySessionIds: trackedIds }).catch(() => {})
      }
    } catch {
      // Best-effort pre-spawn quieting must never break the CLI command.
    }
  }

  function formatInstallProgress(stage: AgyInstallStage, message: string): string {
    switch (stage) {
      case 'checking':
        return `Checking for Antigravity CLI (agy >= ${getMinAgyVersion()})...`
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
  async function ensureAgyBinary(dataRoot: string, signal?: AbortSignal, onNotify?: (msg: string) => void): Promise<string> {
    if (resolvedBinary && resolvedBinaryDataRoot === dataRoot && existsSync(resolvedBinary.path)) {
      return resolvedBinary.path
    }
    resolvedBinary = null
    resolvedBinaryDataRoot = null

    if (agyPath && !existsSync(agyPath)) {
      throw new Error(`agy binary >= ${getMinAgyVersion()} not found at ${agyPath}`)
    }

    const resolved = await resolveAgyBinary({
      dataRoot,
      agyPath,
      spawnFn: opts?.spawn,
      minVersion: getMinAgyVersion(),
      signal,
    })
    if (resolved) {
      resolvedBinary = resolved
      resolvedBinaryDataRoot = dataRoot
      return resolved.path
    }

    if (agyPath) {
      throw new Error(`agy binary >= ${getMinAgyVersion()} not found at ${agyPath}`)
    }
    if (opts?.autoInstall === false) {
      throw new Error(`agy binary >= ${getMinAgyVersion()} not found in PATH or common locations`)
    }

    const installed = await ensureAgyInstalled({
      dataRoot,
      spawnFn: opts?.spawn,
      fetchFn: opts?.fetchFn,
      manifestBaseUrl: opts?.manifestBaseUrl,
      minVersion: getMinAgyVersion(),
      signal,
      onProgress: (stage, message) => {
        if (onNotify) onNotify(formatInstallProgress(stage, message))
      },
    })
    resolvedBinary = installed
    resolvedBinaryDataRoot = dataRoot
    return installed.path
  }

  /** Lazily create the multi-session pool; recreate (disposing the old one) if the binary or dataRoot changed. */
  function getOrCreatePool(binaryPath: string, dataRoot: string): AcpSessionPool {
    if (pool && poolBinaryPath === binaryPath && poolDataRoot === dataRoot) return pool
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
    poolDataRoot = dataRoot
    if (stale) void stale.disposeAll().catch(() => {})
    return pool
  }

  return {
    id: 'google-antigravity-acp',
    displayName: 'Google AI (Antigravity ACP)',
    authKinds: ['cli_bridge'] as const,
    quotaSupport: 'active' as const,
    subscribeUrl: 'https://antigravity.google/pricing',
    defaultApi: 'openai-completions',

    async login(ctx: OAuthLoginContext): Promise<void> {
      const dataRoot = resolveDataRoot(ctx)
      const store = getStore()
      if (!store) throw new Error('No credential store available')
      const binaryPath = await ensureAgyBinary(dataRoot, ctx.signal, (message) => ctx.notify({ type: 'info', message }))

      cancelPendingLogin()

      let exchangeTimeout: NodeJS.Timeout | undefined
      let urlTimeout: NodeJS.Timeout | undefined
      const abortCtrl = new AbortController()
      pendingLoginAbort = abortCtrl

      // Wire ctx.signal to abortCtrl so user cancel aborts promptForCode too
      const onCtxAbort = () => abortCtrl.abort(new Error('Login cancelled by user'))
      ctx.signal.addEventListener('abort', onCtxAbort, { once: true })

      ctx.notify({ type: 'info', message: 'Starting agy acp --login...' })

      const spawnFn = customSpawn ?? spawn
      const killTree = customKillTree ?? killTreeDefault
      let loginProc: ReturnType<typeof spawn> | null = null
      let loginExited = false
      let loginClosed = false
      let loginExitCode: number | null = null
      let loginCloseError: Error | null = null
      const loginStdout: string[] = []
      const loginStderr: string[] = []
      let resolveUrl: ((url: string) => void) | null = null
      let rejectUrl: ((err: Error) => void) | null = null
      let urlFound = false
      const urlPromise = new Promise<string>((resolve, reject) => {
        resolveUrl = resolve
        rejectUrl = reject
      })
      // Rejection is consumed by the await below; this guards the tiny window
      // before a synchronous spawn error can reject it.
      urlPromise.catch(() => {})
      let resolveClosed: (() => void) | null = null
      const closedPromise = new Promise<void>((resolve) => {
        resolveClosed = resolve
      })

      const onLoginLine = (sink: string[], line: string): void => {
        sink.push(line)
        if (urlFound) return
        const match = line.match(/(https:\/\/accounts\.google\.com\/[^\s"'<>]+)/)
        if (match) {
          urlFound = true
          resolveUrl?.(match[1])
          resolveUrl = null
          rejectUrl = null
        }
      }
      const makeLineReader = (sink: string[]) => {
        let buf = ''
        return {
          push(chunk: Buffer | string): void {
            buf += typeof chunk === 'string' ? chunk : chunk.toString('utf8')
            let idx = buf.indexOf('\n')
            while (idx >= 0) {
              const line = buf.slice(0, idx).replace(/\r$/, '')
              buf = buf.slice(idx + 1)
              onLoginLine(sink, line)
              idx = buf.indexOf('\n')
            }
          },
          flush(): void {
            if (buf.length > 0) {
              const line = buf.replace(/\r$/, '')
              buf = ''
              onLoginLine(sink, line)
            }
          }
        }
      }
      const stdoutReader = makeLineReader(loginStdout)
      const stderrReader = makeLineReader(loginStderr)

      const markClosed = (code: number | null, err?: Error | null): void => {
        loginExited = true
        if (code !== null && loginExitCode === null) loginExitCode = code
        if (err) loginCloseError = err
        if (loginClosed) return
        loginClosed = true
        stdoutReader.flush()
        stderrReader.flush()
        resolveClosed?.()
        resolveClosed = null
        if (!urlFound) {
          const detail = [...loginStdout, ...loginStderr].join('\n').trim()
          rejectUrl?.(
            new Error(
              sanitizeOAuthError(
                detail
                  ? `agy acp --login did not emit Google auth URL: ${detail.slice(0, 200)}`
                  : 'agy acp --login did not emit Google auth URL'
              )
            )
          )
          rejectUrl = null
          resolveUrl = null
        }
      }

      try {
        await quietAgySummariesBeforeCommand(dataRoot)
        loginProc = spawnFn(binaryPath, ['acp', '--login'], {
          stdio: ['pipe', 'pipe', 'pipe'],
          windowsHide: true,
          detached: process.platform !== 'win32',
          env: withAgyAutoUpdateDisabled(process.env)
        }) as ReturnType<typeof spawn>
        loginProc.stdout?.on('data', (chunk: Buffer) => stdoutReader.push(chunk))
        loginProc.stderr?.on('data', (chunk: Buffer) => stderrReader.push(chunk))
        loginProc.stdout?.on('end', () => stdoutReader.flush())
        loginProc.stderr?.on('end', () => stderrReader.flush())
        loginProc.stdin?.on('error', () => {
          // stdin may close if the child exits before the code is submitted.
        })
        loginProc.once('exit', (code: number | null) => {
          loginExited = true
          if (loginExitCode === null) loginExitCode = code
        })
        loginProc.once('close', (code: number | null) => {
          markClosed(code)
        })
        loginProc.once('error', (err: Error) => {
          markClosed(null, err instanceof Error ? err : new Error(String(err)))
        })

        urlTimeout = setTimeout(() => {
          abortCtrl.abort(new Error(sanitizeOAuthError('Timeout waiting for agy acp login URL (30s)')))
        }, 30_000)

        const onUrlAbort = (): void => {
          if (urlFound) return
          const reason = abortCtrl.signal.reason
          rejectUrl?.(reason instanceof Error ? reason : new Error('agy command aborted'))
          rejectUrl = null
          resolveUrl = null
        }
        if (abortCtrl.signal.aborted) onUrlAbort()
        else abortCtrl.signal.addEventListener('abort', onUrlAbort, { once: true })

        let authUrl: string
        try {
          authUrl = await urlPromise
        } finally {
          if (urlTimeout) clearTimeout(urlTimeout)
          urlTimeout = undefined
          abortCtrl.signal.removeEventListener('abort', onUrlAbort)
        }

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
        if (abortCtrl.signal.aborted) {
          throw abortCtrl.signal.reason instanceof Error
            ? abortCtrl.signal.reason
            : new Error('agy command aborted')
        }
        if (!codeOrCallback) throw new Error('Authentication code not provided within 15m')
        const extractedCode = extractAuthorizationCode(codeOrCallback)
        if (!extractedCode) throw new Error('Authentication code not provided within 15m')

        ctx.notify({ type: 'info', message: 'Exchanging code for token...' })

        const stdin = loginProc.stdin as
          | (NodeJS.WritableStream & { destroyed?: boolean; writable?: boolean })
          | null
          | undefined
        const canUseInteractiveStdin =
          !loginExited &&
          Boolean(stdin) &&
          typeof (stdin as { write?: unknown } | null | undefined)?.write === 'function' &&
          stdin?.writable !== false &&
          stdin?.destroyed !== true

        if (canUseInteractiveStdin && stdin) {
          exchangeTimeout = setTimeout(() => {
            abortCtrl.abort(new Error(sanitizeOAuthError('Timeout exchanging auth code (60s)')))
          }, 60_000)

          try {
            stdin.write(`${extractedCode}\n`)
            stdin.end()
          } catch {
            // The child may have died between the check and the write; the
            // exit/output inspection below carries the outcome.
          }

          if (!loginClosed) {
            await new Promise<void>((resolve, reject) => {
              let settled = false
              const finish = (fn: () => void): void => {
                if (settled) return
                settled = true
                abortCtrl.signal.removeEventListener('abort', onWaitAbort)
                fn()
              }
              const onWaitAbort = (): void => {
                const reason = abortCtrl.signal.reason
                finish(() => reject(reason instanceof Error ? reason : new Error('agy command aborted')))
              }
              if (abortCtrl.signal.aborted) {
                onWaitAbort()
                return
              }
              abortCtrl.signal.addEventListener('abort', onWaitAbort, { once: true })
              closedPromise.then(() => finish(resolve))
            })
          }
          if (exchangeTimeout) clearTimeout(exchangeTimeout)
          exchangeTimeout = undefined

          const closeErr = loginCloseError as Error | null
          if (closeErr) {
            throw new Error(sanitizeOAuthError(`agy command error: ${closeErr.message}`))
          }
          const lines = [...loginStdout, ...loginStderr]
          assertAgyExchangeSucceeded(lines, loginExitCode)
        } else {
          // Legacy two-step CLI: `acp --login` already exited cleanly after
          // printing the URL, so exchange the code in a separate process.
          const closeErr = loginCloseError as Error | null
          if (closeErr) {
            throw new Error(sanitizeOAuthError(`agy command error: ${closeErr.message}`))
          }
          if (!loginClosed) {
            // Child is still alive but stdin is unavailable; wait briefly for
            // it to exit before deciding between fallback and failure.
            await Promise.race([
              closedPromise,
              new Promise<void>((resolve) => {
                const t = setTimeout(resolve, 2000)
                t.unref?.()
              })
            ])
          }
          if (loginExitCode !== 0) {
            const lines = [...loginStdout, ...loginStderr]
            const errClass = classifyAgyError(lines.join('\n'))
            if (errClass.kind !== 'UNKNOWN') throw new Error(errClass.message)
            throw new Error(
              'agy acp --login exited before the authorization code was submitted: ' +
                lines.join('\n').slice(0, 200)
            )
          }

          exchangeTimeout = setTimeout(() => {
            abortCtrl.abort(new Error(sanitizeOAuthError('Timeout exchanging auth code (60s)')))
          }, 60_000)

          await quietAgySummariesBeforeCommand(dataRoot)
          const exchangeOutput = await runAgyCommand(
            binaryPath,
            ['acp', '--code', extractedCode],
            abortCtrl.signal,
            customSpawn
          )
          if (exchangeTimeout) clearTimeout(exchangeTimeout)
          exchangeTimeout = undefined

          const exchangeLines = [...exchangeOutput.stdout, ...exchangeOutput.stderr]
          assertAgyExchangeSucceeded(exchangeLines, 0)
        }

        await storeConnectionMetadata(store, dataRoot, { authMode: 'acp' })
      } finally {
        if (urlTimeout) clearTimeout(urlTimeout)
        if (exchangeTimeout) clearTimeout(exchangeTimeout)
        ctx.signal.removeEventListener('abort', onCtxAbort)
        if (pendingLoginAbort === abortCtrl) pendingLoginAbort = null
        if (loginProc && !loginExited) {
          const pid = loginProc.pid
          try {
            if (typeof pid === 'number' && Number.isFinite(pid) && pid > 0) {
              await killTree(pid)
            } else {
              loginProc.kill('SIGTERM')
            }
          } catch {
            // Best-effort teardown; the login error/timeout is already thrown.
          }
          try {
            loginProc.stdin?.destroy?.()
          } catch {
            // Already closed.
          }
        }
      }
    },

    async logout(ctx: OAuthAdapterContext): Promise<void> {
      resolveDataRoot(ctx)
      cancelPendingLogin()
      const dying = pool
      pool = null
      poolBinaryPath = null
      poolDataRoot = null
      resolvedBinary = null
      resolvedBinaryDataRoot = null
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
      const dataRoot = resolveDataRoot(ctx)
      const store = getStore()
      const effectiveCred = cred ?? await store?.read('google-antigravity-acp')
      if (!effectiveCred) return { providerId: 'google-antigravity-acp', status: 'unavailable', windows: [], source: 'unavailable' }
      const binaryPath = await ensureAgyBinary(dataRoot, ctx.signal)
      await quietAgySummariesBeforeCommand(dataRoot)

      const fallbackArgs = ['-p', '/usage', '--output-format', 'json']
      let output: AgyCommandOutput
      try {
        output = await runAgyCommand(binaryPath, ['usage', '--json'], ctx.signal, customSpawn, 45_000, 1_048_576)
      } catch (err) {
        if (ctx.signal?.aborted) throw err
        output = await runAgyCommand(binaryPath, fallbackArgs, ctx.signal, customSpawn, 45_000, 1_048_576)
      }
      let text = output.stdout.join('\n')
      let combinedText = [...output.stdout, ...output.stderr].join('\n')
      if (isUnknownUsageCommandError(combinedText)) {
        const fallbackOutput = await runAgyCommand(binaryPath, fallbackArgs, ctx.signal, customSpawn, 45_000, 1_048_576)
        text = fallbackOutput.stdout.join('\n')
        combinedText = [...fallbackOutput.stdout, ...fallbackOutput.stderr].join('\n')
      }

      const errClass = classifyAgyError(combinedText)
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
      const dataRoot = resolveDataRoot(ctx)
      let binaryPath: string
      try {
        binaryPath = await ensureAgyBinary(dataRoot, ctx.signal)
      } catch (err) {
        return jsonError(502, 'E_OAUTH_GATEWAY_UNAVAILABLE', sanitizeOAuthError(err instanceof Error ? err.message : String(err)))
      }
      const sessionPool = getOrCreatePool(binaryPath, dataRoot)
      try {
        return await sessionPool.handleChatCompletions({ dataRoot, signal: ctx.signal }, req)
      } catch (err) {
        return jsonError(502, 'E_OAUTH_GATEWAY_UNAVAILABLE', sanitizeOAuthError(err instanceof Error ? err.message : String(err)))
      }
    },

    async listModels(ctx?: OAuthAdapterContext, _cred?: OAuthStoredCredential): Promise<OAuthModelDef[]> {
      try {
        const dataRoot = resolveDataRoot(ctx)
        const binaryPath = await ensureAgyBinary(dataRoot, ctx?.signal)
        await quietAgySummariesBeforeCommand(dataRoot)
        const output = await runAgyCommand(binaryPath, ['models'], ctx?.signal, customSpawn, 25_000, 524_288)
        const parsed = parseAntigravityModelsOutput(output.stdout.join('\n'))
        if (parsed.length > 0) return parsed
      } catch {
        // agy missing or model listing failed: fall back to the bundled catalog.
      }
      return markFallbackModelList([...ANTIGRAVITY_FALLBACK_MODELS])
    },

    async disposeSession(sessionId: string): Promise<void> {
      await pool?.disposeSession(sessionId).catch(() => {})
    },

    async dispose(): Promise<void> {
      cancelPendingLogin()
      const dying = pool
      pool = null
      poolBinaryPath = null
      poolDataRoot = null
      resolvedBinary = null
      resolvedBinaryDataRoot = null
      await dying?.disposeAll({ parkForResume: true }).catch(() => {})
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

type AgyCommandOutput = {
  stdout: string[]
  stderr: string[]
}

async function runAgyCommand(
  binaryPath: string,
  args: string[],
  signal: AbortSignal | undefined,
  spawnFn = spawn,
  timeoutMs = 30_000,
  maxBytes = 10_000_000,
): Promise<AgyCommandOutput> {
  const proc = spawnFn(binaryPath, args, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, env: withAgyAutoUpdateDisabled(process.env) })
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

  return { stdout: stdout.split('\n'), stderr: stderr.split('\n') }
}



function extractAuthorizationCode(input: string): string {
  const trimmed = input.trim()
  if (!trimmed) return ''
  const match = trimmed.match(/[?&#]code=([^&#\s]+)/)
  if (match) {
    try {
      return decodeURIComponent(match[1]).trim()
    } catch {
      return match[1].trim()
    }
  }
  return trimmed
}

function assertAgyExchangeSucceeded(lines: readonly string[], exitCode: number | null): void {
  const combined = lines.join('\n')
  const errClass = classifyAgyError(combined)
  if (errClass.kind !== 'UNKNOWN') {
    throw new Error(errClass.message)
  }
  const explicitSuccess = lines.some((line) => /success|logged[- ]?in|token received|signed in/i.test(line))
  if (exitCode !== 0 && !explicitSuccess) {
    throw new Error('Token exchange failed: ' + combined.slice(0, 200))
  }
}

async function promptForCode(ctx: OAuthLoginContext, signal: AbortSignal): Promise<string | null> {
  const controller = new AbortController()
  const onParentAbort = (): void => controller.abort(signal.reason)
  if (signal.aborted) controller.abort(signal.reason)
  else signal.addEventListener('abort', onParentAbort, { once: true })
  const timeoutId = setTimeout(() => {
    controller.abort(new Error('Authentication code not provided within 15m'))
  }, 15 * 60 * 1000)

  try {
    const response = await ctx.prompt({
      type: 'text',
      message: 'Enter authorization code or callback URL from Google:',
      placeholder: 'gvcp-... or https://developers.google.com/...#code=...',
      signal: controller.signal,
    })
    return response.trim() || null
  } finally {
    clearTimeout(timeoutId)
    signal.removeEventListener('abort', onParentAbort)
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
  if (!pid || !Number.isFinite(pid) || pid <= 0) return Promise.resolve()
  return new Promise((resolve) => {
    if (process.platform === 'win32') {
      import('node:child_process')
        .then(({ spawn }) => {
          try {
            const child = spawn('taskkill', ['/T', '/F', '/PID', String(pid)], {
              windowsHide: true,
              stdio: 'ignore',
            })
            child.on('error', () => resolve())
            child.on('close', () => resolve())
          } catch {
            resolve()
          }
        })
        .catch(() => resolve())
      return
    }
    const isAlive = (): boolean => {
      try {
        process.kill(pid, 0)
        return true
      } catch {
        return false
      }
    }
    const signalTree = (signal: NodeJS.Signals): void => {
      try {
        process.kill(-pid, signal)
        return
      } catch {
        // Not a process-group leader (or already gone): fall back to the pid.
      }
      try {
        process.kill(pid, signal)
      } catch {
        // Already gone.
      }
    }
    if (!isAlive()) {
      resolve()
      return
    }
    signalTree('SIGTERM')
    const deadline = Date.now() + 5000
    const poll = (): void => {
      if (!isAlive()) {
        resolve()
        return
      }
      if (Date.now() >= deadline) {
        signalTree('SIGKILL')
        let checks = 0
        const reap = (): void => {
          checks += 1
          if (!isAlive() || checks >= 10) {
            resolve()
            return
          }
          setTimeout(reap, 100)
        }
        setTimeout(reap, 100)
        return
      }
      setTimeout(poll, 100)
    }
    setTimeout(poll, 100)
  })
}

export const antigravityAcpAdapter = createAntigravityAcpAdapter()

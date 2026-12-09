/**
 * Google AI (Antigravity ACP) OAuth adapter — CLI bridge via official `agy` binary.
 *
 * CRITICAL: ALL auth, keyring, model discovery, inference, quota go through agy >= 1.5.19.
 * ZERO direct HTTP to undocumented Google Code Assist OAuth or quota endpoints.
 */

import { spawn } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { compareSemver, MIN_AGY_VERSION, classifyAgyError, parseAntigravityUsageReport } from './antigravityUsage.js'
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

const __dirname = path.dirname(fileURLToPath(import.meta.url))

type AgyBinaryInfo = { resolvedPath: string; size: number; mtimeMs: number }

let pendingLoginAbort: AbortController | null = null
let acpProcess: ReturnType<typeof spawn> | null = null
let acpTeardownTimer: NodeJS.Timeout | null = null

export function createAntigravityAcpAdapter(opts?: {
  dataRoot?: string
  credentialStore?: FatiaoCredentialStore
  spawn?: typeof import('node:child_process').spawn
  execFile?: typeof import('node:child_process').execFile
  killTree?: (pid: number) => Promise<void>
  agyPath?: string
}): OAuthSubscriptionAdapter {
  const dataRoot = opts?.dataRoot ?? process.env.FATIAO_DATA_ROOT ?? '.'
  const credentialStore = opts?.credentialStore
  const customSpawn = opts?.spawn
  const customKillTree = opts?.killTree
  const agyPath = opts?.agyPath

  let cachedAgy: AgyBinaryInfo | null = null

  const getStore = () => credentialStore ?? getOAuthCredentialStore()

  async function ensureAgyBinaryInternal(): Promise<void> {
    if (cachedAgy) return

    const candidates: string[] = []

    if (agyPath) candidates.push(agyPath)

    // Scan PATH entries
    if (process.env.PATH) {
      for (const dir of process.env.PATH.split(path.delimiter)) {
        if (!dir) continue
        const exeName = process.platform === 'win32' ? 'agy.exe' : 'agy'
        candidates.push(path.join(dir, exeName))
      }
    }

    const platform = process.platform

    if (platform === 'win32') {
      candidates.push(path.join(process.env.LOCALAPPDATA || '', 'agy', 'agy.exe'))
      candidates.push(path.join(process.env.LOCALAPPDATA || '', 'agy', 'agy.cmd'))
      candidates.push(path.join(process.env.PROGRAMFILES || '', 'agy', 'agy.exe'))
      candidates.push(path.join(process.env.PROGRAMFILES || '', 'agy', 'agy.cmd'))
      candidates.push(path.join(process.cwd(), 'agy.exe'))
      candidates.push(path.join(process.cwd(), 'agy.cmd'))
    } else if (platform === 'darwin') {
      candidates.push('/usr/local/bin/agy')
      candidates.push('/opt/homebrew/bin/agy')
      candidates.push(path.join(process.env.HOME || '', '.local', 'bin', 'agy'))
      candidates.push(path.join(process.cwd(), 'agy'))
    } else {
      candidates.push('/usr/local/bin/agy')
      candidates.push('/usr/bin/agy')
      candidates.push(path.join(process.env.HOME || '', '.local', 'bin', 'agy'))
      candidates.push(path.join(process.cwd(), 'agy'))
    }

    for (const candidate of candidates) {
      try {
        const fs = await import('node:fs');
        const exists = await fs.promises.access(candidate).then(() => true).catch(() => false);
        if (!exists) continue;
        const stat = await fs.promises.stat(candidate)
        if (stat.isFile()) {
          const versionOut = await runAgyCommand(candidate, ['--version'], undefined, customSpawn, 10_000)
          const versionLine = versionOut.find((l) => /agy\s+v?\d+\.\d+\.\d+/i.test(l))
          const verMatch = versionLine?.match(/v?(\d+\.\d+\.\d+)/)
          if (!verMatch) continue
          const ver = verMatch[1]
          if (compareSemver(ver, MIN_AGY_VERSION) >= 0) {
            cachedAgy = { resolvedPath: candidate, size: stat.size, mtimeMs: stat.mtimeMs }
            return
          }
        }
      } catch {
        // ignore missing files
      }
    }

    throw new Error(`agy binary >= ${MIN_AGY_VERSION} not found in PATH or common locations`)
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
      await ensureAgyBinaryInternal()
      if (!cachedAgy) throw new Error('agy binary not found or version < 1.5.19')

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

        const [urlLine] = await runAgyCommand(cachedAgy.resolvedPath, ['acp', '--login'], abortCtrl.signal, customSpawn)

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

        const exchangeLines = await runAgyCommand(cachedAgy.resolvedPath, ['acp', '--code', codeOrCallback], abortCtrl.signal, customSpawn)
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

        startAcpBridge(cachedAgy.resolvedPath, dataRoot, customSpawn, customKillTree)
      } finally {
        if (timeoutLink) clearTimeout(timeoutLink)
        if (exchangeTimeout) clearTimeout(exchangeTimeout)
        ctx.signal.removeEventListener('abort', onCtxAbort)
        if (pendingLoginAbort === abortCtrl) pendingLoginAbort = null
      }
    },

    async logout(ctx: OAuthAdapterContext): Promise<void> {
      cancelPendingLogin(customKillTree)
      teardownAcpBridge(customKillTree)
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
      await ensureAgyBinaryInternal()
      if (!cachedAgy) throw new Error('agy binary required but not found')

      const stdout = await runAgyCommand(cachedAgy.resolvedPath, ['usage'], ctx.signal, customSpawn, 45_000, 1_048_576)
      const text = stdout.join('\n')

      const errClass = classifyAgyError(text)
      if (errClass.kind !== 'UNKNOWN') {
        return {
          providerId: 'google-antigravity-acp',
          status: 'error',
          windows: [],
          source: 'unavailable',
          error: errClass.message,
          actionUrl: errClass.actionUrl,
        }
      }

      return parseAntigravityUsageReport(text)
    },

    async forwardRequest(ctx: OAuthForwardContext, req: OAuthForwardRequest): Promise<Response> {
      try {
        await ensureAgyBinaryInternal()
      } catch (err) {
        return jsonError(502, 'E_OAUTH_GATEWAY_UNAVAILABLE', sanitizeOAuthError(err instanceof Error ? err.message : String(err)))
      }
      if (!cachedAgy) {
        return jsonError(502, 'E_OAUTH_GATEWAY_UNAVAILABLE', 'agy binary required but not found')
      }
      // The ACP bridge has no HTTP forward path. Answer honestly instead of a
      // fake empty 200 — a fake success silently loses the model's response.
      return jsonError(501, 'E_OAUTH_FORWARD_UNSUPPORTED', 'Antigravity ACP forwarding is not available')
    },

    async listModels(): Promise<OAuthModelDef[]> {
      return [
        { id: 'gemini-3-pro-preview', name: 'Gemini 3 Pro (Preview)', api: 'openai-completions', reasoning: true, contextWindow: 1_000_000, maxTokens: 65_536 },
        { id: 'gemini-2.5-pro', name: 'Gemini 2.5 Pro', api: 'openai-completions', reasoning: true, contextWindow: 1_000_000, maxTokens: 65_536 },
        { id: 'gemini-2.5-flash', name: 'Gemini 2.5 Flash', api: 'openai-completions', reasoning: true, contextWindow: 1_000_000, maxTokens: 65_536 },
        { id: 'claude-sonnet-4-5', name: 'Claude Sonnet 4.5', api: 'openai-completions', reasoning: true, contextWindow: 200_000, maxTokens: 64_000 },
        { id: 'gpt-oss-120b', name: 'GPT-OSS 120B', api: 'openai-completions', reasoning: true, contextWindow: 131_072, maxTokens: 32_768 },
      ]
    },

    dispose(): void {
      cancelPendingLogin(customKillTree)
      teardownAcpBridge(customKillTree)
    },
  }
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

function startAcpBridge(binaryPath: string, dataRoot: string, spawnFn = spawn, killTreeFn = killTreeDefault): void {
  teardownAcpBridge(killTreeFn)

  acpProcess = spawnFn(binaryPath, ['acp'], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env, FATIAO_DATA_ROOT: dataRoot },
    windowsHide: true,
  })

  acpProcess.stdout?.on('data', () => {})
  acpProcess.stderr?.on('data', () => {})

  acpTeardownTimer = setTimeout(() => {
    if (acpProcess && !acpProcess.killed) {
      try { acpProcess.kill('SIGTERM') } catch {}
      setTimeout(() => {
        try { acpProcess?.kill('SIGKILL') } catch {}
        acpProcess = null
        acpTeardownTimer = null
      }, 5000).unref()
    }
  }, 300_000)
}

function teardownAcpBridge(killTreeFn = killTreeDefault): void {
  if (acpTeardownTimer) {
    clearTimeout(acpTeardownTimer)
    acpTeardownTimer = null
  }
  if (acpProcess) {
    if (typeof acpProcess.pid === 'number') {
      void Promise.resolve(killTreeFn(acpProcess.pid)).catch(() => {})
    } else {
      try { acpProcess.kill('SIGTERM') } catch {}
    }
    acpProcess = null
  }
}

function cancelPendingLogin(killTreeFn = killTreeDefault): void {
  if (pendingLoginAbort) {
    pendingLoginAbort.abort()
    pendingLoginAbort = null
  }
  teardownAcpBridge(killTreeFn)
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

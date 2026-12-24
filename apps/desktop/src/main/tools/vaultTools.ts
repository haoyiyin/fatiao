// tools/vaultTools.ts — host agent tools for the per-bot encrypted credential vault (#120).
//
//   vault.list         list non-secret metadata for the ACTIVE bot
//   vault.search       search metadata for the ACTIVE bot
//   vault.httpRequest  call an allowlisted HTTPS endpoint with a credential's
//                      auth header injected host-side, manual redirect loop
//                      re-checked per hop, response fully scrubbed of the secret
//
// The active bot id is ALWAYS resolved on the host from the current agent
// session; tools never accept a `botId` argument. The real secret never leaves
// the main process except inside a scrubbed outbound HTTP request, and every
// response/error string is redacted before returning.
import { z } from 'zod'
import type { Observation, ToolDef } from './types'
import { listToolDefs, register } from './registry'
import { getCurrentAgentSessionId } from '../agent/runContext'
import { botIdFromMainChatId } from '../session/paths'
import { getSessionEntry, sessionBotIdOf } from '../session/store'
import { assertSafeUrl, assertResolvedIp } from './urlGuard'
import { isLocalhostHostname, matchDomainUrl } from '../bots/credentials/domainMatch'
import { redactHeaders, redactSecrets } from '../bots/credentials/redact'
import {
  listBotCredentials,
  resolveBotCredentialForUse,
  searchBotCredentials,
} from '../bots/credentials/store'
import type { BotApiKeyMetadata, BotCredentialMetadata } from '../bots/credentials/types'
import { requestVaultCredentialPrompt } from '../bots/credentials/vaultPromptUi'

const DEFAULT_TIMEOUT_MS = 30_000
const MAX_TIMEOUT_MS = 120_000
const MAX_REDIRECTS = 5
const DEFAULT_MAX_RESPONSE_BYTES = 200 * 1024

const HTTP_METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD'] as const
type HttpMethod = (typeof HTTP_METHODS)[number]

function dataRoot(): string {
  return process.env['FATIAO_DATA_ROOT'] ?? ''
}

/** Resolve the active bot from the host run context (never from tool args). */
export function resolveActiveVaultBotId(): string {
  try {
    const sid = getCurrentAgentSessionId()
    if (sid) {
      const mainBotId = botIdFromMainChatId(sid)
      if (mainBotId) return mainBotId
      const entry = getSessionEntry(sid)
      const botId = sessionBotIdOf(entry)
      if (botId) return botId
    }
  } catch {
    /* outside a session or selfcheck — fall through to default */
  }
  return 'default'
}

// ── Schemas ──

const CredentialKindSchema = z.enum(['login', 'api_key'])

const ListSchema = z
  .object({
    kind: CredentialKindSchema.optional(),
  })
  .strict()

const SearchSchema = z
  .object({
    query: z.string().max(512).optional(),
    kind: CredentialKindSchema.optional(),
    domain: z.string().max(512).optional(),
  })
  .strict()

const HttpRequestSchema = z
  .object({
    credentialId: z.string().min(1).max(128),
    url: z.string().min(1).max(4096),
    method: z.enum(HTTP_METHODS).optional(),
    headers: z.record(z.string(), z.string()).optional(),
    body: z.string().max(1024 * 1024).optional(),
    timeoutMs: z.number().int().min(1).max(MAX_TIMEOUT_MS).optional(),
  })
  .strict()

const RequestCredentialSchema = z
  .object({
    mode: z.enum(['create', 'update']).optional(),
    credentialId: z.string().min(1).optional(),
    kind: z.enum(['login', 'api_key']),
    label: z.string().max(120).optional(),
    domains: z.array(z.string()).optional(),
    allowedDomains: z.array(z.string()).optional(),
    username: z.string().max(256).optional(),
    authScheme: z.enum(['bearer', 'header', 'basic']).optional(),
    headerName: z.string().max(128).optional(),
    envVarName: z.string().max(128).optional(),
    allowBashEnv: z.boolean().optional(),
    notes: z.string().max(500).optional(),
    reason: z.string().max(500).optional(),
  })
  .strict()

export type VaultHttpRequestArgs = z.infer<typeof HttpRequestSchema>

export type VaultDnsVerdict =
  | { ok: true }
  | { ok: false; message: string; fatiaoCode?: string }

type VaultDnsCheckResult = VaultDnsVerdict | boolean

/** Dependency injection seam for deterministic selfchecks. */
export interface VaultHttpRequestDeps {
  dataRoot?: string
  botId?: string
  fetch?: typeof fetch
  fetchFn?: typeof fetch
  dnsCheck?: (hostname: string) => Promise<VaultDnsCheckResult>
  dnsCheckFn?: (hostname: string) => Promise<VaultDnsCheckResult>
  maxResponseBytes?: number
}

function failureMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function fail(message: string, secrets: readonly string[] = []): Observation {
  return { ok: false, message: redactSecrets(message, secrets) }
}

function headersToRecord(headers: unknown): Record<string, string> {
  const out: Record<string, string> = {}
  if (!headers) return out
  if (typeof (headers as { forEach?: unknown }).forEach === 'function') {
    ;(headers as { forEach: (cb: (value: string, key: string) => void) => void }).forEach((value, key) => {
      out[String(key)] = String(value)
    })
    return out
  }
  if (typeof (headers as { entries?: unknown }).entries === 'function') {
    const entries = (headers as { entries: () => Iterable<[string, string]> }).entries()
    for (const [key, value] of entries) out[String(key)] = String(value)
    return out
  }
  if (typeof headers === 'object') {
    for (const [key, value] of Object.entries(headers as Record<string, unknown>)) {
      out[key] = Array.isArray(value) ? value.map(String).join(', ') : String(value)
    }
  }
  return out
}

function getHeaderCaseInsensitive(headers: Record<string, string>, name: string): string | undefined {
  const wanted = name.toLowerCase()
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === wanted) return value
  }
  return undefined
}

async function readBoundedBody(
  resp: Response,
  maxBytes: number,
): Promise<{ text: string; truncated: boolean }> {
  const rawBody = (resp as unknown as { body?: unknown }).body
  const readerFactory = rawBody as
    | { getReader?: () => { read: () => Promise<{ done?: boolean; value?: unknown }>; cancel?: () => Promise<void> } }
    | null
    | undefined
  if (readerFactory && typeof readerFactory.getReader === 'function') {
    const reader = readerFactory.getReader()
    const chunks: Buffer[] = []
    let total = 0
    let truncated = false
    try {
      while (true) {
        const step = await reader.read()
        if (step.done) break
        const chunk: Buffer = Buffer.isBuffer(step.value)
          ? step.value
          : step.value instanceof Uint8Array
            ? Buffer.from(step.value)
            : Buffer.from(String(step.value ?? ''), 'utf8')
        if (total + chunk.length > maxBytes) {
          const remain = Math.max(0, maxBytes - total)
          if (remain > 0) chunks.push(chunk.subarray(0, remain))
          total += remain
          truncated = true
          try {
            await reader.cancel?.()
          } catch {
            /* cancel best-effort */
          }
          break
        }
        chunks.push(chunk)
        total += chunk.length
      }
    } finally {
      /* reader consumed or cancelled */
    }
    return { text: Buffer.concat(chunks).toString('utf8'), truncated }
  }
  if (typeof (resp as { arrayBuffer?: unknown }).arrayBuffer === 'function') {
    const buffer = Buffer.from(await resp.arrayBuffer())
    if (buffer.length > maxBytes) {
      return { text: buffer.subarray(0, maxBytes).toString('utf8'), truncated: true }
    }
    return { text: buffer.toString('utf8'), truncated: false }
  }
  if (typeof (resp as { text?: unknown }).text === 'function') {
    const text = await resp.text()
    const buffer = Buffer.from(text, 'utf8')
    if (buffer.length > maxBytes) {
      return { text: buffer.subarray(0, maxBytes).toString('utf8'), truncated: true }
    }
    return { text, truncated: false }
  }
  return { text: '', truncated: false }
}

function buildRequestHeaders(
  meta: BotApiKeyMetadata,
  apiKey: string,
  callerHeaders: Record<string, string> | undefined,
): Record<string, string> {
  const blocked = new Set<string>(['authorization'])
  if (meta.headerName) blocked.add(meta.headerName.toLowerCase())
  if (meta.authScheme === 'header' && meta.headerName) blocked.add(meta.headerName.toLowerCase())

  const out: Record<string, string> = {}
  for (const [key, value] of Object.entries(callerHeaders ?? {})) {
    if (blocked.has(key.toLowerCase())) continue
    out[key] = String(value)
  }

  if (meta.authScheme === 'bearer') {
    out['Authorization'] = `Bearer ${apiKey}`
  } else if (meta.authScheme === 'basic') {
    out['Authorization'] = `Basic ${Buffer.from(apiKey, 'utf8').toString('base64')}`
  } else {
    const headerName = meta.headerName
    if (!headerName) throw new Error('Credential is missing headerName for header auth')
    out[headerName] = apiKey
  }
  return out
}

/** Execute `vault.httpRequest` with injectable fetch/DNS for tests. */
export async function executeVaultHttpRequest(
  args: VaultHttpRequestArgs,
  deps: VaultHttpRequestDeps = {},
): Promise<Observation> {
  const root = deps.dataRoot ?? dataRoot()
  if (!root) return fail('FATIAO_DATA_ROOT is not set')
  const botId = deps.botId ?? resolveActiveVaultBotId()
  const resolved = resolveBotCredentialForUse(root, botId, args.credentialId)
  if (!resolved.ok) return fail(resolved.error)
  const credential = resolved.credential
  if (credential.meta.kind !== 'api_key' || !('apiKey' in credential)) {
    return fail('vault.httpRequest requires an api_key credential')
  }
  const meta = credential.meta
  const apiKey = credential.apiKey
  const secrets = [apiKey]
  const allowedDomains = meta.allowedDomains
  if (!Array.isArray(allowedDomains) || allowedDomains.length === 0) {
    return fail('Credential has no allowedDomains; HTTP requests are refused', secrets)
  }

  const matched = matchDomainUrl(args.url, allowedDomains)
  if (!matched.ok) return fail(`URL blocked: ${matched.reason}`, secrets)
  const safeUrl = assertSafeUrl(matched.url.href)
  if (!safeUrl.ok) return fail(safeUrl.message, secrets)

  const fetchFn = deps.fetchFn ?? deps.fetch ?? globalThis.fetch
  if (typeof fetchFn !== 'function') return fail('No fetch implementation available', secrets)
  const dnsCheck = deps.dnsCheckFn ?? deps.dnsCheck ?? assertResolvedIp
  const maxResponseBytes = Math.max(1, deps.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES)
  const timeoutMs = Math.min(Math.max(args.timeoutMs ?? DEFAULT_TIMEOUT_MS, 1), MAX_TIMEOUT_MS)
  const deadline = Date.now() + timeoutMs

  let currentUrl = matched.url
  let method: HttpMethod = (args.method ?? 'GET') as HttpMethod
  let body: string | undefined = args.body
  let redirects = 0
  let requestHeaders = buildRequestHeaders(meta, apiKey, args.headers)

  while (true) {
    if (!isLocalhostHostname(currentUrl.hostname)) {
      const dns = await dnsCheck(currentUrl.hostname)
      const dnsOk = typeof dns === 'boolean' ? dns : dns?.ok === true
      if (!dnsOk) {
        const message =
          typeof dns === 'object' && dns && 'message' in dns && typeof dns.message === 'string'
            ? dns.message
            : `DNS/SSRF check failed for ${currentUrl.hostname}`
        return fail(message, secrets)
      }
    }
    const remaining = deadline - Date.now()
    if (remaining <= 0) return fail(`Request timed out after ${timeoutMs}ms`, secrets)

    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout> | undefined
    const timeoutPromise = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        controller.abort()
        reject(new Error(`Request timed out after ${timeoutMs}ms`))
      }, remaining)
    })
    const requestPromise = Promise.resolve().then(() =>
      fetchFn(currentUrl.href, {
        method,
        headers: requestHeaders,
        body: method === 'GET' || method === 'HEAD' ? undefined : body,
        redirect: 'manual',
        signal: controller.signal,
      }),
    )

    let resp: Response
    try {
      resp = (await Promise.race([requestPromise, timeoutPromise])) as Response
    } catch (error) {
      return fail(`Request failed: ${failureMessage(error)}`, secrets)
    } finally {
      if (timer) clearTimeout(timer)
    }

    const responseHeaders = headersToRecord((resp as unknown as { headers?: unknown }).headers)
    const status = Number((resp as unknown as { status?: unknown }).status ?? 0)
    const location = getHeaderCaseInsensitive(responseHeaders, 'location')
    const isRedirect =
      status === 301 || status === 302 || status === 303 || status === 307 || status === 308

    if (isRedirect && location) {
      redirects++
      if (redirects > MAX_REDIRECTS) return fail('Too many redirects', secrets)
      let nextUrl: URL
      try {
        nextUrl = new URL(location, currentUrl)
      } catch {
        return fail('Invalid redirect location', secrets)
      }
      const nextMatch = matchDomainUrl(nextUrl.href, allowedDomains)
      if (!nextMatch.ok) {
        return fail(`Redirect blocked: ${nextMatch.reason}`, secrets)
      }
      const nextSafe = assertSafeUrl(nextMatch.url.href)
      if (!nextSafe.ok) return fail(nextSafe.message, secrets)

      if (status === 303 || ((status === 301 || status === 302) && method === 'POST')) {
        method = 'GET'
        body = undefined
      }
      currentUrl = nextMatch.url
      requestHeaders = buildRequestHeaders(meta, apiKey, args.headers)
      continue
    }

    const { text, truncated } = await readBoundedBody(resp, maxResponseBytes)
    const statusText = redactSecrets(
      String((resp as unknown as { statusText?: unknown }).statusText ?? ''),
      secrets,
    )
    return {
      ok: true,
      value: {
        status,
        statusText,
        headers: redactHeaders(responseHeaders, secrets),
        body: redactSecrets(text, secrets),
        url: redactSecrets(currentUrl.href, secrets),
        truncated,
        redirects,
      },
    }
  }
}

async function vaultList(args: unknown): Promise<Observation> {
  const parsed = ListSchema.safeParse(args)
  if (!parsed.success) return fail(parsed.error.issues.map((i) => i.message).join('; '))
  const root = dataRoot()
  if (!root) return fail('FATIAO_DATA_ROOT is not set')
  const botId = resolveActiveVaultBotId()
  try {
    let items = listBotCredentials(root, botId)
    if (parsed.data.kind) items = items.filter((item) => item.kind === parsed.data.kind)
    return { ok: true, value: { items, total: items.length } }
  } catch (error) {
    return fail(failureMessage(error))
  }
}

async function vaultSearch(args: unknown): Promise<Observation> {
  const parsed = SearchSchema.safeParse(args)
  if (!parsed.success) return fail(parsed.error.issues.map((i) => i.message).join('; '))
  const root = dataRoot()
  if (!root) return fail('FATIAO_DATA_ROOT is not set')
  const botId = resolveActiveVaultBotId()
  try {
    const items = searchBotCredentials(root, botId, parsed.data)
    return { ok: true, value: { items, total: items.length } }
  } catch (error) {
    return fail(failureMessage(error))
  }
}

async function vaultHttpRequest(args: unknown): Promise<Observation> {
  const parsed = HttpRequestSchema.safeParse(args)
  if (!parsed.success) return fail(parsed.error.issues.map((i) => i.message).join('; '))
  return executeVaultHttpRequest(parsed.data)
}

async function vaultRequestCredential(args: unknown): Promise<Observation> {
  const parsed = RequestCredentialSchema.safeParse(args)
  if (!parsed.success) return fail(parsed.error.issues.map((i) => i.message).join('; '))
  const root = dataRoot()
  if (!root) return fail('FATIAO_DATA_ROOT is not set')
  let sessionId: string | null = null
  try {
    sessionId = getCurrentAgentSessionId()
  } catch {
    sessionId = null
  }
  if (!sessionId) return fail('No active agent session context')
  const botId = resolveActiveVaultBotId()
  const req = parsed.data
  const effectiveMode: 'create' | 'update' =
    req.mode ?? (req.credentialId ? 'update' : 'create')

  let existing: BotCredentialMetadata | undefined
  if (effectiveMode === 'update' || req.credentialId) {
    if (!req.credentialId) return fail('credentialId is required when mode is update')
    try {
      existing = listBotCredentials(root, botId).find((item) => item.id === req.credentialId)
    } catch (error) {
      return fail(failureMessage(error))
    }
    if (!existing) return fail('Bot credential not found in the active bot vault')
    if (existing.kind !== req.kind) {
      return fail('Credential kind does not match the existing entry')
    }
  }

  let opts: Parameters<typeof requestVaultCredentialPrompt>[0]
  if (existing) {
    if (existing.kind === 'login') {
      opts = {
        sessionId,
        botId,
        dataRoot: root,
        mode: 'update',
        kind: 'login',
        credentialId: existing.id,
        existingLabel: existing.label,
        label: req.label ?? existing.label,
        domains: req.domains ?? existing.domains,
        username: req.username ?? existing.username,
        notes: req.notes ?? existing.notes,
        ...(req.reason !== undefined ? { reason: req.reason } : {}),
      }
    } else {
      opts = {
        sessionId,
        botId,
        dataRoot: root,
        mode: 'update',
        kind: 'api_key',
        credentialId: existing.id,
        existingLabel: existing.label,
        label: req.label ?? existing.label,
        allowedDomains: req.allowedDomains ?? existing.allowedDomains,
        authScheme: req.authScheme ?? existing.authScheme,
        ...((req.headerName ?? existing.headerName) !== undefined
          ? { headerName: req.headerName ?? existing.headerName }
          : {}),
        ...((req.envVarName ?? existing.envVarName) !== undefined
          ? { envVarName: req.envVarName ?? existing.envVarName }
          : {}),
        allowBashEnv: req.allowBashEnv ?? existing.allowBashEnv,
        ...((req.notes ?? existing.notes) !== undefined
          ? { notes: req.notes ?? existing.notes }
          : {}),
        ...(req.reason !== undefined ? { reason: req.reason } : {}),
      }
    }
  } else {
    opts = {
      sessionId,
      botId,
      dataRoot: root,
      mode: 'create',
      kind: req.kind,
      ...(req.label !== undefined ? { label: req.label } : {}),
      ...(req.domains !== undefined ? { domains: req.domains } : {}),
      ...(req.allowedDomains !== undefined ? { allowedDomains: req.allowedDomains } : {}),
      ...(req.username !== undefined ? { username: req.username } : {}),
      ...(req.authScheme !== undefined ? { authScheme: req.authScheme } : {}),
      ...(req.headerName !== undefined ? { headerName: req.headerName } : {}),
      ...(req.envVarName !== undefined ? { envVarName: req.envVarName } : {}),
      ...(req.allowBashEnv !== undefined ? { allowBashEnv: req.allowBashEnv } : {}),
      ...(req.notes !== undefined ? { notes: req.notes } : {}),
      ...(req.reason !== undefined ? { reason: req.reason } : {}),
    }
  }

  const result = await requestVaultCredentialPrompt(opts)
  if (!result.ok) {
    if (result.error) return fail(result.error)
    if (result.cancelled) return fail('Credential prompt cancelled by user')
    return fail(result.message ?? 'Credential prompt failed')
  }
  return {
    ok: true,
    value: {
      action: result.action,
      credential: result.credential,
    },
  }
}

export const VAULT_TOOLS: ToolDef[] = [
  {
    name: 'vault.list',
    description:
      'List the current bot’s stored credentials as non-secret metadata (id, label, kind, domains, username/auth scheme). Secrets are never returned; use vault.httpRequest to make an authenticated request.',
    schema: ListSchema,
    fn: vaultList,
  },
  {
    name: 'vault.search',
    description:
      'Search the current bot’s stored credential metadata by text, kind or domain. Secrets are never returned.',
    schema: SearchSchema,
    fn: vaultSearch,
  },
  {
    name: 'vault.httpRequest',
    description:
      'Make an HTTP request to a domain allowed by one of the current bot’s api_key credentials. The host injects the credential’s auth header, re-checks allowed domains on every redirect, and redacts the secret from the response.',
    schema: HttpRequestSchema,
    fn: vaultHttpRequest,
  },
  {
    name: 'vault.requestCredential',
    description:
      'Ask the user to add or update a credential in the current bot’s encrypted vault via an in-chat prompt. Only non-secret metadata is returned; secrets never enter the chat or transcripts.',
    schema: RequestCredentialSchema,
    fn: vaultRequestCredential,
  },
]

export const VAULT_TOOL_NAMES = VAULT_TOOLS.map((t) => t.name)

export function registerVaultTools(): void {
  const existing = new Set(listToolDefs().map((def) => def.name))
  for (const def of VAULT_TOOLS) {
    if (!existing.has(def.name)) register(def)
  }
}

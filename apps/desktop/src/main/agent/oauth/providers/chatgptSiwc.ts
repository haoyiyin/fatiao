import { sanitizeOAuthError, type FatiaoCredentialStore, type OAuthAdapterContext, type OAuthForwardContext, type OAuthForwardRequest, type OAuthLoginContext, type OAuthLoginNotifyEvent, type OAuthModelDef, type OAuthStoredCredential, type OAuthSubscriptionAdapter, type QuotaSnapshot, type QuotaWindow, type QuotaWindowStatus } from '../types'
import { OAuthCredentialExpiredError } from '../types'
import type { Server } from 'node:http'
import * as http from 'node:http'
import { join } from 'node:path'
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import * as os from 'node:os'
import * as zlib from 'node:zlib'
import { getOAuthCredentialStore } from '../storeRef'
import { extractCodexIdentity, transformToCodexResponsesBody, parseWhamUsageSnapshot, formatCodexWindowName } from './chatgptCodex'
import { markFallbackModelList, OAUTH_LIST_MODELS_TIMEOUT_MS } from './shared'
import { singleFlightRefresh } from './shared'
import { createCodexResponseInspectorStream, inspectCodexHeadersForDowngrade, type ChatgptObservation } from './chatgptDowngrade'

const CODEX_CLIENT_ID = 'app_EMoamEEZ73f0CkXaXp7hrann'
const AUTH_BASE_URL = 'https://auth.openai.com'
const CODEX_BASE_URL = 'https://chatgpt.com/backend-api'
const CALLBACK_HOST = '127.0.0.1'
const CALLBACK_PORT = 1455
const HOST_ID_FILE = 'oauth-chatgpt-host-id'
const CLIENT_ID_KEY = 'clientId'
const HOST_ID_KEY = 'hostId'
const SUBJECT_KEY = 'subject'
const EMAIL_KEY = 'email'
const ID_TOKEN_KEY = 'idToken'
const LOGIN_HINT_KEY = 'login_hint'
const PLAN_KEY = 'plan'
const ACCOUNT_LABEL_KEY = 'accountLabel'

/** Default ChatGPT reasoning levels (Codex backend; `max` only when advertised). */
export const CHATGPT_DEFAULT_THINKING_LEVEL_MAP = Object.freeze({
  minimal: 'minimal',
  low: 'low',
  medium: 'medium',
  high: 'high',
  xhigh: 'xhigh',
} as const)

const CHATGPT_REASONING_LEVELS = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const

/** Map the backend's `supported_reasoning_levels` array into a pi thinkingLevelMap. */
function chatgptThinkingLevelMap(raw: unknown): Record<string, string> | undefined {
  if (!Array.isArray(raw)) return undefined
  const map: Record<string, string> = {}
  for (const item of raw) {
    const level =
      typeof item === 'string'
        ? item
        : item && typeof item === 'object' && typeof (item as { effort?: unknown }).effort === 'string'
          ? (item as { effort: string }).effort
          : undefined
    if (typeof level === 'string' && (CHATGPT_REASONING_LEVELS as readonly string[]).includes(level)) {
      map[level] = level
    }
  }
  return Object.keys(map).length > 0 ? map : undefined
}

let _codexProtocolVersion = '0.170.0'
export function setCodexProtocolVersion(version: string): void {
  if (typeof version === 'string' && version.trim()) _codexProtocolVersion = version.trim()
}
export function getCodexProtocolVersion(): string {
  return _codexProtocolVersion
}

let _downgradeObserver: ((obs: ChatgptObservation) => void) | null = null
export function setChatgptDowngradeObserver(fn: ((obs: ChatgptObservation) => void) | null): void {
  _downgradeObserver = fn
}

/**
 * Parse an HTTP Retry-After header into a positive span in SECONDS.
 * Accepts delta-seconds (`120`) and an HTTP-date. Anything else (garbage,
 * negative, `NaN`) returns undefined so callers can fall back safely —
 * `new Date(NaN).toISOString()` throws RangeError and must never be reached.
 */
export function parseRetryAfterSeconds(value: string | null | undefined, nowMs = Date.now()): number | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  if (trimmed === '') return undefined
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const seconds = Number(trimmed)
    // Reject absurd values that would overflow `new Date()` (Invalid time value).
    return Number.isFinite(seconds) && seconds > 0 && seconds <= 31_536_000 ? Math.ceil(seconds) : undefined
  }
  // Only attempt an HTTP-date parse when the value actually looks like a date
  // (Bare numerics were handled above; `Date.parse('-5')`/`Date.parse('12-3')`
  // quietly resolve to a year, which would fabricate a reset time.)
  if (!/[a-z]/i.test(trimmed)) return undefined
  const parsedDate = Date.parse(trimmed)
  if (!Number.isFinite(parsedDate) || parsedDate <= 0) return undefined
  const seconds = Math.ceil((parsedDate - nowMs) / 1000)
  return seconds > 0 ? seconds : 1
}

export function createChatgptSiwcAdapter(opts?: {
  fetchFn?: typeof globalThis.fetch
  authBaseUrl?: string
  apiBaseUrl?: string
  codexBaseUrl?: string
  originator?: string
  callbackPort?: number
  credentialStore?: FatiaoCredentialStore
  compressBody?: boolean
}): OAuthSubscriptionAdapter {
  const fetchFn: typeof globalThis.fetch = opts?.fetchFn ?? ((url, init) => globalThis.fetch(url, init))
  const authBaseUrl = opts?.authBaseUrl ?? AUTH_BASE_URL
  const codexBaseUrl = (opts?.codexBaseUrl ?? CODEX_BASE_URL).replace(/\/+$/, '')
  const originator = opts?.originator ?? 'codex-tui'
  const callbackPort = opts?.callbackPort ?? CALLBACK_PORT
  const credentialStore = opts?.credentialStore
  const compressBody = opts?.compressBody !== false
  const codexUserAgent = (): string => `codex-tui/${getCodexProtocolVersion()} (${process.platform} ${os.release()}; ${os.arch})`
  const TURN_STATE_MAX = 512
  const turnStateByAccountSession = new Map<string, string>()
  const rememberTurnState = (key: string, value: string): void => {
    if (!key || !value) return
    if (turnStateByAccountSession.has(key)) turnStateByAccountSession.delete(key)
    else if (turnStateByAccountSession.size >= TURN_STATE_MAX) {
      const oldest = turnStateByAccountSession.keys().next().value
      if (oldest !== undefined) turnStateByAccountSession.delete(oldest)
    }
    turnStateByAccountSession.set(key, value)
  }
  let plainBodyFallbackUntil = 0

  let server: Server | undefined

  async function ensureHostId(dataRoot: string): Promise<string> {
    const hostIdPath = join(dataRoot, HOST_ID_FILE)
    try {
      if (existsSync(hostIdPath)) {
        const content = readFileSync(hostIdPath, 'utf8').trim()
        // Normalize bare UUIDv4 to urn:uuid:<uuid>
        if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(content)) {
          const normalized = `urn:uuid:${content}`
          writeFileSync(hostIdPath, normalized, { mode: 0o600 })
          return normalized
        }
        if (content.startsWith('urn:uuid:')) {
          return content
        }
      }
    } catch {
      // ignore read errors
    }
    const uuid = randomUUID()
    try {
      mkdirSync(dataRoot, { recursive: true })
      const normalized = `urn:uuid:${uuid}`
      writeFileSync(hostIdPath, normalized, { mode: 0o600 })
      return normalized
    } catch {
      // ignore write errors
    }
    return `urn:uuid:${uuid}`
  }

  async function generatePkce(): Promise<{ verifier: string; challenge: string }> {
    const randomBytes = new Uint8Array(32)
    crypto.getRandomValues(randomBytes)
    const verifier = Buffer.from(randomBytes).toString('base64url')
    const encoder = new TextEncoder()
    const data = encoder.encode(verifier)
    const hash = await crypto.subtle.digest('SHA-256', data)
    const hashBuffer = Array.from(new Uint8Array(hash))
    const challenge = Buffer.from(hashBuffer).toString('base64url')
      .replace(/\+/g, '-')
      .replace(/\//g, '_')
      .replace(/=+$/, '')
    return { verifier, challenge }
  }

  async function decodeJwt(token: string): Promise<Record<string, unknown>> {
    const parts = token.split('.')
    if (parts.length !== 3) throw new Error('Invalid JWT format')
    const payload = parts[1]
    const decoder = new TextDecoder()
    const json = decoder.decode(Buffer.from(payload, 'base64url'))
    return JSON.parse(json)
  }

  async function validateIdToken(idToken: string, clientId: string, nonce: string, expectedSub?: string): Promise<{ email: string; plan: string; subject: string }> {
    const claims = await decodeJwt(idToken)
    const iss = claims.iss as string
    try {
      const origin = new URL(iss).origin
      if (origin !== 'https://auth.openai.com') throw new Error('Invalid issuer')
    } catch {
      throw new Error('Invalid issuer')
    }
    const aud = claims.aud as string | string[]
    const audList = Array.isArray(aud) ? aud : [aud]
    if (!audList.includes(clientId)) throw new Error('Invalid audience')
    if (claims.nonce !== nonce) throw new Error('Nonce mismatch')
    const sub = claims.sub as string
    if (!sub) throw new Error('Missing subject')
    if (expectedSub && sub !== expectedSub) throw new Error('Subject mismatch on reconnect')
    const email = claims.email as string
    if (!email) throw new Error('Missing email')
    let plan = claims.chatgpt_plan_type as string
    if (!plan) {
      const openAiAuth = claims['https://api.openai.com/auth'] as Record<string, unknown> | undefined
      if (openAiAuth?.chatgpt_plan_type) {
        plan = openAiAuth.chatgpt_plan_type as string
      }
    }
    const exp = claims.exp as number | undefined
    if (exp && Date.now() > exp * 1000 + 60_000) throw new Error('ID token expired')
    return { email, plan, subject: sub }
  }

  let callbackServer: Server | undefined
  let callbackResolve: ((value: { code: string; clientId?: string }) => void) | null = null
  let callbackReject: ((reason: Error) => void) | null = null

  async function createCallbackServer(state: string, signal: AbortSignal, originator: string): Promise<{ server: Server; boundPort: number }> {
    return new Promise((resolve, reject) => {
      const srv = http.createServer(async (req, res) => {
        try {
          const url = new URL(req.url!, `http://${CALLBACK_HOST}:${callbackPort}`);
          if (url.pathname !== '/auth/callback') {
            res.writeHead(404);
            res.end('Not found');
            return;
          }
          const code = url.searchParams.get('code');
          const clientId = url.searchParams.get('client_id') ?? undefined;
          const error = url.searchParams.get('error');
          if (error) {
            res.writeHead(400);
            res.end('Authorization failed');
            callbackReject?.(new Error(`OAuth error: ${error}`));
            return;
          }
          if (!code) {
            res.writeHead(400);
            res.end('Missing code');
            callbackReject?.(new Error('Missing authorization code'));
            return;
          }
          const receivedState = url.searchParams.get('state');
          if (receivedState !== state) {
            res.writeHead(400);
            res.end('State mismatch');
            callbackReject?.(new Error('State mismatch'));
            return;
          }
          res.writeHead(200);
          res.end('Authorized');
          callbackResolve?.({ code, clientId });
        } finally {
          req.destroy();
        }
      });
      const onAbort = () => { srv.close(() => {}); callbackReject?.(new Error('Login aborted')) };
      srv.on('error', (err) => {
        // EADDRINUSE must propagate: login() catches it and falls back to
        // manual paste (full callback URL / `code#state` / raw code). Silently
        // rebinding to an ephemeral port would send the browser to a port the
        // user never sees in the authorize redirect_uri.
        reject(err);
        callbackReject?.(err);
      });
      srv.listen(callbackPort, CALLBACK_HOST, () => {
        const boundPort = (srv.address() as import('net').AddressInfo).port;
        signal.addEventListener('abort', onAbort);
        callbackServer = srv;
        resolve({ server: srv, boundPort });
      });
      srv.on('close', () => {
        signal.removeEventListener('abort', onAbort);
      });
    });
  }

  function parseCodexAuthorizationInput(input: string): { code?: string; state?: string } {
    const value = input.trim();
    if (!value) return {};
    try {
      const url = new URL(value);
      return {
        code: url.searchParams.get('code') ?? undefined,
        state: url.searchParams.get('state') ?? undefined
      };
    } catch {
      // not a URL
    }
    if (value.includes('#')) {
      const [code, state] = value.split('#', 2);
      return { code, state };
    }
    if (value.includes('code=')) {
      const params = new URLSearchParams(value);
      return {
        code: params.get('code') ?? undefined,
        state: params.get('state') ?? undefined
      };
    }
    return { code: value };
  }

  async function waitForCallback(): Promise<{ code: string; clientId?: string }> {
    return new Promise((resolve, reject) => {
      callbackResolve = resolve
      callbackReject = reject
    })
  }

  async function exchangeCode(code: string, clientId: string, verifier: string, boundPort: number, signal: AbortSignal, authBaseUrl: string): Promise<{ access: string; refresh: string; expires: number; idToken: string }> {
    const body = new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      client_id: clientId,
      redirect_uri: `http://${CALLBACK_HOST}:${boundPort}/auth/callback`,
      code_verifier: verifier
    });
    const res = await fetchFn(`${authBaseUrl}/oauth/token`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'Accept': 'application/json'
      },
      body,
      signal
    });
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new Error(`ChatGPT token exchange failed (${res.status}): ${sanitizeOAuthError(text)}`);
    }
    const data = await res.json();
    return {
      access: data.access_token,
      refresh: data.refresh_token ?? '',
      expires: Date.now() + (data.expires_in ?? 3600) * 1000,
      idToken: data.id_token ?? ''
    };
  }

  const adapter: OAuthSubscriptionAdapter = {
    id: 'chatgpt-api',
    displayName: 'ChatGPT',
    authKinds: ['pkce'] as const,
    quotaSupport: 'hybrid' as const,
    usageUrl: 'https://chatgpt.com/settings/usage',
    subscribeUrl: 'https://chatgpt.com/#pricing',
    defaultApi: 'openai-responses',

    async login(ctx: OAuthLoginContext): Promise<void> {
      const hostId = await ensureHostId(ctx.dataRoot);
      const { verifier, challenge } = await generatePkce();
      const state = randomUUID();
      const credStore = credentialStore ?? getOAuthCredentialStore();
      if (!credStore) throw new Error('Credential store not configured');

      let boundPort = callbackPort;
      let server: Server | undefined;
      let serverError: Error | null = null;

      try {
        ({ server, boundPort } = await createCallbackServer(state, ctx.signal, originator));
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'EADDRINUSE') throw err;
        serverError = err as Error;
      }

      let code: string | undefined;
      let clientId: string | undefined;

      if (server) {
        const cbPromise = waitForCallback();
        cbPromise.catch(() => {});
        try {
          const existingCred = await credStore.read('chatgpt-api') as OAuthStoredCredential | undefined;
          const authorizeUrl = new URL(`${authBaseUrl}/oauth/authorize`);
          authorizeUrl.searchParams.set('response_type', 'code');
          authorizeUrl.searchParams.set('client_id', CODEX_CLIENT_ID);
          authorizeUrl.searchParams.set('redirect_uri', `http://${CALLBACK_HOST}:${boundPort}/auth/callback`);
          authorizeUrl.searchParams.set('scope', 'openid profile email offline_access');
          authorizeUrl.searchParams.set('code_challenge', challenge);
          authorizeUrl.searchParams.set('code_challenge_method', 'S256');
          authorizeUrl.searchParams.set('state', state);
          authorizeUrl.searchParams.set('id_token_add_organizations', 'true');
          authorizeUrl.searchParams.set('codex_cli_simplified_flow', 'true');
          authorizeUrl.searchParams.set('originator', originator);

          if (existingCred?.idToken) {
            authorizeUrl.searchParams.set('id_token_hint', existingCred.idToken);
          }
          if (existingCred?.email) {
            authorizeUrl.searchParams.set('login_hint', existingCred.email);
          }

          if (ctx.signal.aborted) throw new Error('Login aborted');
          ctx.notify({ type: 'auth_url', url: authorizeUrl.toString() });
          const opened = await ctx.openExternal?.(authorizeUrl.toString());
          if (opened === false) {
            ctx.notify({ type: 'info', message: 'Opening browser failed. Please visit the URL manually.' });
          }

          ({ code, clientId } = await cbPromise);
        } finally {
          server.close(() => {});
          callbackServer = undefined;
          callbackResolve = null;
          callbackReject = null;
        }
      }

      if (!code && serverError) {
        // Fallback to manual input: the local callback port is taken, so show
        // the authorize URL (with the configured callback port) and let the
        // user paste back the callback URL, `code#state`, or the raw code.
        const authorizeUrl = new URL(`${authBaseUrl}/oauth/authorize`);
        authorizeUrl.searchParams.set('response_type', 'code');
        authorizeUrl.searchParams.set('client_id', CODEX_CLIENT_ID);
        authorizeUrl.searchParams.set('redirect_uri', `http://${CALLBACK_HOST}:${boundPort}/auth/callback`);
        authorizeUrl.searchParams.set('scope', 'openid profile email offline_access');
        authorizeUrl.searchParams.set('code_challenge', challenge);
        authorizeUrl.searchParams.set('code_challenge_method', 'S256');
        authorizeUrl.searchParams.set('state', state);
        authorizeUrl.searchParams.set('id_token_add_organizations', 'true');
        authorizeUrl.searchParams.set('codex_cli_simplified_flow', 'true');
        authorizeUrl.searchParams.set('originator', originator);
        if (ctx.signal.aborted) throw new Error('Login aborted');
        ctx.notify({ type: 'auth_url', url: authorizeUrl.toString() });
        const opened = await ctx.openExternal?.(authorizeUrl.toString());
        if (opened === false) {
          ctx.notify({ type: 'info', message: 'Opening browser failed. Please visit the URL manually.' });
        }
        const manualInput = await ctx.prompt({
          type: 'text',
          message: 'Local callback port is in use. Paste the callback URL, code#state, or authorization code:',
          placeholder: 'http://localhost:1455/auth/callback?code=...',
          signal: ctx.signal
        });
        const parsed = parseCodexAuthorizationInput(manualInput);
        code = parsed.code;
        if (!code) throw new Error('Missing authorization code');
      }

      if (!code) throw new Error('Missing authorization code');

      const tokens = await exchangeCode(code, CODEX_CLIENT_ID, verifier, boundPort, ctx.signal, authBaseUrl);
      const identityCred: OAuthStoredCredential = { type: 'oauth', access: tokens.access, refresh: tokens.refresh, expires: tokens.expires, idToken: tokens.idToken };
      const { email, plan, subject, accountId } = extractCodexIdentity(identityCred);

      const saved = await credStore.modify('chatgpt-api', async (current) => {
        const newCred: OAuthStoredCredential = {
          type: 'oauth',
          access: tokens.access,
          refresh: tokens.refresh ?? '',
          expires: tokens.expires ?? 0,
          idToken: tokens.idToken,
          clientId: CODEX_CLIENT_ID,
          hostId,
          subject,
          email,
          accountLabel: email,
          plan,
          extra: { accountId }
        };
        return newCred as unknown as import('@earendil-works/pi-ai').Credential;
      });
      if (!saved) throw new OAuthCredentialExpiredError('Login failed');
    },

    async status(_ctx, cred) {
      return { signedIn: true, status: 'connected', accountLabel: cred.accountLabel ?? cred.email, plan: cred.plan };
    },

    async logout(ctx: OAuthAdapterContext): Promise<void> {
      const credStore = credentialStore ?? getOAuthCredentialStore()
      if (!credStore) return
      const cred = await credStore.read('chatgpt-api')
      if (!cred || cred.type !== 'oauth') return
      const oauthCred = cred as OAuthStoredCredential
      if (!oauthCred.refresh || !oauthCred.clientId) return
      try {
        const body = new URLSearchParams({
          token_type_hint: 'refresh_token',
          token: oauthCred.refresh,
          client_id: oauthCred.clientId,
        })
        await fetchFn(`${authBaseUrl}/oauth/revoke`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body,
        })
      } catch {
        // Best-effort revoke, ignore failures
      }
    },

    needsRefresh(cred: OAuthStoredCredential, nowMs: number): boolean {
      if (!cred.expires) return false
      return cred.expires - nowMs <= 180_000
    },

    async refresh(ctx: OAuthAdapterContext, cred: OAuthStoredCredential): Promise<OAuthStoredCredential> {
      if (!cred.refresh) throw new Error('No refresh token');
      const refreshToken = cred.refresh;
      return singleFlightRefresh('chatgpt-api', async (sharedSignal) => {
        try {
          const body = new URLSearchParams({
            grant_type: 'refresh_token',
            refresh_token: refreshToken,
            client_id: CODEX_CLIENT_ID
          });
          const signal = AbortSignal.any([sharedSignal, AbortSignal.timeout(20_000)]);
          const res = await fetchFn(`${authBaseUrl}/oauth/token`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/x-www-form-urlencoded',
              'Accept': 'application/json'
            },
            body,
            signal
          });
          if (!res.ok) {
            const text = await res.text().catch(() => '');
            const msg = sanitizeOAuthError(text);
            if (res.status === 401 || /invalid_grant|invalid_token|401/.test(msg)) {
              throw new OAuthCredentialExpiredError(msg);
            }
            throw new Error(`ChatGPT token refresh failed (${res.status}): ${msg}`);
          }
          const data = await res.json();
          const credStore = credentialStore ?? getOAuthCredentialStore();
          if (!credStore) throw new Error('Credential store not configured');
          const saved = await credStore.modify('chatgpt-api', async (current) => {
            if (!current || current.type !== 'oauth') return current;
            const c = current as OAuthStoredCredential;
            const updated: OAuthStoredCredential = {
              ...c,
              type: 'oauth',
              access: data.access_token,
              refresh: data.refresh_token ?? refreshToken ?? '',
              expires: Date.now() + (data.expires_in ?? 3600) * 1000,
              idToken: data.id_token ?? c?.idToken
            };
            return updated as unknown as import('@earendil-works/pi-ai').Credential;
          });
          if (!saved) throw new OAuthCredentialExpiredError('Refresh failed');
          return saved as unknown as OAuthStoredCredential;
        } catch (err) {
          if (err instanceof OAuthCredentialExpiredError) throw err;
          throw err;
        }
      }, ctx.signal);
    },

    async listModels(ctx: OAuthAdapterContext, cred: OAuthStoredCredential): Promise<OAuthModelDef[]> {
      const fallback = (): OAuthModelDef[] => markFallbackModelList(([
        { id: 'gpt-6.3-astra', name: 'GPT-6.3-Astra', api: 'openai-responses', reasoning: true, input: ['text', 'image'], contextWindow: 272000, maxTokens: 128000 },
        { id: 'gpt-6.2-sol', name: 'GPT-6.2-Sol', api: 'openai-responses', reasoning: true, input: ['text', 'image'], contextWindow: 272000, maxTokens: 128000 },
        { id: 'gpt-6-astra', name: 'GPT-6-Astra', api: 'openai-responses', reasoning: true, input: ['text', 'image'], contextWindow: 272000, maxTokens: 128000 },
        { id: 'gpt-5.6-luna', name: 'GPT-5.6-Luna', api: 'openai-responses', reasoning: true, input: ['text', 'image'], contextWindow: 272000, maxTokens: 128000 },
        { id: 'gpt-5.4', name: 'GPT-5.4', api: 'openai-responses', reasoning: true, input: ['text', 'image'], contextWindow: 272000, maxTokens: 128000 },
        { id: 'gpt-5.4-mini', name: 'GPT-5.4 mini', api: 'openai-responses', reasoning: true, input: ['text', 'image'], contextWindow: 272000, maxTokens: 128000 },
        { id: 'gpt-5.3-codex', name: 'GPT-5.3 Codex', api: 'openai-responses', reasoning: true, input: ['text', 'image'], contextWindow: 272000, maxTokens: 128000 },
        { id: 'gpt-5.3-codex-spark', name: 'GPT-5.3 Codex Spark', api: 'openai-responses', reasoning: true, input: ['text'], contextWindow: 128000, maxTokens: 128000 },
        { id: 'gpt-5.5', name: 'GPT-5.5', api: 'openai-responses', reasoning: true, input: ['text', 'image'], contextWindow: 272000, maxTokens: 128000 },
        { id: 'gpt-5.2-codex', name: 'GPT-5.2 Codex', api: 'openai-responses', reasoning: true, input: ['text', 'image'], contextWindow: 272000, maxTokens: 128000 }
      ] as OAuthModelDef[]).map((m) => ({ ...m, thinkingLevelMap: { ...CHATGPT_DEFAULT_THINKING_LEVEL_MAP } })));
      const doFetch = async (accessToken: string, accountId: unknown) => {
        const timeoutCtrl = new AbortController();
        const timer = setTimeout(() => timeoutCtrl.abort(), OAUTH_LIST_MODELS_TIMEOUT_MS);
        const signal = ctx.signal ? AbortSignal.any([ctx.signal, timeoutCtrl.signal]) : timeoutCtrl.signal;
        try {
          return await fetchFn(`${codexBaseUrl}/codex/models?client_version=${encodeURIComponent(getCodexProtocolVersion())}`, {
            headers: {
              'Authorization': `Bearer ${accessToken}`,
              ...(typeof accountId === 'string' && accountId ? { 'chatgpt-account-id': accountId } : {}),
              'originator': originator,
              'OpenAI-Beta': 'responses=experimental',
              'User-Agent': codexUserAgent()
            },
            signal
          });
        } finally { clearTimeout(timer); }
      };
      try {
        let res = await doFetch(cred.access, cred.extra?.accountId);
        if (res.status === 401 && cred.refresh) {
          try {
            if (!adapter.refresh) throw new Error('refresh unavailable');
            const renewed = await adapter.refresh(ctx, cred);
            res = await doFetch(renewed.access, typeof renewed.extra?.accountId === 'string' ? renewed.extra.accountId : cred.extra?.accountId);
          } catch { return fallback(); }
        }
        if (!res.ok) throw new Error(`Model list request failed: ${res.status}`);
        const json = await res.json();
        if (Array.isArray(json.models) && json.models.length > 0) {
          const seen = new Set<string>();
          const items: Array<{ model: any; idx: number }> = [];
          json.models.forEach((model: any, idx: number) => {
            const id = typeof model?.slug === 'string' && model.slug.trim() ? model.slug.trim() : typeof model?.id === 'string' && model.id.trim() ? model.id.trim() : '';
            if (!id) return;
            if (model.supported_in_api === false) return;
            if (model.visibility === 'hide' || model.visibility === 'none') return;
            if (seen.has(id)) return;
            seen.add(id);
            items.push({ model, idx });
          });
          const hasPriority = items.some(({model}) => typeof model.priority === 'number' && Number.isFinite(model.priority));
          if (hasPriority) {
            // Upstream assigns smaller positive integers to higher-priority
            // flagship models (e.g. gpt-6.3-astra=1, gpt-5.6-luna=12), so sort
            // ascending; missing/non-numeric priority sorts last.
            items.sort((a, b) => {
              const pa = typeof a.model.priority === 'number' && Number.isFinite(a.model.priority) ? a.model.priority : Infinity;
              const pb = typeof b.model.priority === 'number' && Number.isFinite(b.model.priority) ? b.model.priority : Infinity;
              if (pa !== pb) return pa - pb;
              return a.idx - b.idx;
            });
          }
          const mapped = items.map(({model}) => {
            const reasoning = typeof model.reasoning === 'boolean' ? model.reasoning : (Array.isArray(model.supported_reasoning_levels) ? model.supported_reasoning_levels.length > 0 : true);
            const thinkingLevelMap = reasoning
              ? (chatgptThinkingLevelMap(model.supported_reasoning_levels) ?? { ...CHATGPT_DEFAULT_THINKING_LEVEL_MAP })
              : undefined;
            return {
              id: typeof model.slug === 'string' && model.slug.trim() ? model.slug.trim() : model.id,
              name: model.display_name || model.name,
              api: 'openai-responses' as const,
              reasoning,
              ...(thinkingLevelMap ? { thinkingLevelMap } : {}),
              input: model.input_modalities || ['text', 'image'],
              contextWindow: model.context_window || 272000,
              maxTokens: model.max_output_tokens || 128000
            };
          });
          if (mapped.length > 0) return mapped;
        }
      } catch {
        // Fallback to curated catalog
      }
      return fallback();
    },

    async forwardRequest(ctx: OAuthForwardContext, req: OAuthForwardRequest): Promise<Response> {
      const cred = await ctx.getCredential();
      if (!cred || cred.type !== 'oauth') throw new Error('Not signed in');
      const oauthCred = cred as OAuthStoredCredential;

      const headers = new Headers(req.headers);
      const internalProbe = headers.get('x-fatiao-internal-probe') === '1';
      const turnReset = headers.get('x-fatiao-turn-reset') === '1';
      const sessionHeader = headers.get('x-fatiao-session-id') ||
        headers.get('session_id') ||
        headers.get('session-id') ||
        headers.get('x-session-id') ||
        headers.get('x-client-request-id');
      for (const k of ['authorization', 'cookie', 'x-api-key', 'host', 'content-length', 'accept-encoding', 'content-encoding', 'x-codex-turn-state']) {
        headers.delete(k);
      }
      // Strip all internal Fatiao headers before sending upstream.
      for (const key of [...headers.keys()]) {
        if (key.toLowerCase().startsWith('x-fatiao-')) headers.delete(key);
      }

      // Parse original body before any transformation/compression.
      let originalBody: any = undefined;
      if (req.body.length > 0) {
        try { originalBody = JSON.parse(Buffer.from(req.body).toString()); } catch { originalBody = undefined; }
      }
      const requestedModel = typeof originalBody?.model === 'string' ? originalBody.model : '';

      // Add Codex-specific headers
      headers.set('Authorization', `Bearer ${oauthCred.access}`);
      const accountId = typeof oauthCred.extra?.accountId === 'string' && oauthCred.extra.accountId ? oauthCred.extra.accountId : '';
      if (accountId) headers.set('chatgpt-account-id', accountId);
      headers.set('originator', originator);
      headers.set('OpenAI-Beta', 'responses=experimental');
      headers.set('Accept', 'text/event-stream');
      headers.set('Content-Type', 'application/json');
      headers.set('User-Agent', codexUserAgent());

      // Extract session id from headers or body
      const sessionId = sessionHeader ||
        (typeof originalBody?.prompt_cache_key === 'string' && originalBody.prompt_cache_key ? originalBody.prompt_cache_key : undefined);

      if (sessionId) {
        headers.set('session-id', sessionId);
        headers.set('x-client-request-id', sessionId);
      }

      // Per-account+session turn state isolation.
      const turnKey = accountId && sessionId ? `${accountId}:${sessionId}` : '';
      if (turnKey) {
        if (turnReset) {
          turnStateByAccountSession.delete(turnKey);
        } else {
          const cachedTurnState = turnStateByAccountSession.get(turnKey);
          if (cachedTurnState) headers.set('x-codex-turn-state', cachedTurnState);
        }
      }

      // Transform request body
      let body = req.body;
      if (originalBody !== undefined) {
        const transformedBody = transformToCodexResponsesBody(originalBody);
        body = Buffer.from(JSON.stringify(transformedBody));
      }

      // Build URL — pi-ai's openai-responses client POSTs to `${baseUrl}/responses`
      // (gateway forwards `/responses`), and the Codex backend endpoint is
      // `${CODEX_BASE_URL}/codex/responses`. Any other inbound path is kept as a
      // suffix under that endpoint so nothing is silently rewritten twice.
      let path = req.path;
      if (path === '/v1/responses' || path.startsWith('/v1/responses/')) {
        path = path.slice('/v1/responses'.length);
      } else if (path === '/responses' || path.startsWith('/responses/')) {
        path = path.slice('/responses'.length);
      } else if (path === '/v1' || path.startsWith('/v1/')) {
        path = path.slice(3);
      }
      const url = `${codexBaseUrl}/codex/responses${path}${req.search}`;

      const zstdCompress = (zlib as unknown as { zstdCompressSync?: (b: Uint8Array) => Buffer }).zstdCompressSync;
      const canCompress = body.byteLength > 0 && compressBody && Date.now() >= plainBodyFallbackUntil && typeof zstdCompress === 'function';

      const send = async (useCompression: boolean): Promise<Response> => {
        const sendHeaders = new Headers(headers);
        let sendBody: Uint8Array | undefined = body.byteLength > 0 ? body : undefined;
        if (useCompression && body.byteLength > 0) {
          const zstd = (zlib as unknown as { zstdCompressSync?: (b: Uint8Array) => Buffer }).zstdCompressSync;
          if (typeof zstd === 'function') {
            sendBody = zstd(body);
            sendHeaders.set('Content-Encoding', 'zstd');
            sendHeaders.set('Accept-Encoding', 'gzip, deflate, br, zstd');
          }
        }
        return fetchFn(url, {
          method: req.method,
          headers: Object.fromEntries(sendHeaders.entries()),
          body: sendBody as unknown as BodyInit | undefined,
          signal: ctx.signal,
        });
      };

      let usedCompression = canCompress;
      let res = await send(usedCompression);
      if (usedCompression) {
        let rejected = res.status === 400 || res.status === 415 || res.status === 422;
        if (!rejected && !res.ok && res.status >= 400 && res.status < 500 && res.status !== 401 && res.status !== 403 && res.status !== 429) {
          try {
            const clone = typeof res.clone === 'function' ? res.clone() : null;
            if (clone) {
              const text = await clone.text();
              rejected = /content[-_ ]?encoding|zstd|unsupported.*encod|encod.*not\s+supported/i.test(text);
            }
          } catch { /* ignore */ }
        }
        if (rejected) {
          await res.body?.cancel().catch(() => {});
          plainBodyFallbackUntil = Date.now() + 10 * 60 * 1000;
          usedCompression = false;
          res = await send(false);
        }
      }

      // Capture upstream turn state for this account+session slot.
      if (turnKey) {
        const nextTurnState = res.headers?.get?.('x-codex-turn-state');
        if (typeof nextTurnState === 'string' && nextTurnState.trim()) {
          rememberTurnState(turnKey, nextTurnState.trim());
        }
      }

      // Passive downgrade observation (skipped for explicit internal probes).
      let finalRes = res;
      if (res.ok && !internalProbe && requestedModel && _downgradeObserver) {
        const observer = _downgradeObserver;
        if (res.body) {
          try {
            const inspector = createCodexResponseInspectorStream({
              requestedModel,
              headers: res.headers,
              source: 'passive',
              onObservation: (obs) => {
                try { observer(obs); } catch { /* observer must not break forwarding */ }
              },
            });
            const inspectedBody = res.body.pipeThrough(inspector);
            finalRes = new Response(inspectedBody, {
              status: res.status,
              statusText: res.statusText,
              headers: res.headers,
            });
          } catch {
            finalRes = res;
          }
        } else {
          const headerHit = inspectCodexHeadersForDowngrade(requestedModel, res.headers);
          if (headerHit?.downgraded) {
            try {
              observer({
                kind: 'downgraded',
                requestedModel,
                actualModel: headerHit.actualModel,
                reason: headerHit.reason,
                source: 'passive',
                observedAt: new Date().toISOString(),
              });
            } catch { /* ignore */ }
          }
        }
      }

      await ctx.onResponse(finalRes);
      return finalRes;
    },

    async readQuota(ctx: OAuthAdapterContext, cred: OAuthStoredCredential): Promise<QuotaSnapshot> {
      try {
        const timeoutCtrl = new AbortController();
        const timer = setTimeout(() => timeoutCtrl.abort(), 15_000);
        const signal = ctx.signal ? AbortSignal.any([ctx.signal, timeoutCtrl.signal]) : timeoutCtrl.signal;
        let res: Response;
        try {
          res = await fetchFn(`${codexBaseUrl}/wham/usage`, {
            headers: {
              'Authorization': `Bearer ${cred.access}`,
              ...(typeof cred.extra?.accountId === 'string' && cred.extra.accountId ? { 'chatgpt-account-id': cred.extra.accountId } : {}),
              'Accept': 'application/json',
              'User-Agent': codexUserAgent()
            },
            signal
          });
        } finally { clearTimeout(timer); }

        if (res.status === 401) {
          throw new OAuthCredentialExpiredError('ChatGPT quota unauthorized');
        }

        if (!res.ok) {
          throw new Error(`Quota request failed: ${res.status}`);
        }

        const json = await res.json();
        return parseWhamUsageSnapshot(json, cred);
      } catch (err) {
        const msg = sanitizeOAuthError(err);
        if (/invalid_grant|401/.test(msg)) {
          throw new OAuthCredentialExpiredError(msg);
        }
        throw err;
      }
    },

    async onPassiveResponse(ctx: OAuthAdapterContext, res: Response): Promise<QuotaSnapshot | null> {
      // Codex emits x-codex-* quota headers on every response (200 included);
      // a 429 without them falls back to Retry-After. Only a 429 with neither
      // yields no snapshot.
      const windows: QuotaWindow[] = [];

      const primaryUsed = res.headers.get('x-codex-primary-used-percent');
      const primaryMinutes = res.headers.get('x-codex-primary-window-minutes');
      const primaryReset = res.headers.get('x-codex-primary-reset-after-seconds');

      if (primaryUsed && primaryMinutes && primaryReset) {
        windows.push({
          id: 'primary',
          name: formatCodexWindowName(Number(primaryMinutes) * 60, `${primaryMinutes}m`),
          used: Number(primaryUsed),
          limit: 100,
          resetsAt: new Date(Date.now() + Number(primaryReset) * 1000).toISOString(),
          spanSeconds: Number(primaryMinutes) * 60,
          status: getQuotaWindowStatus(Number(primaryUsed))
        });
      }

      const secondaryUsed = res.headers.get('x-codex-secondary-used-percent');
      const secondaryMinutes = res.headers.get('x-codex-secondary-window-minutes');
      const secondaryReset = res.headers.get('x-codex-secondary-reset-after-seconds');

      if (secondaryUsed && secondaryMinutes && secondaryReset) {
        windows.push({
          id: 'secondary',
          name: formatCodexWindowName(Number(secondaryMinutes) * 60, `${secondaryMinutes}m`),
          used: Number(secondaryUsed),
          limit: 100,
          resetsAt: new Date(Date.now() + Number(secondaryReset) * 1000).toISOString(),
          spanSeconds: Number(secondaryMinutes) * 60,
          status: getQuotaWindowStatus(Number(secondaryUsed))
        });
      }

      if (windows.length === 0) {
        if (res.status !== 429) return null;
        const retryAfter = res.headers.get('Retry-After');
        const spanSeconds = parseRetryAfterSeconds(retryAfter) ?? 60;
        windows.push({
          id: 'rate_limit',
          name: 'Rate limit',
          used: 100,
          resetsAt: new Date(Date.now() + spanSeconds * 1000).toISOString(),
          spanSeconds,
          status: 'rejected'
        });
      }

      return {
        providerId: 'chatgpt-api',
        status: 'ok',
        plan: undefined,
        accountLabel: undefined,
        windows,
        source: 'passive',
        readAt: new Date().toISOString(),
        usageUrl: 'https://chatgpt.com/settings/usage'
      };
    },

    dispose() {
      if (callbackServer) {
        callbackServer.close(() => {})
        callbackServer = undefined
      }
    },
  }
  return adapter
}

let _singleton: import('../types').OAuthSubscriptionAdapter | undefined

const _quotaCache = new Map<string, import('../types').QuotaSnapshot>()

export const chatgptSiwcAdapter = createChatgptSiwcAdapter()

function getQuotaWindowStatus(used: number): QuotaWindowStatus {
  return used >= 100 ? 'rejected' : used >= 80 ? 'warn' : 'ok'
}

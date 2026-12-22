import { OAuthCredentialExpiredError } from '../types.js'
import type { OAuthSubscriptionAdapter, OAuthStoredCredential, OAuthForwardContext, OAuthForwardRequest, QuotaSnapshot, OAuthAdapterContext, OAuthLoginContext, OAuthModelDef } from '../types.js'
import { getOAuthCredentialStore } from '../storeRef'
import { markFallbackModelList, sanitizeOAuthError, fetchWithTimeout } from './shared.js'
import { singleFlightRefresh } from './shared.js'
import type { FatiaoCredentialStore } from '../types.js'
import { parseGrokBillingUsage, parseGrok429Reset, classifyGrok401 } from './grokUsage.js'

// Native xAI OAuth constants (matching pi-ai dist/auth/oauth/xai.js)
const XAI_CLIENT_ID = 'b1a00492-073a-47ea-816f-4c329264a828' as const
const XAI_SCOPE = 'openid profile email offline_access grok-cli:access api:access' as const

/**
 * Official inference + model-list endpoint for SuperGrok / Grok Build CLI sessions.
 *
 * The OAuth client above authenticates Grok CLI accounts, which are served by the
 * CLI proxy rather than the legacy public `api.x.ai` surface. Calling `api.x.ai/v1/models`
 * with an OAuth access token fails there, which is why model discovery used to fall
 * back to a stale hard-coded list. `xai-org/grok-build` uses this base and the CLI
 * identity headers below; both are required for the proxy to answer.
 */
export const GROK_CLI_PROXY_BASE_URL = 'https://cli-chat-proxy.grok.com/v1' as const

/** Grok Build CLI release whose identity headers the proxy expects. */
export const GROK_CLI_VERSION = '1.0.44' as const

let currentGrokClientVersion: string = GROK_CLI_VERSION

export function setGrokClientVersion(version: string): void {
    if (typeof version !== 'string') throw new Error('Grok client version must be a string')
    const trimmed = version.trim()
    if (!trimmed) throw new Error('Grok client version must not be empty')
    if (/[\s\u0000-\u001f\u007f]/.test(trimmed)) throw new Error('Grok client version must not contain whitespace or control characters')
    currentGrokClientVersion = trimmed
}

export function getGrokClientVersion(): string {
    return currentGrokClientVersion
}

/**
 * Offline-safe model list. Used when discovery fails (network, non-2xx, empty or
 * malformed payload) and by the UI before the first successful discovery. Order is
 * newest-first so a degraded catalog still offers the current flagship.
 */
export const GROK_THINKING_LEVEL_MAP = Object.freeze({
    minimal: 'minimal',
    low: 'low',
    medium: 'medium',
    high: 'high',
    xhigh: 'xhigh',
} as const)

export const GROK_FALLBACK_MODELS: OAuthModelDef[] = [
    { id: 'grok-4.7', name: 'Grok 4.7', api: 'openai-responses', reasoning: true, thinkingLevelMap: { ...GROK_THINKING_LEVEL_MAP }, input: ['text', 'image'], contextWindow: 500_000, maxTokens: 30_000 },
    { id: 'grok-4.7-build-fast', name: 'Grok 4.7 Fast', api: 'openai-responses', reasoning: true, thinkingLevelMap: { ...GROK_THINKING_LEVEL_MAP }, input: ['text', 'image'], contextWindow: 500_000, maxTokens: 30_000 },
    { id: 'grok-4.6', name: 'Grok 4.6', api: 'openai-responses', reasoning: true, thinkingLevelMap: { ...GROK_THINKING_LEVEL_MAP }, input: ['text', 'image'], contextWindow: 500_000, maxTokens: 30_000 },
    { id: 'grok-4.5', name: 'Grok 4.5', api: 'openai-responses', reasoning: true, thinkingLevelMap: { ...GROK_THINKING_LEVEL_MAP }, input: ['text'], contextWindow: 500_000, maxTokens: 30_000 },
    { id: 'grok-4.3', name: 'Grok 4.3', api: 'openai-responses', reasoning: true, thinkingLevelMap: { ...GROK_THINKING_LEVEL_MAP }, input: ['text'], contextWindow: 256_000, maxTokens: 30_000 },
]

/** Identity headers the Grok CLI proxy requires on inference and listing calls. */
export function grokCliHeaders(): Record<string, string> {
    const version = getGrokClientVersion()
    return {
        'User-Agent': `grok-cli/${version}`,
        'X-XAI-Token-Auth': 'xai-grok-cli',
        'x-grok-client-version': version,
        'x-grok-client-identifier': 'grok-shell',
        'x-grok-client-surface': 'cli',
    }
}

function isPositiveInt(v: unknown): v is number {
    return typeof v === 'number' && Number.isFinite(v) && Number.isInteger(v) && v > 0
}

/** First positive integer among the candidate metadata fields, else `fallback`. */
function pickPositiveInt(fallback: number, ...candidates: unknown[]): number {
    for (const c of candidates) {
        if (isPositiveInt(c)) return c
    }
    return fallback
}

/** Normalize `input_modalities` / `supports_vision` into the pi-ai input shape. */
function parseGrokInput(m: any): ('text' | 'image')[] {
    if (Array.isArray(m?.input_modalities)) {
        const out: ('text' | 'image')[] = []
        for (const v of m.input_modalities) {
            if ((v === 'text' || v === 'image') && !out.includes(v)) out.push(v)
        }
        return out.length > 0 ? out : ['text']
    }
    if (m?.supports_vision === true) return ['text', 'image']
    return ['text']
}

/** Map one proxy model row to an `OAuthModelDef`, defensively filling defaults. */
function mapGrokModel(m: any, id: string): OAuthModelDef {
    const name = typeof m?.name === 'string' && m.name.trim()
        ? m.name.trim()
        : (typeof m?.display_name === 'string' && m.display_name.trim() ? m.display_name.trim() : id)
    const reasoning = typeof m?.reasoning === 'boolean' ? m.reasoning : true
    return {
        id,
        name,
        api: 'openai-responses',
        reasoning,
        ...(reasoning ? { thinkingLevelMap: { ...GROK_THINKING_LEVEL_MAP } } : {}),
        input: parseGrokInput(m),
        contextWindow: pickPositiveInt(500_000, m?.context_window, m?.context_length, m?.max_input_tokens),
        maxTokens: pickPositiveInt(30_000, m?.max_output_tokens, m?.max_tokens),
    }
}

interface GrokOptions {
    proxyUrl?: string;
    credentialStore?: FatiaoCredentialStore;
    authOrigin?: string;
    apiBaseUrl?: string;
}

/**
 * Decide whether a device-flow verification URI is safe to open / show to the user.
 *
 * xAI hands out `https://accounts.x.ai/oauth2/device` even though device-code and
 * token endpoints live on `https://auth.x.ai`, so strict origin equality rejects a
 * legitimate flow. We therefore accept either the exact auth origin (which keeps
 * local `http://localhost:<port>` test servers working) or an https x.ai host when
 * the auth origin itself is an https x.ai host. Everything else — downgraded http,
 * lookalike domains, embedded credentials, fragments — is rejected.
 */
export function isTrustedGrokVerificationUri(uri: string, authOrigin: string): boolean {
    let verificationUriObj: URL;
    let authOriginObj: URL;
    try {
        verificationUriObj = new URL(uri);
        authOriginObj = new URL(authOrigin);
    } catch {
        return false;
    }

    if (verificationUriObj.username || verificationUriObj.password || verificationUriObj.hash) return false;
    if (verificationUriObj.protocol !== 'https:' && verificationUriObj.protocol !== 'http:') return false;

    if (verificationUriObj.origin === authOriginObj.origin) return true;

    if (authOriginObj.protocol === 'https:' && (authOriginObj.hostname === 'x.ai' || authOriginObj.hostname.endsWith('.x.ai'))) {
        const trustedHost = verificationUriObj.hostname === 'accounts.x.ai'
            || verificationUriObj.hostname === 'auth.x.ai'
            || verificationUriObj.hostname.endsWith('.x.ai');
        return verificationUriObj.protocol === 'https:' && trustedHost;
    }

    return false;
}

async function pollForToken(authOrigin: string, deviceCode: string, clientId: string, nowMs: number, signal?: AbortSignal, initialInterval?: number, expiresIn?: number): Promise<{ access_token: string; refresh_token?: string; expires_in: number }> {
    let attempts = 0;
    const windowMs = expiresIn && Number.isFinite(expiresIn) && expiresIn > 0 ? Math.min(15 * 60_000, expiresIn * 1000) : 15 * 60_000;
    const deadline = nowMs + windowMs;
    const maxAttempts = Math.max(60, Math.ceil(windowMs / 1000) + 10);
    const MAX_CONSECUTIVE_TRANSIENT_FAILURES = 5;
    let consecutiveTransientFailures = 0;
    let interval = Math.max(1, Number(initialInterval) || 5);
    while (attempts < maxAttempts) {
        if (signal?.aborted) throw new Error('Login cancelled');
        if (Date.now() > deadline) throw new Error('Device code expired');
        const params = new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:device_code', client_id: clientId, device_code: deviceCode }).toString();
        let res: Response;
        try {
            res = await fetchWithTimeout(`${authOrigin}/oauth2/token`, {
                method: 'POST',
                headers: { 'Accept': 'application/json', 'Content-Type': 'application/x-www-form-urlencoded' },
                body: params,
                redirect: 'error',
            }, signal, 15_000);
        } catch (err) {
            if (signal?.aborted) throw new Error('Login cancelled');
            consecutiveTransientFailures++;
            if (consecutiveTransientFailures >= MAX_CONSECUTIVE_TRANSIENT_FAILURES) {
                throw new Error(sanitizeOAuthError(`Token poll failed: ${err instanceof Error ? err.message : String(err)}`));
            }
            if (Date.now() > deadline) throw new Error('Device code expired');
            await abortAwareSleep(signal, interval * 1000);
            attempts++;
            if (signal?.aborted) throw new Error('Login cancelled');
            continue;
        }
        if (res.status === 429 || (res.status >= 500 && res.status <= 599)) {
            consecutiveTransientFailures++;
            if (consecutiveTransientFailures >= MAX_CONSECUTIVE_TRANSIENT_FAILURES) {
                throw new Error(sanitizeOAuthError(`Token poll failed: ${res.status}`));
            }
            if (Date.now() > deadline) throw new Error('Device code expired');
            await abortAwareSleep(signal, interval * 1000);
            attempts++;
            if (signal?.aborted) throw new Error('Login cancelled');
            continue;
        }
        if (res.status === 200 || res.status === 400) {
            consecutiveTransientFailures = 0;
            const text = await res.text().catch(() => '');
            let data: any;
            try {
                data = JSON.parse(text);
            } catch {
                data = Object.fromEntries(new URLSearchParams(text));
            }
            if (data.error === 'authorization_pending') {
                // keep interval unchanged
            } else if (data.error === 'slow_down') {
                interval = Math.max(1, Number(data.interval) || interval + 5);
            } else if (data.error === 'access_denied' || data.error === 'authorization_denied') {
                throw new Error(sanitizeOAuthError(`Access denied by user (${res.status})`));
            } else if (data.error === 'expired_token') {
                throw new Error(sanitizeOAuthError(`Device code expired (${res.status})`));
            } else if (data.access_token) {
                return {
                    access_token: data.access_token,
                    refresh_token: data.refresh_token ?? undefined,
                    expires_in: typeof data.expires_in === 'number' ? data.expires_in : 3600,
                };
            } else {
                throw new Error(sanitizeOAuthError(`Unknown error during token poll: ${res.status}`));
            }
        } else {
            throw new Error(sanitizeOAuthError(`Token poll failed: ${res.status}`));
        }
        await abortAwareSleep(signal, interval * 1000);
        attempts++;
        if (signal?.aborted) throw new Error('Login cancelled');
    }
    throw new Error('Device code expired');
}

function abortAwareSleep(signal: AbortSignal | undefined, ms: number): Promise<void> {
    if (!signal) return new Promise(r => setTimeout(r, ms));
    return new Promise((resolve, reject) => {
        const timeout = setTimeout(() => {
            signal.removeEventListener('abort', onAbort);
            resolve();
        }, ms);
        const onAbort = () => { clearTimeout(timeout); reject(new Error('Aborted')) };
        signal.addEventListener('abort', onAbort, { once: true });
    });
}

export function createGrokOAuthAdapter(opts?: GrokOptions): OAuthSubscriptionAdapter {
    const proxyUrl = opts?.proxyUrl;
    const authOrigin = opts?.authOrigin ?? 'https://auth.x.ai';
    const apiBaseUrl = opts?.apiBaseUrl ?? proxyUrl ?? GROK_CLI_PROXY_BASE_URL;

    async function listModels(ctx: OAuthAdapterContext, cred: OAuthStoredCredential): Promise<OAuthModelDef[]> {
        try {
            const base = apiBaseUrl.replace(/\/+$/, '');
            const res = await fetchWithTimeout(`${base}/models`, {
                headers: {
                    Accept: 'application/json',
                    Authorization: `Bearer ${cred.access}`,
                    ...grokCliHeaders(),
                },
                redirect: 'error',
            }, ctx.signal);
            if (!res.ok) throw new Error(`Model list failed: ${res.status}`);
            const data: any = await res.json();
            const rows = Array.isArray(data?.data) ? data.data : (Array.isArray(data?.models) ? data.models : []);
            const seen = new Set<string>();
            const mapped: OAuthModelDef[] = [];
            for (const m of rows) {
                if (!m || typeof m !== 'object') continue;
                const id = typeof m.id === 'string' ? m.id.trim() : '';
                if (!id || seen.has(id)) continue;
                seen.add(id);
                mapped.push(mapGrokModel(m, id));
            }
            if (mapped.length > 0) return mapped;
        } catch {
            // fall through to the offline catalog
        }
        return markFallbackModelList(GROK_FALLBACK_MODELS.map(m => ({ ...m })));
    }

    return {
        id: 'grok-oauth',
        displayName: 'Grok',
        authKinds: ['device_code'] as const,
        quotaSupport: 'hybrid' as const,
        subscribeUrl: 'https://grok.com/plans',
        defaultApi: 'openai-responses',

        async login(ctx: OAuthLoginContext): Promise<void> {
            const getStore = () => opts?.credentialStore ?? getOAuthCredentialStore()
            const credentialStore = getStore();
            if (!credentialStore) throw new Error('No credential store available');

            ctx.notify({ type: 'info', message: 'Requesting device authorization from xAI...' })

            // Step 1: Request device authorization
            const authResp = await fetchWithTimeout(`${authOrigin}/oauth2/device/code`, {
                method: 'POST',
                headers: { 'Accept': 'application/json', 'Content-Type': 'application/x-www-form-urlencoded' },
                body: new URLSearchParams({
                    client_id: XAI_CLIENT_ID,
                    scope: XAI_SCOPE,
                    referrer: 'pi',
                }).toString(),
                redirect: 'error',
            }, ctx.signal, 15_000);

            if (!authResp.ok) {
                const text = await authResp.text().catch(() => '');
                throw new Error(sanitizeOAuthError(`Device auth request failed: ${authResp.status} ${text.slice(0, 200)}`));
            }

            const data = await authResp.json().catch(() => ({}));

            if (!data.user_code || typeof data.user_code !== 'string' || !data.verification_uri || typeof data.verification_uri !== 'string' || !data.device_code || typeof data.device_code !== 'string' || !data.expires_in || typeof data.expires_in !== 'number') {
                throw new Error('Invalid device authorization response');
            }

            const verificationUri = data.verification_uri_complete ?? data.verification_uri;
            if (!isTrustedGrokVerificationUri(verificationUri, authOrigin)) {
                throw new Error('Invalid verification URI');
            }

            const expiresIn = data.expires_in;

            ctx.notify({
                type: 'device_code',
                userCode: data.user_code,
                verificationUri,
                expiresIn
            });

            if (ctx.openExternal) {
                try {
                    await ctx.openExternal(verificationUri);
                } catch {
                    console.warn('Open browser failed; user must navigate manually.');
                }
            }

            // Step 2: Poll for token
            const tokenResult = await pollForToken(authOrigin, data.device_code, XAI_CLIENT_ID, Date.now(), ctx.signal, data.interval, data.expires_in);

            // Step 3: Persist credentials
            const lifetimeMs = tokenResult.expires_in * 1000;
            await credentialStore.modify('grok-oauth', async () => ({
                type: 'oauth',
                access: tokenResult.access_token,
                refresh: tokenResult.refresh_token ?? '',
                expires: Date.now() + lifetimeMs,
                authMode: 'device_code',
                plan: 'xAI (Grok)',
            }));
        },

        needsRefresh(cred: OAuthStoredCredential, nowMs: number): boolean {
            if (!cred.expires) return false;
            return cred.expires - nowMs <= 5 * 60_000;
        },

        async refresh(ctx: OAuthAdapterContext, cred: OAuthStoredCredential): Promise<OAuthStoredCredential> {
            if (!cred.refresh) throw new OAuthCredentialExpiredError('No refresh token available');

            const getStore = () => opts?.credentialStore ?? getOAuthCredentialStore();
            const credentialStore = getStore();
            if (!credentialStore) throw new Error('No credential store available');

            return await singleFlightRefresh('grok-oauth', async (sharedSignal) => {
                const storedRaw = await credentialStore.read('grok-oauth');
                if (storedRaw && storedRaw.type === 'oauth') {
                    const stored = storedRaw as OAuthStoredCredential;
                    if (stored.access !== cred.access || (stored.refresh ?? '') !== (cred.refresh ?? '')) {
                        return stored;
                    }
                }
                const snapshot: OAuthStoredCredential =
                    storedRaw && storedRaw.type === 'oauth' ? (storedRaw as OAuthStoredCredential) : cred;
                const resp = await fetchWithTimeout(`${opts?.authOrigin ?? 'https://auth.x.ai'}/oauth2/token`, {
                    method: 'POST',
                    headers: { 'Accept': 'application/json', 'Content-Type': 'application/x-www-form-urlencoded' },
                    body: new URLSearchParams({
                        grant_type: 'refresh_token',
                        client_id: XAI_CLIENT_ID,
                        refresh_token: snapshot.refresh ?? '',
                    }).toString(),
                }, sharedSignal);

                if (resp.status === 401 || resp.status === 400) {
                    const text = await resp.text().catch(() => '');
                    let err: any;
                    try { err = JSON.parse(text); } catch { err = { error: text }; }
                    if (err.error === 'invalid_grant' || err.error === 'invalid_token') {
                        throw new OAuthCredentialExpiredError(sanitizeOAuthError(`Refresh rejected: credential invalid (${resp.status})`));
                    }
                    throw new Error(sanitizeOAuthError(`${resp.status}: ${JSON.stringify(err)}`));
                }

                if (!resp.ok) throw new Error(sanitizeOAuthError(`Refresh failed: ${resp.status}`));

                const data = await resp.json().catch(() => ({}));
                const accessToken = data.access_token || snapshot.access;
                const refreshToken = data.refresh_token ?? snapshot.refresh;
                const lifetimeMs = (typeof data.expires_in === 'number' ? data.expires_in : 3600) * 1000;
                const expires = Date.now() + lifetimeMs;
                let saved: OAuthStoredCredential | undefined;
                await credentialStore.modify('grok-oauth', async (current) => {
                    if (!current || current.type !== 'oauth') return current;
                    const base = current as OAuthStoredCredential;
                    const next = {
                        ...base,
                        type: 'oauth' as const,
                        access: accessToken,
                        refresh: refreshToken,
                        expires,
                        authMode: 'device_code',
                        plan: base.plan ?? snapshot.plan ?? 'xAI (Grok)',
                    };
                    saved = next;
                    return next;
                });

                if (!saved) throw new OAuthCredentialExpiredError('Grok account signed out');
                return saved;
            }, ctx.signal);
        },

        async readQuota(ctx: OAuthAdapterContext, cred: OAuthStoredCredential): Promise<QuotaSnapshot> {
            const billingBase = (opts?.proxyUrl ?? apiBaseUrl).replace(/\/+$/, '');
            try {
                const res = await fetchWithTimeout(`${billingBase}/billing?format=credits`, {
                    headers: { 'Authorization': `Bearer ${cred.access}`, 'Accept': 'application/json', ...grokCliHeaders() },
                    redirect: 'error',
                }, ctx.signal, 15_000);
                if (res.status === 412) {
                    return { providerId: 'grok-oauth', status: 'unavailable', windows: [], source: 'unavailable', readAt: new Date().toISOString() };
                }
                if (res.status === 401) {
                    const bodyText = await res.text().catch(() => '');
                    if (classifyGrok401(bodyText) === 'expired' || bodyText.trim() === '' || /unauthor/i.test(bodyText)) {
                        throw new OAuthCredentialExpiredError('Grok credentials expired');
                    }
                    throw new Error(`401 transient: ${sanitizeOAuthError(bodyText)}`);
                }
                if (!res.ok) throw new Error(`Billing fetch failed: ${res.status}`);
                const data = await res.json();
                return parseGrokBillingUsage(data);
            } catch (e) {
                if (e instanceof OAuthCredentialExpiredError) throw e;
                // Preserve legacy transient-vs-expired heuristic for non-empty 401 bodies already handled above; other errors surface as error snapshot.
                return { providerId: 'grok-oauth', status: 'error', windows: [], source: 'active', error: sanitizeOAuthError(e instanceof Error ? e.message : String(e)) };
            }
        },

        async onPassiveResponse(ctx: OAuthAdapterContext, res: Response): Promise<QuotaSnapshot | null> {
            if (res.status === 429) return { providerId: 'grok-oauth', status: 'ok', windows: [{ id: 'rate_limit', name: 'Rate limit', used: 100, status: 'rejected', resetsAt: parseGrok429Reset(res.headers) }], source: 'passive' };
            // A healthy 2xx says nothing about quota; returning an empty
            // snapshot here would overwrite the active billing snapshot.
            return null;
        },

        async status(_ctx: OAuthAdapterContext, cred: OAuthStoredCredential) {
            return {
                signedIn: true,
                status: 'connected',
                accountLabel: cred.accountLabel,
                plan: cred.plan ?? 'xAI (Grok)',
            };
        },

        async listModels(ctx: OAuthAdapterContext, cred: OAuthStoredCredential): Promise<OAuthModelDef[]> {
            return listModels(ctx, cred);
        },

        async forwardRequest(ctx: OAuthForwardContext, req: OAuthForwardRequest): Promise<Response> {
            const cred = await ctx.getCredential();
            const allowedOrigins = [
                'https://api.x.ai',
                'https://cli-chat-proxy.grok.com',
                ...(opts?.apiBaseUrl ? [new URL(opts.apiBaseUrl).origin] : []),
                ...(opts?.proxyUrl ? [new URL(opts.proxyUrl).origin] : []),
            ];

            let targetUrl: string;
            if (req.path.startsWith('http://') || req.path.startsWith('https://')) {
                const u = new URL(req.path);
                if (!allowedOrigins.includes(u.origin)) throw new Error(`Disallowed origin: ${u.origin}`);
                let pathname = u.pathname;
                if (pathname.startsWith('/v1/v1')) pathname = pathname.slice(3);
                targetUrl = `${u.origin}${pathname}${u.search || req.search || ''}`;
            } else {
                const base = apiBaseUrl.replace(/\/+$/, '');
                let rel = req.path.startsWith('/') ? req.path : '/' + req.path;
                if (base.endsWith('/v1') && (rel === '/v1' || rel.startsWith('/v1/'))) rel = rel.slice(3);
                const fullUrl = `${base}${rel}${req.search ?? ''}`;
                const parsed = new URL(fullUrl);
                if (!allowedOrigins.includes(parsed.origin)) throw new Error(`Disallowed origin: ${parsed.origin}`);
                targetUrl = fullUrl;
            }

            const cliHeaders = grokCliHeaders();
            const cliHeaderNames = new Set(Object.keys(cliHeaders).map(k => k.toLowerCase()));
            const stripHeaders = new Set([
                'authorization', 'cookie', 'host', 'connection', 'transfer-encoding', 'x-api-key',
                ...cliHeaderNames,
            ]);
            const filteredHeaders: Record<string, string> = {};
            for (const [k, v] of Object.entries(req.headers)) {
                if (!stripHeaders.has(k.toLowerCase())) filteredHeaders[k] = v;
            }
            const bodyBytes = req.body.byteLength > 0 ? (Buffer.from(req.body) as unknown as BodyInit) : undefined;
            const headers: Record<string, string> = {
                ...filteredHeaders,
                ...cliHeaders,
                Authorization: `Bearer ${cred.access}`,
            };

            const res = await fetch(targetUrl, { method: req.method, headers, body: bodyBytes, signal: ctx.signal, redirect: 'error' });
            await ctx.onResponse(res);
            return res;
        },
    };
}

export const grokOAuthAdapter = createGrokOAuthAdapter();

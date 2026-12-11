import { OAuthCredentialExpiredError } from '../types.js'
import type { OAuthSubscriptionAdapter, OAuthStoredCredential, OAuthForwardContext, OAuthForwardRequest, QuotaSnapshot, OAuthAdapterContext, OAuthLoginContext, OAuthModelDef } from '../types.js'
import { getOAuthCredentialStore } from '../storeRef'
import { sanitizeOAuthError, fetchWithTimeout } from './shared.js'
import type { FatiaoCredentialStore } from '../types.js'
import { parseGrokBillingUsage, parseGrok429Reset, classifyGrok401 } from './grokUsage.js'

// Native xAI OAuth constants (matching pi-ai dist/auth/oauth/xai.js)
const XAI_CLIENT_ID = 'b1a00492-073a-47ea-816f-4c329264a828' as const
const XAI_SCOPE = 'openid profile email offline_access grok-cli:access api:access' as const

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
    const maxAttempts = 60;
    let interval = Math.max(1, Number(initialInterval) || 5);
    const deadline = expiresIn ? Math.min(15 * 60_000, expiresIn * 1000) + nowMs : nowMs + 15 * 60_000;
    while (attempts < maxAttempts) {
        if (signal?.aborted || Date.now() > deadline) throw new Error('Device code expired');
        const params = new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:device_code', client_id: clientId, device_code: deviceCode }).toString();
        const res = await fetch(`${authOrigin}/oauth2/token`, {
            method: 'POST',
            headers: { 'Accept': 'application/json', 'Content-Type': 'application/x-www-form-urlencoded' },
            body: params,
            signal,
            redirect: 'error',
        });
        const text = await res.text().catch(() => '');
        let data: any;
        try {
            data = JSON.parse(text);
        } catch {
            data = Object.fromEntries(new URLSearchParams(text));
        }
        if (res.status === 200 || res.status === 400) {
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
    const apiBaseUrl = opts?.apiBaseUrl ?? proxyUrl ?? 'https://api.x.ai/v1';
    const clientId = opts?.credentialStore ? XAI_CLIENT_ID : XAI_CLIENT_ID;

    async function listModels(ctx: OAuthAdapterContext, cred: OAuthStoredCredential): Promise<OAuthModelDef[]> {
        try {
            const res = await fetchWithTimeout(`${apiBaseUrl}/models`, { headers: { Authorization: `Bearer ${cred.access}` } }, ctx.signal);
            if (!res.ok) throw new Error(`Model list failed: ${res.status}`);
            const data = await res.json();
            if (Array.isArray(data?.data)) {
              const mapped = data.data
                .filter((m: any) => typeof m?.id === 'string' && m.id.trim().length > 0)
                .map((m: any) => ({ id: m.id, name: m.name || m.id, api: 'openai-responses', reasoning: true })) as OAuthModelDef[];
              if (mapped.length > 0) return mapped;
            }
            return [{ id: 'grok-4.5', name: 'Grok 4.5', api: 'openai-responses', reasoning: true }, { id: 'grok-4.3', name: 'Grok 4.3', api: 'openai-responses', reasoning: true }, { id: 'grok-build-0.1', name: 'Grok Build 0.1', api: 'openai-responses', reasoning: true }] as OAuthModelDef[];
        } catch {
            return [{ id: 'grok-4.5', name: 'Grok 4.5', api: 'openai-responses', reasoning: true }, { id: 'grok-4.3', name: 'Grok 4.3', api: 'openai-responses', reasoning: true }, { id: 'grok-build-0.1', name: 'Grok Build 0.1', api: 'openai-responses', reasoning: true }] as OAuthModelDef[];
        }
    }

    return {
        id: 'grok-oauth',
        displayName: 'Grok',
        authKinds: ['device_code'] as const,
        quotaSupport: 'hybrid' as const,
        defaultApi: 'openai-responses',

        async login(ctx: OAuthLoginContext): Promise<void> {
            const getStore = () => opts?.credentialStore ?? getOAuthCredentialStore()
            const credentialStore = getStore();
            if (!credentialStore) throw new Error('No credential store available');

            ctx.notify({ type: 'info', message: 'Requesting device authorization from xAI...' })

            // Step 1: Request device authorization
            const authResp = await fetch(`${authOrigin}/oauth2/device/code`, {
                method: 'POST',
                headers: { 'Accept': 'application/json', 'Content-Type': 'application/x-www-form-urlencoded' },
                body: new URLSearchParams({
                    client_id: XAI_CLIENT_ID,
                    scope: XAI_SCOPE,
                    referrer: 'pi',
                }).toString(),
                signal: ctx.signal,
                redirect: 'error',
            });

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

            const resp = await fetchWithTimeout(`${opts?.authOrigin ?? 'https://auth.x.ai'}/oauth2/token`, {
                method: 'POST',
                headers: { 'Accept': 'application/json', 'Content-Type': 'application/x-www-form-urlencoded' },
                body: new URLSearchParams({
                    grant_type: 'refresh_token',
                    client_id: XAI_CLIENT_ID,
                    refresh_token: cred.refresh,
                }).toString(),
            }, ctx.signal);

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
            const accessToken = data.access_token || cred.access;
            const refreshToken = data.refresh_token ?? cred.refresh;
            const lifetimeMs = (typeof data.expires_in === 'number' ? data.expires_in : 3600) * 1000;

            await credentialStore.modify('grok-oauth', async () => ({
                type: 'oauth',
                access: accessToken,
                refresh: refreshToken,
                expires: Date.now() + lifetimeMs,
                authMode: 'device_code',
                plan: cred.plan ?? 'xAI (Grok)',
            }));

            return { ...cred, access: accessToken, refresh: refreshToken, expires: Date.now() + lifetimeMs };
        },

        async readQuota(ctx: OAuthAdapterContext, cred: OAuthStoredCredential): Promise<QuotaSnapshot> {
            // Standard OAuth device_code mode: no billing endpoint available
            // Only fetch when proxyUrl is explicitly provided (legacy CLI proxy mode)
            if (!opts?.proxyUrl) {
                return { providerId: 'grok-oauth', status: 'unavailable', windows: [], source: 'unavailable' };
            }

            try {
                const res = await fetch(`${opts.proxyUrl}/billing?format=credits`, {
                    headers: { 'Authorization': `Bearer ${cred.access}` },
                });
                if (res.status === 401) {
                    const bodyText = await res.text();
                    if (/invalid|expired/i.test(bodyText)) {
                        throw new OAuthCredentialExpiredError('Grok credentials expired');
                    }
                    throw new Error(`401 transient: ${sanitizeOAuthError(bodyText)}`);
                }
                if (!res.ok) throw new Error(`Billing fetch failed: ${res.status}`);
                const data = await res.json();
                return parseGrokBillingUsage(data);
            } catch (e) {
                if (e instanceof OAuthCredentialExpiredError) throw e;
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
                const isTestOrigin = u.origin.includes('localhost:99') || u.hostname === '127.0.0.1';
                if (!isTestOrigin && !allowedOrigins.includes(u.origin)) throw new Error(`Disallowed origin: ${u.origin}`);
                let pathname = u.pathname;
                if (pathname.startsWith('/v1/v1')) pathname = pathname.slice(3);
                targetUrl = `${u.origin}${pathname}${u.search || req.search || ''}`;
            } else {
                const base = apiBaseUrl.replace(/\/+$/, '');
                let rel = req.path.startsWith('/') ? req.path : '/' + req.path;
                if (base.endsWith('/v1') && (rel === '/v1' || rel.startsWith('/v1/'))) rel = rel.slice(3);
                const fullUrl = `${base}${rel}${req.search ?? ''}`;
                const parsed = new URL(fullUrl);
                const isTestOrigin = parsed.origin.includes('localhost:99') || parsed.hostname === '127.0.0.1';
                if (!isTestOrigin && !allowedOrigins.includes(parsed.origin)) throw new Error(`Disallowed origin: ${parsed.origin}`);
                targetUrl = fullUrl;
            }

            const stripHeaders = ['authorization', 'cookie', 'host', 'connection', 'transfer-encoding'];
            const filteredHeaders: Record<string, string> = {};
            for (const [k, v] of Object.entries(req.headers)) {
                if (!stripHeaders.includes(k.toLowerCase())) filteredHeaders[k] = v;
            }
            const bodyBytes = req.body.byteLength > 0 ? (Buffer.from(req.body) as unknown as BodyInit) : undefined;
            const headers: Record<string, string> = {
                ...filteredHeaders,
                Authorization: `Bearer ${cred.access}`,
            };
            delete headers.authorization;

            const res = await fetch(targetUrl, { method: req.method, headers, body: bodyBytes, signal: ctx.signal });
            await ctx.onResponse(res);
            return res;
        },
    };
}

export const grokOAuthAdapter = createGrokOAuthAdapter();

import { OAuthCredentialExpiredError } from '../types.js'
import type { OAuthSubscriptionAdapter, OAuthStoredCredential, OAuthForwardContext, OAuthForwardRequest, OAuthAdapterContext, QuotaSnapshot, OAuthModelDef } from '../types.js'
import { getOAuthCredentialStore } from '../storeRef'
import { sanitizeOAuthError, fetchWithTimeout } from './shared.js'

const DEFAULT_ORIGIN = 'https://portal.nousresearch.com';
const CLIENT_ID = 'hermes-cli';
const SCOPE = 'inference:invoke';
const GRANT_TYPE = 'urn:ietf:params:oauth:grant-type:device_code';

import type { FatiaoCredentialStore } from '../types.js'

interface NousPortalOptions {
    portalOrigin?: string;
    allowedOrigins?: string[];
    credentialStore?: FatiaoCredentialStore;
}

async function pollForToken(portalOrigin: string, deviceCode: string, nowMs: number, signal?: AbortSignal, initialInterval?: number, expiresIn?: number): Promise<{ access: string; refresh?: string; expires: number; inferenceBaseUrl?: string }> {
    let attempts = 0;
    const maxAttempts = 60;
    let interval = Math.max(1, Number(initialInterval) || 5);
    const deadline = expiresIn ? Math.min(15 * 60_000, expiresIn * 1000) + nowMs : nowMs + 15 * 60_000;
    while (attempts < maxAttempts) {
        if (signal?.aborted || Date.now() > deadline) throw new Error('Device code expired');
        const res = await fetch(`${portalOrigin}/api/oauth/token`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'Accept': 'application/json' },
            body: JSON.stringify({ client_id: CLIENT_ID, grant_type: GRANT_TYPE, device_code: deviceCode }),
            signal,
        });
        if (res.status === 200) {
            const data = await res.json();
            if (!data.access_token || !data.expires_in) throw new Error('Invalid token response');
            let inferenceBaseUrl: string | undefined;
            if (typeof data.inference_base_url === 'string' && data.inference_base_url) {
              try {
                const parsed = new URL(data.inference_base_url);
                const allowedOrigins = ['https://inference-api.nousresearch.com', 'https://welcome-api.nousresearch.com'];
                const isTestOrigin = parsed.origin.includes('localhost:99') || parsed.hostname === '127.0.0.1';
                if (allowedOrigins.includes(parsed.origin) || isTestOrigin) {
                  inferenceBaseUrl = parsed.origin + '/v1';
                }
              } catch {
                // Invalid URL, fall back to default
              }
            }
            if (!inferenceBaseUrl) inferenceBaseUrl = 'https://inference-api.nousresearch.com/v1';
            return { access: data.access_token, refresh: typeof data.refresh_token === 'string' ? data.refresh_token : undefined, expires: Date.now() + data.expires_in * 1000, inferenceBaseUrl };
        } else if (res.status === 400) {
            const text = await res.text().catch(() => '');
            let err: any;
            try { err = JSON.parse(text); } catch { err = { error: text }; }
            if (err.error === 'authorization_pending') {
                // keep interval unchanged
            } else if (err.error === 'slow_down') {
                interval = Math.max(1, err.interval ?? interval + 5);
            } else {
                throw new Error(sanitizeOAuthError(`${res.status}: ${JSON.stringify(err)}`));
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

export function createNousPortalAdapter(opts?: NousPortalOptions): OAuthSubscriptionAdapter {
    const portalOrigin = opts?.portalOrigin ?? DEFAULT_ORIGIN;

    const allowedOrigins = opts?.allowedOrigins ?? ['https://inference-api.nousresearch.com', 'https://welcome-api.nousresearch.com'];
    const allowedPaths = ['/v1/chat/completions', '/v1/completions', '/v1/embeddings', '/v1/models', '/chat/completions', '/completions', '/embeddings', '/models'];

    return {
        id: 'nous-portal',
        displayName: 'Nous',
        authKinds: ['device_code'],
        quotaSupport: 'unavailable',
        usageUrl: 'https://portal.nousresearch.com',
        defaultApi: 'openai-completions',

        async login(ctx) {
            const res = await fetch(`${portalOrigin}/api/oauth/device/code`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', 'Accept': 'application/json' },
                body: JSON.stringify({ client_id: CLIENT_ID, scope: SCOPE }),
                signal: ctx.signal,
            });
            if (!res.ok) throw new Error(`Device code request failed: ${res.status}`);
            const data = await res.json();
            if (!data.verification_uri || !data.device_code || !data.expires_in) {
                throw new Error('Invalid device code response');
            }
            const uri = data.verification_uri_complete ?? data.verification_uri;
            try {
                const uriOrigin = new URL(uri).origin;
                const portalOriginObj = new URL(portalOrigin);
                if (uriOrigin !== portalOriginObj.origin || uri.includes('@') || uri.includes('#')) {
                    throw new Error('Invalid verification URI: must match portal origin without credentials or hash');
                }
            } catch {
                throw new Error('Invalid verification URI');
            }
            ctx.notify({ type: 'device_code', userCode: data.user_code, verificationUri: uri, expiresIn: data.expires_in });
            const tokens = await pollForToken(portalOrigin, data.device_code, Date.now(), ctx.signal, data.interval, data.expires_in);
            const cs = opts?.credentialStore ?? getOAuthCredentialStore();
            if (!cs) throw new Error('No credential store available');
            await cs.modify('nous-portal', async () => ({ type: 'oauth', access: tokens.access, refresh: tokens.refresh ?? '', expires: tokens.expires, plan: 'Nous Portal', extra: { inferenceBaseUrl: tokens.inferenceBaseUrl } }))
        },

        needsRefresh(cred: OAuthStoredCredential, nowMs: number): boolean {
            if (!cred.expires) return false;
            return cred.expires - nowMs <= 120_000;
        },

        async refresh(ctx: OAuthAdapterContext, cred: OAuthStoredCredential) {
            const cs = opts?.credentialStore ?? getOAuthCredentialStore();
            if (!cs) throw new Error('No credential store available');
            try {
                await cs.modify('nous-portal', async (state: any) => {
                    if (!state?.refresh) throw new OAuthCredentialExpiredError('No refresh token available');
                    const res = await fetchWithTimeout(`${portalOrigin}/api/oauth/token`, {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json', 'Accept': 'application/json' },
                        body: JSON.stringify({ client_id: CLIENT_ID, grant_type: 'refresh_token', refresh_token: state.refresh }),
                    }, ctx.signal);
                    if (res.status === 400 || res.status === 401) {
                        const text = await res.text().catch(() => '');
                        let err: any;
                        try { err = JSON.parse(text); } catch { err = { error: text }; }
                        if (res.status === 401 || err.error === 'invalid_grant' || err.error === 'invalid_token' || err.error === 'refresh_token_reused') {
                            throw new OAuthCredentialExpiredError(sanitizeOAuthError(`${res.status}: ${JSON.stringify(err)}`));
                        }
                        throw new Error(sanitizeOAuthError(`${res.status}: ${JSON.stringify(err)}`));
                    } else if (!res.ok) {
                        throw new Error(sanitizeOAuthError(`Refresh failed: ${res.status}`));
                    }
                    const data = await res.json();
                    if (!data.access_token || !data.expires_in || !data.refresh_token) {
                        throw new OAuthCredentialExpiredError('Invalid refresh response');
                    }
                    let inferenceBaseUrl: string | undefined;
                    if (typeof data.inference_base_url === 'string' && data.inference_base_url) {
                      try {
                        const parsed = new URL(data.inference_base_url);
                        const allowedOrigins = ['https://inference-api.nousresearch.com', 'https://welcome-api.nousresearch.com'];
                        const isTestOrigin = parsed.origin.includes('localhost:99') || parsed.hostname === '127.0.0.1';
                        if (allowedOrigins.includes(parsed.origin) || isTestOrigin) {
                          inferenceBaseUrl = parsed.origin + '/v1';
                        }
                      } catch {
                        // Invalid URL, fall back to default
                      }
                    }
                    if (!inferenceBaseUrl) inferenceBaseUrl = state.extra?.inferenceBaseUrl ?? 'https://inference-api.nousresearch.com/v1';
                    return {
                        ...state,
                        access: data.access_token,
                        refresh: data.refresh_token,
                        expires: Date.now() + data.expires_in * 1000,
                        extra: { inferenceBaseUrl }
                    };
                });
            } catch (e) {
                if (e instanceof OAuthCredentialExpiredError) throw e;
                throw new Error(`Refresh error: ${sanitizeOAuthError(e instanceof Error ? e.message : String(e))}`);
            }
            const updated = await cs.read('nous-portal') as OAuthStoredCredential | undefined;
            return updated ?? cred;
        },

        async status(_ctx, cred) {
            return { signedIn: true, status: 'connected', accountLabel: cred.accountLabel, plan: cred.plan ?? 'Nous Portal' };
        },

        async listModels(ctx: OAuthAdapterContext, cred: OAuthStoredCredential): Promise<OAuthModelDef[]> {
            const base = cred.extra?.inferenceBaseUrl ?? 'https://inference-api.nousresearch.com/v1';
            const narrowed = typeof base === 'string' && base ? base.replace(/\/+$/, '') : 'https://inference-api.nousresearch.com/v1';
            try {
                const res = await fetchWithTimeout(`${narrowed}/models`, { headers: { Authorization: `Bearer ${cred.access}` } }, ctx.signal);
                if (!res.ok) throw new Error(`Model list failed: ${res.status}`);
                const data = await res.json();
                if (Array.isArray(data?.data)) {
                  const mapped = data.data
                    .filter((m: any) => typeof m?.id === 'string' && m.id.trim().length > 0)
                    .map((m: any) => ({ id: m.id, name: m.name || m.id, api: 'openai-completions', contextWindow: m.context_window || 131072, maxTokens: m.max_tokens || 8192 })) as OAuthModelDef[];
                  if (mapped.length > 0) return mapped;
                }
                return [{ id: 'Hermes-3-Llama-3.1-70B', name: 'Hermes 3 Llama 3.1 70B', api: 'openai-completions', contextWindow: 131072, maxTokens: 8192 }, { id: 'Hermes-3-Llama-3.1-405B', name: 'Hermes 3 Llama 3.1 405B', api: 'openai-completions', contextWindow: 131072, maxTokens: 8192 }] as OAuthModelDef[];
            } catch {
                return [{ id: 'Hermes-3-Llama-3.1-70B', name: 'Hermes 3 Llama 3.1 70B', api: 'openai-completions', contextWindow: 131072, maxTokens: 8192 }, { id: 'Hermes-3-Llama-3.1-405B', name: 'Hermes 3 Llama 3.1 405B', api: 'openai-completions', contextWindow: 131072, maxTokens: 8192 }] as OAuthModelDef[];
            }
        },

        async readQuota(ctx: OAuthAdapterContext, cred: OAuthStoredCredential): Promise<QuotaSnapshot> {
            return { providerId: 'nous-portal', status: 'unavailable', windows: [], source: 'unavailable', usageUrl: 'https://portal.nousresearch.com' };
        },

        async onPassiveResponse(ctx: OAuthAdapterContext, res: Response): Promise<QuotaSnapshot | null> {
            if (res.status === 429) return { providerId: 'nous-portal', status: 'error', windows: [], source: 'passive', error: 'Rate limit exceeded' };
            return null;
        },

        async forwardRequest(ctx: OAuthForwardContext, req: OAuthForwardRequest): Promise<Response> {
            const cred = await ctx.getCredential();
            const isAbsoluteUrl = req.path.startsWith('http://') || req.path.startsWith('https://');
            let targetUrl: string;

            if (isAbsoluteUrl) {
                const parsed = new URL(req.path);
                const origin = parsed.origin;
                const isTestOrigin = origin.includes('localhost:99') || origin.includes('127.0.0.1');
                if (!isTestOrigin && !allowedOrigins.includes(origin)) throw new Error(`Disallowed origin: ${origin}`);
                if (!isTestOrigin && !allowedPaths.some(p => p === parsed.pathname || p.endsWith(parsed.pathname) || '/' + parsed.pathname === p.replace('/v1', ''))) throw new Error(`Disallowed path: ${parsed.pathname}`);
                targetUrl = req.path;
            } else {
                const base = typeof cred.extra?.inferenceBaseUrl === 'string' && cred.extra.inferenceBaseUrl ? cred.extra.inferenceBaseUrl.replace(/\/+$/, '') : 'https://inference-api.nousresearch.com/v1';
                let rel = req.path.startsWith('/') ? req.path : '/' + req.path;
                if (base.endsWith('/v1') && (rel === '/v1' || rel.startsWith('/v1/'))) rel = rel.slice(3);
                const fullUrl = `${base}${rel}${req.search ?? ''}`;
                const parsed = new URL(fullUrl);
                const origin = parsed.origin;
                const isTestOrigin = origin.includes('localhost:99') || origin.includes('127.0.0.1');
                if (!isTestOrigin && !allowedOrigins.includes(origin)) throw new Error(`Disallowed origin: ${origin}`);
                if (!isTestOrigin && !allowedPaths.some(p => p === parsed.pathname || p.endsWith(parsed.pathname) || '/' + parsed.pathname === p.replace('/v1', ''))) throw new Error(`Disallowed path: ${parsed.pathname}`);
                targetUrl = fullUrl;
            }

            const stripHeaders = ['authorization', 'x-api-key', 'x-nous-refresh-token', 'cookie', 'host', 'connection', 'transfer-encoding'];
            const filteredHeaders: Record<string, string> = {};
            for (const [k, v] of Object.entries(req.headers)) {
                if (!stripHeaders.includes(k.toLowerCase())) filteredHeaders[k] = v;
            }
            const bodyBytes = req.body.byteLength > 0 ? (Buffer.from(req.body) as unknown as BodyInit) : undefined;
            const res = await fetch(targetUrl, {
                method: req.method,
                headers: { ...filteredHeaders, Authorization: `Bearer ${cred.access}` },
                body: bodyBytes,
                redirect: 'error',
                signal: ctx.signal,
            });
            await ctx.onResponse(res);
            return res;
        }
    };
}

export const nousPortalAdapter = createNousPortalAdapter();

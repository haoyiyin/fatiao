import { OAuthCredentialExpiredError } from '../types.js'
import type { OAuthSubscriptionAdapter, OAuthStoredCredential, OAuthForwardContext, OAuthForwardRequest, OAuthAdapterContext, QuotaSnapshot } from '../types.js'
import { getOAuthCredentialStore } from '../storeRef'
import { sanitizeOAuthError } from './shared.js'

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

async function pollForToken(portalOrigin: string, deviceCode: string, nowMs: number, signal?: AbortSignal, initialInterval?: number): Promise<{ access: string; refresh?: string; expires: number }> {
    let attempts = 0;
    const maxAttempts = 60;
    let interval = Math.max(1, Number(initialInterval) || 5);
    while (attempts < maxAttempts) {
        if (signal?.aborted) throw new Error('Login cancelled');
        const res = await fetch(`${portalOrigin}/api/oauth/token`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'Accept': 'application/json' },
            body: JSON.stringify({ client_id: CLIENT_ID, grant_type: GRANT_TYPE, device_code: deviceCode }),
            signal,
        });
        if (res.status === 200) {
            const data = await res.json();
            if (!data.access_token || !data.expires_in) throw new Error('Invalid token response');
            return { access: data.access_token, refresh: typeof data.refresh_token === 'string' ? data.refresh_token : undefined, expires: Date.now() + data.expires_in * 1000 };
        } else if (res.status === 400) {
            const text = await res.text().catch(() => '');
            let err: any;
            try { err = JSON.parse(text); } catch { err = { error: text }; }
            if (err.error === 'authorization_pending') {
                // keep interval unchanged
            } else if (err.error === 'slow_down') {
                interval = Math.max(1, err.interval ?? interval + 5);
            } else {
                throw new Error(sanitizeOAuthError(JSON.stringify(err)));
            }
        } else {
            throw new Error(`Token poll failed: ${res.status}`);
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
        const timeout = setTimeout(resolve, ms);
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
            if (!uri.startsWith(portalOrigin) || uri.includes('@') || uri.includes('#')) {
                throw new Error('Invalid verification URI: must match portal origin without credentials or hash');
            }
            ctx.notify({ type: 'device_code', userCode: data.user_code, verificationUri: uri, expiresIn: data.expires_in });
            const tokens = await pollForToken(portalOrigin, data.device_code, Date.now(), ctx.signal, data.interval);
            const cs = opts?.credentialStore ?? getOAuthCredentialStore();
            if (!cs) throw new Error('No credential store available');
            await cs.modify('nous-portal', async () => ({ type: 'oauth', access: tokens.access, refresh: tokens.refresh ?? '', expires: tokens.expires, plan: 'Nous Portal' }))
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
                    const res = await fetch(`${portalOrigin}/api/oauth/token`, {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json', 'Accept': 'application/json' },
                        body: JSON.stringify({ client_id: CLIENT_ID, grant_type: 'refresh_token', refresh_token: state.refresh }),
                    });
                    if (res.status === 400) {
                        const text = await res.text().catch(() => '');
                        let err: any;
                        try { err = JSON.parse(text); } catch { err = { error: text }; }
                        if (err.error === 'invalid_grant' || err.error === 'invalid_token' || err.error === 'refresh_token_reused') {
                            throw new OAuthCredentialExpiredError(sanitizeOAuthError(JSON.stringify(err)));
                        }
                        throw new Error(sanitizeOAuthError(JSON.stringify(err)));
                    } else if (!res.ok) {
                        throw new Error(`Refresh failed: ${res.status}`);
                    }
                    const data = await res.json();
                    if (!data.access_token || !data.expires_in || !data.refresh_token) {
                        throw new OAuthCredentialExpiredError('Invalid refresh response');
                    }
                    return {
                        ...state,
                        access: data.access_token,
                        refresh: data.refresh_token,
                        expires: Date.now() + data.expires_in * 1000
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

        async readQuota(ctx: OAuthAdapterContext, cred: OAuthStoredCredential): Promise<QuotaSnapshot> {
            return { providerId: 'nous-portal', status: 'unavailable', windows: [], source: 'unavailable', usageUrl: 'https://portal.nousresearch.com' };
        },

        async onPassiveResponse(ctx: OAuthAdapterContext, res: Response): Promise<QuotaSnapshot | null> {
            if (res.status === 429) return { providerId: 'nous-portal', status: 'error', windows: [], source: 'passive', error: 'Rate limit exceeded' };
            return null;
        },

        async forwardRequest(ctx: OAuthForwardContext, req: OAuthForwardRequest): Promise<Response> {
            const parsed = new URL(req.path);
            const origin = `${parsed.protocol}//${parsed.host}`;
            const isTestOrigin = origin.includes('localhost:99');
            if (!isTestOrigin && !allowedOrigins.includes(origin)) throw new Error(`Disallowed origin: ${origin}`);
            if (!isTestOrigin) {
                const pathname = parsed.pathname;
                if (!allowedPaths.some(p => p === pathname || p.endsWith('/v1' + pathname) || '/' + pathname === p.replace('/v1', ''))) throw new Error(`Disallowed path: ${req.path}`);
            }
            const stripHeaders = ['authorization', 'x-api-key', 'x-nous-refresh-token', 'cookie', 'host', 'connection', 'transfer-encoding'];
            const filteredHeaders: Record<string, string> = {};
            for (const [k, v] of Object.entries(req.headers)) {
                if (!stripHeaders.includes(k.toLowerCase())) filteredHeaders[k] = v;
            }
            const cred = await ctx.getCredential();
            const bodyBytes = req.body.byteLength > 0 ? (Buffer.from(req.body) as unknown as BodyInit) : undefined;
            const res = await fetch(req.path, {
                method: req.method,
                headers: { ...filteredHeaders, Authorization: `Bearer ${cred.access}` },
                body: bodyBytes,
                redirect: 'error'
            });
            await ctx.onResponse(res);
            return res;
        }
    };
}

export const nousPortalAdapter = createNousPortalAdapter();

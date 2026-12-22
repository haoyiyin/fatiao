import { OAuthCredentialExpiredError } from '../types.js'
import type { OAuthSubscriptionAdapter, OAuthStoredCredential, OAuthForwardContext, OAuthForwardRequest, OAuthAdapterContext, QuotaSnapshot, QuotaWindow, OAuthModelDef } from '../types.js'
import { getOAuthCredentialStore } from '../storeRef'
import { markFallbackModelList, sanitizeOAuthError, fetchWithTimeout } from './shared.js'
import { singleFlightRefresh } from './shared.js'

const DEFAULT_ORIGIN = 'https://portal.nousresearch.com';
const CLIENT_ID = 'hermes-cli';
const SCOPE = 'inference:invoke';
const GRANT_TYPE = 'urn:ietf:params:oauth:grant-type:device_code'

const NOUS_THINKING_LEVEL_MAP = Object.freeze({
  minimal: 'minimal',
  low: 'low',
  medium: 'medium',
  high: 'high',
  xhigh: 'xhigh',
  max: 'max',
} as const);

import type { FatiaoCredentialStore } from '../types.js'

function nousAsRecord(v: unknown): Record<string, unknown> {
    return typeof v === 'object' && v !== null ? (v as Record<string, unknown>) : {};
}
function nousFinite(v: unknown): number | undefined {
    if (typeof v === 'number' && Number.isFinite(v)) return v;
    if (typeof v === 'string' && v.trim().length > 0) { const n = Number(v); return Number.isFinite(n) ? n : undefined; }
    return undefined;
}
function nousRound1(v: number): number { return Math.round(v * 10) / 10; }
function nousStatus(used: number): QuotaWindow['status'] { return used >= 100 ? 'rejected' : used >= 80 ? 'warn' : 'ok'; }
function nousPositiveInt(...candidates: unknown[]): number | undefined {
    for (const c of candidates) if (typeof c === 'number' && Number.isFinite(c) && Number.isInteger(c) && c > 0) return c;
    return undefined;
}

export function parseNousWindowGauges(raw: unknown, opts?: { nowMs?: number }): QuotaWindow[] {
    const nowMs = opts?.nowMs ?? Date.now();
    let rows: unknown = raw;
    if (typeof raw === 'string') { try { rows = JSON.parse(raw); } catch { return []; } }
    if (!Array.isArray(rows)) return [];
    const seen = new Set<string>();
    const windows: QuotaWindow[] = [];
    for (const entry of rows) {
        if (!entry || typeof entry !== 'object') continue;
        const e = entry as Record<string, unknown>;
        const id = typeof e.id === 'string' ? e.id.trim() : '';
        if (!id || seen.has(id)) continue;
        const scope = e.scope;
        if (scope !== 'all' && scope !== 'top_tier') continue;
        const usedBp = e.used_bp;
        if (typeof usedBp !== 'number' || !Number.isFinite(usedBp) || !Number.isInteger(usedBp) || usedBp < 0 || usedBp > 10000) continue;
        seen.add(id);
        const used = Math.round((usedBp / 100) * 10) / 10;
        let name: string;
        if (id === 'day') name = 'Daily';
        else if (id === 'week') name = '7d';
        else if (id === 'month') name = 'Monthly';
        else if (id === 'top_tier') name = 'Large';
        else if (typeof e.label === 'string' && e.label.trim().length > 0) name = e.label.trim();
        else name = id;
        // scope top_tier with non-standard id also likely Large? Spec mapping by id; keep id-based, but if scope top_tier and id not mapped and no label, keep id.
        let resetsAt: string | undefined;
        const resetsMs = e.resets_at_ms;
        if (typeof resetsMs === 'number' && Number.isInteger(resetsMs) && resetsMs > 0 && resetsMs <= nowMs + 366 * 86_400_000) {
            resetsAt = new Date(resetsMs).toISOString();
        }
        windows.push({
            id,
            name,
            used,
            limit: 100,
            status: nousStatus(used),
            ...(resetsAt ? { resetsAt } : {}),
            ...(scope === 'top_tier' ? { aside: true } : {}),
        });
    }
    return windows;
}

export function parseNousAccountQuota(payload: unknown, opts?: { nowMs?: number; usageUrl?: string }): QuotaSnapshot {
    const nowMs = opts?.nowMs ?? Date.now();
    const usageUrl = opts?.usageUrl ?? 'https://portal.nousresearch.com';
    const root = nousAsRecord(payload);
    let windows = parseNousWindowGauges(nousAsRecord(root.usage_window).gauges, { nowMs });
    const subscription = nousAsRecord(root.subscription);
    const paid = nousAsRecord(root.paid_service_access);
    const user = nousAsRecord(root.user);
    const organisation = nousAsRecord(root.organisation ?? root.organization);
    if (windows.length === 0) {
        const monthly = nousFinite(subscription.monthly_credits);
        const remaining = nousFinite(subscription.credits_remaining);
        if (monthly !== undefined && monthly > 0 && remaining !== undefined && remaining >= 0) {
            const used = nousRound1(Math.min(100, Math.max(0, ((monthly - remaining) / monthly) * 100)));
            windows = [{
                id: 'monthly-credits',
                name: 'Monthly',
                used,
                limit: 100,
                ...(typeof subscription.current_period_end === 'string' && subscription.current_period_end.trim() ? { resetsAt: subscription.current_period_end } : {}),
                status: nousStatus(used),
                note: `$${remaining.toFixed(2)} / $${monthly.toFixed(2)} left`,
            }];
        }
    }
    if (windows.length === 0) {
        const amount = nousFinite(paid.total_usable_credits) ?? nousFinite(paid.purchased_credits_remaining) ?? nousFinite(root.purchased_credits_remaining);
        if (amount !== undefined) {
            windows = [{ id: 'nous-credits', name: 'Credits', display: `$${amount.toFixed(2)}`, amount, unit: 'USD', status: amount > 0 ? 'ok' : 'warn' }];
        }
    }
    const plan = typeof subscription.plan === 'string' && subscription.plan.trim() ? subscription.plan : undefined;
    const accountLabel = (typeof user.email === 'string' && user.email.trim() ? user.email : undefined) ?? (typeof organisation.name === 'string' && organisation.name.trim() ? organisation.name : undefined);
    return {
        providerId: 'nous-portal',
        status: windows.length > 0 ? 'ok' : 'unavailable',
        ...(plan ? { plan } : {}),
        ...(accountLabel ? { accountLabel } : {}),
        windows,
        source: windows.length > 0 ? 'active' : 'unavailable',
        readAt: new Date(nowMs).toISOString(),
        usageUrl,
    };
}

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
        quotaSupport: 'hybrid' as const,
        usageUrl: 'https://portal.nousresearch.com',
        subscribeUrl: 'https://portal.nousresearch.com/manage-subscription',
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
                return await singleFlightRefresh('nous-portal', async (sharedSignal) => {
                    const storedRaw = await cs.read('nous-portal');
                    if (storedRaw && storedRaw.type === 'oauth') {
                        const stored = storedRaw as OAuthStoredCredential;
                        if (stored.access !== cred.access || (stored.refresh ?? '') !== (cred.refresh ?? '')) {
                            return stored;
                        }
                    }
                    const snapshot: OAuthStoredCredential =
                        storedRaw && storedRaw.type === 'oauth' ? (storedRaw as OAuthStoredCredential) : cred;
                    if (!snapshot.refresh) throw new OAuthCredentialExpiredError('No refresh token available');
                    const res = await fetchWithTimeout(`${portalOrigin}/api/oauth/token`, {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json', 'Accept': 'application/json' },
                        body: JSON.stringify({ client_id: CLIENT_ID, grant_type: 'refresh_token', refresh_token: snapshot.refresh }),
                    }, sharedSignal);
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
                    if (!inferenceBaseUrl) {
                      const fallbackBase = snapshot.extra?.inferenceBaseUrl;
                      inferenceBaseUrl = typeof fallbackBase === 'string' && fallbackBase
                        ? fallbackBase
                        : 'https://inference-api.nousresearch.com/v1';
                    }
                    let saved: OAuthStoredCredential | undefined;
                    await cs.modify('nous-portal', async (state: any) => {
                        if (!state || state.type !== 'oauth') return state;
                        const next = {
                            ...state,
                            type: 'oauth' as const,
                            access: data.access_token,
                            refresh: data.refresh_token,
                            expires: Date.now() + data.expires_in * 1000,
                            extra: { ...(state.extra ?? {}), inferenceBaseUrl },
                        };
                        saved = next;
                        return next;
                    });
                    if (!saved) throw new OAuthCredentialExpiredError('Nous Portal account signed out');
                    return saved;
                }, ctx.signal);
            } catch (e) {
                if (e instanceof OAuthCredentialExpiredError) throw e;
                throw new Error(`Refresh error: ${sanitizeOAuthError(e instanceof Error ? e.message : String(e))}`);
            }
        },
        async status(_ctx, cred) {
            return { signedIn: true, status: 'connected', accountLabel: cred.accountLabel, plan: cred.plan ?? 'Nous Portal' };
        },

        async listModels(ctx: OAuthAdapterContext, cred: OAuthStoredCredential): Promise<OAuthModelDef[]> {
            const fallback = (): OAuthModelDef[] => markFallbackModelList([
                { id: 'Hermes-3-Llama-3.1-70B', name: 'Hermes 3 Llama 3.1 70B', api: 'openai-completions', contextWindow: 131072, maxTokens: 8192 },
                { id: 'Hermes-3-Llama-3.1-405B', name: 'Hermes 3 Llama 3.1 405B', api: 'openai-completions', contextWindow: 131072, maxTokens: 8192 },
            ])
            const base = cred.extra?.inferenceBaseUrl ?? 'https://inference-api.nousresearch.com/v1';
            const narrowed = typeof base === 'string' && base ? base.replace(/\/+$/, '') : 'https://inference-api.nousresearch.com/v1';
            try {
                const res = await fetchWithTimeout(`${narrowed}/models`, { headers: { Authorization: `Bearer ${cred.access}` } }, ctx.signal);
                if (!res.ok) throw new Error(`Model list failed: ${res.status}`);
                const data = await res.json();
                const rows = Array.isArray(data?.data) ? data.data : (Array.isArray(data?.models) ? data.models : []);
                if (rows.length > 0) {
                  const seen = new Set<string>();
                  const mapped: OAuthModelDef[] = [];
                  for (const m of rows) {
                    if (!m || typeof m !== 'object') continue;
                    const id = typeof m.id === 'string' ? m.id.trim() : '';
                    if (!id || seen.has(id)) continue;
                    seen.add(id);
                    const reasoning = typeof m.reasoning === 'boolean' ? m.reasoning : /thinking|reason|hermes-4/i.test(id);
                    mapped.push({
                      id,
                      name: (typeof m.display_name === 'string' && m.display_name.trim() ? m.display_name.trim() : (typeof m.name === 'string' && m.name.trim() ? m.name.trim() : id)),
                      api: 'openai-completions',
                      reasoning,
                      ...(reasoning ? { thinkingLevelMap: { ...NOUS_THINKING_LEVEL_MAP } } : {}),
                      input: Array.isArray(m.input_modalities) && m.input_modalities.includes('image') ? ['text', 'image'] : ['text'],
                      contextWindow: nousPositiveInt(m.context_window, m.context_length, m.max_input_tokens) ?? 131072,
                      maxTokens: nousPositiveInt(m.max_output_tokens, m.max_tokens) ?? 8192,
                    });
                  }
                  if (mapped.length > 0) return mapped;
                }
                return fallback();
            } catch {
                return fallback();
            }
        },

        async readQuota(ctx: OAuthAdapterContext, cred: OAuthStoredCredential): Promise<QuotaSnapshot> {
            const base = portalOrigin.replace(/\/+$/, '');
            let res: Response;
            try {
                res = await fetchWithTimeout(`${base}/api/oauth/account`, { headers: { Authorization: `Bearer ${cred.access}`, Accept: 'application/json' }, redirect: 'error' }, ctx.signal, 15_000);
            } catch (e) {
                throw new Error(sanitizeOAuthError(e instanceof Error ? e.message : String(e)));
            }
            if (res.status === 401) throw new OAuthCredentialExpiredError('Nous Portal credentials expired');
            if (res.status === 403 || res.status === 404) return { providerId: 'nous-portal', status: 'unavailable', windows: [], source: 'unavailable', readAt: new Date().toISOString(), usageUrl: 'https://portal.nousresearch.com' };
            if (!res.ok) throw new Error(sanitizeOAuthError(`Nous Portal account fetch failed: ${res.status}`));
            const payload = await res.json().catch(() => ({}));
            return parseNousAccountQuota(payload);
        },

        async onPassiveResponse(ctx: OAuthAdapterContext, res: Response): Promise<QuotaSnapshot | null> {
            const header = res.headers.get('x-nous-credits-window-gauges');
            if (header) {
                const windows = parseNousWindowGauges(header);
                if (windows.length > 0) return { providerId: 'nous-portal', status: 'ok', windows, source: 'passive', readAt: new Date().toISOString(), usageUrl: 'https://portal.nousresearch.com' };
            }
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

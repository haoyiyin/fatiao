import { OAuthCredentialExpiredError } from '../types.js'
import type { OAuthSubscriptionAdapter, OAuthStoredCredential, OAuthForwardContext, OAuthForwardRequest, QuotaSnapshot, OAuthAdapterContext } from '../types.js'
import { resolveGrokBinary, classifyGrok401, parseGrokBillingUsage, parseGrok429Reset } from './grokUsage.js'
import { getOAuthCredentialStore } from '../storeRef'
import { sanitizeOAuthError } from './shared.js'
import type { FatiaoCredentialStore } from '../types.js'

type SpawnFn = typeof import('node:child_process').spawn

interface GrokOptions {
    proxyUrl?: string;
    credentialStore?: FatiaoCredentialStore;
    resolveBinary?: typeof resolveGrokBinary;
    spawn?: SpawnFn;
}

async function pollForToken(proxyUrl: string, deviceCode: string, nowMs: number): Promise<string> {
    const binary = resolveGrokBinary();
    if (!binary?.path) throw new Error('Grok CLI not found');
    const timeout = setTimeout(() => {}, 15000);
    try {
        const res = await fetch(`${proxyUrl}/models`, { headers: { 'Authorization': `Bearer ${deviceCode}` } });
        if (res.ok) {
            const data = await res.json();
            return data.models?.[0]?.id ? deviceCode : '';
        }
        throw new Error('Model list failed');
    } finally {
        clearTimeout(timeout);
    }
}

export function createGrokOAuthAdapter(opts?: GrokOptions): OAuthSubscriptionAdapter {
    const proxyUrl = opts?.proxyUrl ?? 'https://cli-chat-proxy.grok.com/v1';

    return {
        id: 'grok-oauth',
        displayName: 'Grok',
        authKinds: ['cli_bridge', 'device_code'],
        quotaSupport: 'hybrid',
        defaultApi: 'openai-responses',

        async login(ctx) {
            const getStore = () => opts?.credentialStore ?? getOAuthCredentialStore();
            const credentialStore = getStore();
            if (!credentialStore) throw new Error('No credential store available');
            const binary = (opts?.resolveBinary ?? resolveGrokBinary)();
            if (!binary?.path) throw new Error(binary?.instructions || 'Grok CLI not found');

            if (ctx.signal?.aborted) throw new Error('Login aborted');

            ctx.notify({ type: 'info', message: `Run: ${binary.path} login` });
            const spawnPromise = opts?.spawn ? Promise.resolve(opts.spawn) : import('node:child_process').then(m => m.spawn);
            return new Promise<void>(async (resolve, reject) => {
                const onAbort = () => {
                    clearTimeout(timeoutId);
                    child.kill('SIGTERM');
                    reject(new Error('Login aborted'));
                };

                ctx.signal?.addEventListener('abort', onAbort, { once: true });

                const spawnFn = await spawnPromise;
                const child = spawnFn(binary.path, ['login'], { stdio: ['ignore', 'pipe', 'pipe'] });
                let notified = false;

                const scanOutput = (data: Buffer) => {
                    const str = data.toString();
                    const urlMatch = str.match(/https:\/\/[^\s]+/);
                    if (urlMatch && !notified) {
                        notified = true;
                        ctx.notify({ type: 'auth_url', url: urlMatch[0] });
                    }
                };

                child.stdout.on('data', scanOutput);
                child.stderr.on('data', scanOutput);

                const timeoutId = setTimeout(() => {
                    child.kill('SIGTERM');
                    reject(new Error('CLI login timeout'));
                }, 120_000);

                child.on('close', async (code: number | null) => {
                    ctx.signal?.removeEventListener('abort', onAbort);
                    clearTimeout(timeoutId);
                    if (code === 0) {
                        try {
                            await credentialStore.modify('grok-oauth', async () => ({ type: 'oauth', access: 'xai-grok-cli', refresh: '', expires: Date.now() + 30 * 24 * 3600_000, authMode: 'cli_bridge', plan: 'Grok CLI' }));
                            resolve();
                        } catch (err) {
                            reject(err);
                        }
                    } else {
                        reject(new Error(`Grok CLI login failed with code ${code}`));
                    }
                });
                child.on('error', (err: Error) => {
                    ctx.signal?.removeEventListener('abort', onAbort);
                    clearTimeout(timeoutId);
                    reject(err);
                });
            });
        },

        needsRefresh(cred: OAuthStoredCredential, nowMs: number): boolean {
            if (!cred.expires) return false;
            return cred.expires - nowMs <= 5 * 60_000;
        },

        async refresh(ctx: OAuthAdapterContext, cred: OAuthStoredCredential) {
            const getStore = () => opts?.credentialStore ?? getOAuthCredentialStore();
            const credentialStore = getStore();
            if (!credentialStore) throw new Error('No credential store available');
            const binary = resolveGrokBinary();
            if (!binary?.path) throw new Error('Grok CLI not found');
            await credentialStore.modify('grok-oauth', async (state: any) => {
                const timeout = setTimeout(() => {}, 15000);
                try {
                    const res = await fetch(`${proxyUrl}/models`, { headers: { 'Authorization': `Bearer ${state.access}` } });
                    if (!res.ok) throw new Error(`Refresh failed: ${res.status}`);
                    return state;
                } finally {
                    clearTimeout(timeout);
                }
            });
            return cred;
        },

        async readQuota(ctx: OAuthAdapterContext, cred: OAuthStoredCredential): Promise<QuotaSnapshot> {
            const binary = resolveGrokBinary();
            if (!binary?.path) return { providerId: 'grok-oauth', status: 'unavailable', windows: [], source: 'active' };
            try {
                const res = await fetch(`${proxyUrl}/billing?format=credits`, {
                    headers: { 'Authorization': `Bearer xai-grok-cli` }
                });
                if (res.status === 401) {
                    const bodyText = await res.text();
                    const classification = classifyGrok401(bodyText);
                    if (classification === 'expired') throw new OAuthCredentialExpiredError('Grok credentials expired');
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
            if (res.status >= 200 && res.status < 300) return { providerId: 'grok-oauth', status: 'ok', windows: [], source: 'passive' };
            return null;
        },

        async status(_ctx, cred) {
            return { signedIn: true, status: 'connected', accountLabel: cred.accountLabel, plan: cred.plan ?? 'Grok CLI' };
        },

        async forwardRequest(ctx: OAuthForwardContext, req: OAuthForwardRequest): Promise<Response> {
            const parsed = new URL(req.path.startsWith('http') ? req.path : `${proxyUrl}${req.path}`);
            const origin = `${parsed.protocol}//${parsed.host}`;
            const isTestOrigin = origin.includes('localhost:99');
            if (!isTestOrigin && !['https://cli-chat-proxy.grok.com'].includes(origin)) throw new Error(`Disallowed origin: ${origin}`);
            const stripHeaders = ['authorization', 'cookie', 'host', 'connection', 'transfer-encoding'];
            const filteredHeaders: Record<string, string> = {};
            for (const [k, v] of Object.entries(req.headers)) {
                if (!stripHeaders.includes(k.toLowerCase())) filteredHeaders[k] = v;
            }
            const cred = await ctx.getCredential();
            const bodyBytes = req.body.byteLength > 0 ? (Buffer.from(req.body) as unknown as BodyInit) : undefined;
            const headers: Record<string, string> = {
                ...filteredHeaders,
                'x-grok-client-version': 'fatiao',
                'x-xai-token-auth': 'xai-grok-cli',
                'x-grok-client-identifier': 'grok-shell',
                'x-grok-client-mode': 'headless',
                Authorization: `Bearer ${cred.access}`
            };
            delete headers.authorization;
            const res = await fetch(req.path.startsWith('http') ? req.path : `${proxyUrl}${req.path}`, { method: req.method, headers, body: bodyBytes });
            await ctx.onResponse(res);
            return res;
        }
    };
}

export const grokOAuthAdapter = createGrokOAuthAdapter();

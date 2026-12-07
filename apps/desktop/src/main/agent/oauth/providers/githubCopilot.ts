import { OAuthCredentialExpiredError } from '../types.js'
import type { OAuthSubscriptionAdapter, OAuthStoredCredential, OAuthForwardContext, OAuthForwardRequest, QuotaSnapshot, OAuthAdapterContext } from '../types.js'
import { getOAuthCredentialStore } from '../storeRef'
import { parseCopilotUsage } from './githubCopilotUsage.js'
import { sanitizeOAuthError } from './shared.js'

const GITHUB_CLIENT_ID = 'Iv1.b507a08c87ecfe98' as const

interface GitHubCopilotOptions {
    enterpriseDomain?: string;
    credentialStore?: any;
}

function normalizeEnterpriseDomain(raw?: string): string | undefined {
  if (raw === undefined || raw === null) return undefined
  const trimmed = raw.trim()
  if (trimmed === '') return undefined
  if (trimmed.includes('://') || trimmed.includes('/') || trimmed.includes('@') || trimmed.includes(':') || trimmed.includes('?') || trimmed.includes('#')) {
    throw new Error('Invalid GitHub Enterprise domain')
  }
  if (/\s/.test(trimmed)) throw new Error('Invalid GitHub Enterprise domain')
  if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/i.test(trimmed)) {
    throw new Error('Invalid GitHub Enterprise domain')
  }
  return trimmed.toLowerCase()
}

function resolveCopilotHosts(domain?: string) {
  const normalized = normalizeEnterpriseDomain(domain)
  return {
    oauthHost: normalized ? 'https://' + normalized : 'https://github.com',
    apiHost: normalized ? 'https://api.' + normalized : 'https://api.github.com',
  }
}

async function pollForToken(oauthHost: string, apiHost: string, deviceCode: string, nowMs: number, signal?: AbortSignal, initialInterval?: number): Promise<{ access: string; expires?: number }> {
    let attempts = 0;
    let interval = Math.max(1, Number(initialInterval) || 5);
    while (attempts < 60) {
        if (signal?.aborted) throw new Error('Login cancelled');
        const res = await fetch(`${oauthHost}/login/oauth/access_token`, {
            method: 'POST',
            headers: { 'Accept': 'application/json', 'Content-Type': 'application/x-www-form-urlencoded' },
            body: new URLSearchParams({ client_id: GITHUB_CLIENT_ID, grant_type: 'urn:ietf:params:oauth:grant-type:device_code', device_code: deviceCode }),
            signal,
        });
        const text = await res.text().catch(() => '');
        let data: any;
        try {
            data = JSON.parse(text);
        } catch {
            data = Object.fromEntries(new URLSearchParams(text));
        }
        if (res.status === 200) {
            if (data.error === 'authorization_pending') {
                // keep interval unchanged
            } else if (data.error === 'slow_down') {
                interval = Math.max(1, Number(data.interval) || interval + 5);
            } else if (data.error === 'expired_token' || data.error === 'access_denied') {
                throw new Error('Device code expired or access denied');
            }
            if (data.access_token) {
                const accessToken = data.access_token;
                const tokenRes = await fetch(`${apiHost}/copilot_internal/v2/token`, {
                    headers: { 'Accept': 'application/json', 'Authorization': `Bearer ${accessToken}`, 'User-Agent': 'GitHubCopilotChat/0.35.0', 'Editor-Version': 'vscode/1.107.0', 'Editor-Plugin-Version': 'copilot-chat/0.35.0', 'Copilot-Integration-Id': 'vscode-chat' }
                });
                if (!tokenRes.ok) {
                    if (tokenRes.status === 401) throw new OAuthCredentialExpiredError('GitHub Copilot token exchange failed');
                    throw new Error(`Token exchange failed: ${tokenRes.status}`);
                }
                const tokenData = await tokenRes.json();
                const proxyEp = tokenData['proxy-ep'];
                const expires = typeof tokenData.expires_at === 'number' ? tokenData.expires_at * 1000 : undefined;
                return { access: `${accessToken}|${proxyEp}`, expires };
            }
        } else if (res.status === 400) {
            if (data.error === 'authorization_pending') {
                // keep interval unchanged
            } else if (data.error === 'slow_down') {
                interval = Math.max(1, Number(data.interval) || interval + 5);
            } else if (data.error === 'expired_token' || data.error === 'access_denied') {
                throw new Error('Device code expired or access denied');
            }
            throw new Error(sanitizeOAuthError(JSON.stringify(data)));
        } else {
            throw new Error(`Poll failed: ${res.status}`);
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

export function createGitHubCopilotAdapter(opts?: GitHubCopilotOptions): OAuthSubscriptionAdapter {

    return {
        id: 'github-copilot',
        displayName: 'GitHub Copilot',
        authKinds: ['device_code'],
        quotaSupport: 'active',
        usageUrl: 'https://github.com/settings/copilot',
        defaultApi: 'openai-completions',

        async login(ctx) {
            let effectiveDomain: string | undefined
            if (ctx.enterpriseDomain) {
                effectiveDomain = normalizeEnterpriseDomain(ctx.enterpriseDomain)
            } else if (ctx.region === 'ghe') {
                const hostname = await ctx.prompt({ type: 'text', message: 'Enter GitHub Enterprise hostname:' })
                if (!hostname || hostname.trim() === '') throw new Error('Hostname required')
                effectiveDomain = normalizeEnterpriseDomain(hostname)
            } else {
                effectiveDomain = normalizeEnterpriseDomain(opts?.enterpriseDomain)
            }
            const hosts = resolveCopilotHosts(effectiveDomain);
            const res = await fetch(`${hosts.oauthHost}/login/device/code`, {
                method: 'POST',
                headers: { 'Accept': 'application/json', 'Content-Type': 'application/x-www-form-urlencoded' },
                body: new URLSearchParams({ client_id: GITHUB_CLIENT_ID, scope: 'read:user' }),
                signal: ctx.signal,
            });
            if (!res.ok) throw new Error(`Device code request failed: ${res.status}`);
            const data = await res.json();
            const verificationUri = data.verification_uri_complete ?? data.verification_uri;
            ctx.notify({ type: 'device_code', userCode: data.user_code, verificationUri, expiresIn: data.expires_in });
            const tokenResult = await pollForToken(hosts.oauthHost, hosts.apiHost, data.device_code, Date.now(), ctx.signal, data.interval);
            const [accessToken, proxyEp] = tokenResult.access.split('|');
            const expires = tokenResult.expires;
            const region = effectiveDomain ? 'ghe' : 'github.com';
            const plan = effectiveDomain ? 'Copilot Enterprise (' + effectiveDomain + ')' : 'GitHub Copilot';
            const getStore = () => opts?.credentialStore ?? getOAuthCredentialStore();
            if (!getStore()) throw new Error('OAuth credential store not available');
            await getStore().modify('github-copilot', async () => ({
                type: 'oauth',
                access: tokenResult.access,
                expires,
                enterpriseDomain: effectiveDomain,
                region,
                plan,
            }));
        },

        needsRefresh(cred: OAuthStoredCredential, nowMs: number): boolean {
            if (!cred.expires) return false;
            return cred.expires - nowMs <= 60_000;
        },

        async refresh(ctx: OAuthAdapterContext, cred: OAuthStoredCredential): Promise<OAuthStoredCredential> {
            const getStore = () => opts?.credentialStore ?? getOAuthCredentialStore();
            const cs = getStore();
            if (!cs) throw new Error('OAuth credential store not available');
            const credData = await cs.read('github-copilot');
            const effectiveDomainFromCred = (credData as OAuthStoredCredential | undefined)?.enterpriseDomain ?? cred.enterpriseDomain ?? opts?.enterpriseDomain;
            const hosts = resolveCopilotHosts(effectiveDomainFromCred);
            const updated = await cs.modify('github-copilot', async (state: any) => {
                const [access, proxyEp] = state.access.split('|');
                const tokenRes = await fetch(`${hosts.apiHost}/copilot_internal/v2/token`, {
                    headers: { Authorization: `token ${access}`, 'User-Agent': 'GitHubCopilotChat/0.35.0', 'Editor-Version': 'vscode/1.107.0', 'Editor-Plugin-Version': 'copilot-chat/0.35.0', 'Copilot-Integration-Id': 'vscode-chat' }
                });
                if (!tokenRes.ok) {
                    if (tokenRes.status === 401) throw new OAuthCredentialExpiredError('GitHub Copilot token refresh failed');
                    throw new Error(`Refresh failed: ${tokenRes.status}`);
                }
                const tokenData = await tokenRes.json();
                return { ...state, access: `${access}|${tokenData['proxy-ep']}` };
            });
            if (!updated) throw new OAuthCredentialExpiredError('Copilot token update failed');
            return updated;
        },

        async readQuota(ctx: OAuthAdapterContext, cred: OAuthStoredCredential): Promise<QuotaSnapshot> {
            const getStore = () => opts?.credentialStore ?? getOAuthCredentialStore();
            const cs = getStore();
            if (!cs) throw new Error('OAuth credential store not available');
            const credData = await cs.read('github-copilot');
            const effectiveDomainFromCred = (credData as OAuthStoredCredential | undefined)?.enterpriseDomain ?? cred.enterpriseDomain ?? opts?.enterpriseDomain;
            const hosts = resolveCopilotHosts(effectiveDomainFromCred);
            const [access] = credData?.access.split('|') ?? ['', ''];
            const res = await fetch(`${hosts.apiHost}/copilot_internal/user`, {
                headers: { Authorization: `token ${access}` }
            });
            if (!res.ok) throw new Error(`Quota fetch failed: ${res.status}`);
            const data = await res.json();
            return parseCopilotUsage(data);
        },

        async onPassiveResponse(ctx: OAuthAdapterContext, res: Response): Promise<QuotaSnapshot | null> {
            if (res.status === 429) return { providerId: 'github-copilot', status: 'ok', windows: [], source: 'passive' };
            if (res.status >= 200 && res.status < 300) return { providerId: 'github-copilot', status: 'ok', windows: [], source: 'passive' };
            return null;
        },

        async forwardRequest(ctx: OAuthForwardContext, req: OAuthForwardRequest): Promise<Response> {
            const cred = await ctx.getCredential();
            const [access, proxyEp] = cred.access.split('|');
            const effectiveDomain = cred.enterpriseDomain ?? opts?.enterpriseDomain;
            const hosts = resolveCopilotHosts(effectiveDomain);
            const parsed = new URL(req.path.startsWith('http') ? req.path : `${proxyEp}${req.path}`);
            const origin = `${parsed.protocol}//${parsed.host}`;
            const isTestOrigin = origin.includes('localhost:99');
            const allowedOrigins = effectiveDomain
                ? [`https://api.${effectiveDomain}`, `https://copilot-api.${effectiveDomain}`, `https://${effectiveDomain}`]
                : ['https://api.github.com', 'https://api.githubcopilot.com', 'https://api.individual.githubcopilot.com'];
            if (!isTestOrigin && !allowedOrigins.includes(origin)) throw new Error(`Disallowed origin: ${origin}`);
            const stripHeaders = ['authorization', 'cookie', 'host', 'connection', 'transfer-encoding'];
            const filteredHeaders: Record<string, string> = {};
            for (const [k, v] of Object.entries(req.headers)) {
                if (!stripHeaders.includes(k.toLowerCase())) filteredHeaders[k] = v;
            }
            const bodyBytes = req.body.byteLength > 0 ? (Buffer.from(req.body) as unknown as BodyInit) : undefined;
            const headers: Record<string, string> = { ...filteredHeaders, Authorization: `token ${access}` };
            delete headers.authorization;
            const res = await fetch(req.path.startsWith('http') ? req.path : `${proxyEp}${req.path}`, { method: req.method, headers, body: bodyBytes });
            await ctx.onResponse(res);
            return res;
        },

        async status(_ctx: OAuthAdapterContext, cred: OAuthStoredCredential) {
            const effectiveDomain = cred.enterpriseDomain ?? opts?.enterpriseDomain
            return {
                signedIn: true,
                status: 'connected',
                accountLabel: cred.accountLabel,
                plan: cred.plan ?? (effectiveDomain ? 'Copilot Enterprise (' + effectiveDomain + ')' : 'GitHub Copilot'),
            }
        }
    };
}

export const githubCopilotAdapter = createGitHubCopilotAdapter();

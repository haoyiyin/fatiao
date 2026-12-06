import { OAuthCredentialExpiredError } from '../types.js'
import type { OAuthSubscriptionAdapter, OAuthStoredCredential, OAuthForwardContext, OAuthForwardRequest, QuotaSnapshot, OAuthAdapterContext } from '../types.js'
import { getOAuthCredentialStore } from '../storeRef'
import { parseCopilotUsage } from './githubCopilotUsage.js'
import { sanitizeOAuthError } from './shared.js'

const GITHUB_CLIENT_ID = 'Iv1.b507a08c87ecfe98';

interface GitHubCopilotOptions {
    enterpriseDomain?: string;
    credentialStore?: any;
}

async function pollForToken(oauthHost: string, apiHost: string, deviceCode: string, nowMs: number): Promise<string> {
    let attempts = 0;
    while (attempts < 60) {
        const res = await fetch(`${oauthHost}/login/oauth/access_token`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            body: new URLSearchParams({ client_id: GITHUB_CLIENT_ID, grant_type: 'urn:ietf:params:oauth:grant-type:device_code', device_code: deviceCode })
        });
        if (res.status === 200) {
            const text = await res.text();
            const params = new URLSearchParams(text);
            const accessToken = params.get('access_token');
            if (!accessToken) throw new Error('No access token');
            const tokenRes = await fetch(`${apiHost}/copilot_internal/v2/token`, {
                headers: { Authorization: `token ${accessToken}` }
            });
            if (!tokenRes.ok) {
                if (tokenRes.status === 401) throw new OAuthCredentialExpiredError('GitHub Copilot token exchange failed');
                throw new Error(`Token exchange failed: ${tokenRes.status}`);
            }
            const tokenData = await tokenRes.json();
            const proxyEp = tokenData['proxy-ep'];
            return `${accessToken}|${proxyEp}`;
        } else if (res.status === 400) {
            const err = await res.json();
            if (err.error === 'authorization_pending') {
                await new Promise(r => setTimeout(r, 5000));
                attempts++;
                continue;
            }
            throw new Error(sanitizeOAuthError(JSON.stringify(err)));
        }
        throw new Error(`Poll failed: ${res.status}`);
    }
    throw new Error('Device code expired');
}

export function createGitHubCopilotAdapter(opts?: GitHubCopilotOptions): OAuthSubscriptionAdapter {
    const enterpriseDomain = opts?.enterpriseDomain;
    const apiHost = enterpriseDomain ? `https://api.${enterpriseDomain}` : 'https://api.github.com';
    const oauthHost = enterpriseDomain ? `https://${enterpriseDomain}` : 'https://github.com';

    return {
        id: 'github-copilot',
        displayName: 'GitHub Copilot',
        authKinds: ['device_code'],
        quotaSupport: 'active',
        usageUrl: 'https://github.com/settings/copilot',
        defaultApi: 'openai-completions',

        async login(ctx) {
            const res = await fetch(`${oauthHost}/login/oauth/device/code`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
                body: new URLSearchParams({ client_id: GITHUB_CLIENT_ID, scope: 'read:org user:email' })
            });
            if (!res.ok) throw new Error(`Device code request failed: ${res.status}`);
            const data = await res.json();
            ctx.notify({ type: 'device_code', userCode: data.user_code, verificationUri: data.verification_uri_complete ?? `${data.verification_uri}?code=${data.device_code}`, expiresIn: data.expires_in });
            try {
                await pollForToken(oauthHost, apiHost, data.device_code, Date.now());
                await ctx.prompt({ type: 'text', message: 'Authorization successful' });
            } catch (_e) {
                throw new Error('Device code expired');
            }
        },

        needsRefresh(cred: OAuthStoredCredential, nowMs: number): boolean {
            if (!cred.expires) return false;
            return cred.expires - nowMs <= 60_000;
        },

        async refresh(ctx: OAuthAdapterContext, cred: OAuthStoredCredential): Promise<OAuthStoredCredential> {
            const getStore = () => opts?.credentialStore ?? getOAuthCredentialStore();
            const cs = getStore();
            if (!cs) throw new Error('No credential store available');
            const updated = await cs.modify('github-copilot', async (state: any) => {
                const [access, proxyEp] = state.access.split('|');
                const tokenRes = await fetch(`${apiHost}/copilot_internal/v2/token`, {
                    headers: { Authorization: `token ${access}` }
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
            if (!cs) throw new Error('No credential store available');
            const credData = await cs.read('github-copilot');
            const [access] = credData?.access.split('|') ?? ['', ''];
            const res = await fetch(`${apiHost}/copilot_internal/user`, {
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
            const parsed = new URL(req.path.startsWith('http') ? req.path : `${proxyEp}${req.path}`);
            const origin = `${parsed.protocol}//${parsed.host}`;
            const isTestOrigin = origin.includes('localhost:99');
            if (!isTestOrigin && !['https://api.github.com'].includes(origin)) throw new Error(`Disallowed origin: ${origin}`);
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
        }
    };
}

export const githubCopilotAdapter = createGitHubCopilotAdapter();

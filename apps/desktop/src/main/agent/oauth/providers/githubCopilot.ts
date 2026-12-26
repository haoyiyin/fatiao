import { OAuthCredentialExpiredError } from '../types.js'
import type { OAuthSubscriptionAdapter, OAuthStoredCredential, OAuthForwardContext, OAuthForwardRequest, QuotaSnapshot, OAuthAdapterContext, OAuthModelDef } from '../types.js'
import { getOAuthCredentialStore } from '../storeRef'
import { parseCopilotUsage } from './githubCopilotUsage.js'
import { markFallbackModelList, sanitizeOAuthError, fetchWithTimeout } from './shared.js'
import { singleFlightRefresh } from './shared'

const GITHUB_CLIENT_ID = 'Iv1.b507a08c87ecfe98' as const
const COPILOT_LIST_MODELS_TIMEOUT_MS = 12_000

export type GithubCopilotProtocolConfig = {
  clientVersion: string
  editorVersion: string
  pluginVersion: string
  apiVersion: string
}

export const GITHUB_COPILOT_DEFAULT_PROTOCOL_CONFIG: Readonly<GithubCopilotProtocolConfig> = Object.freeze({
  clientVersion: '0.35.0',
  editorVersion: 'vscode/1.107.0',
  pluginVersion: 'copilot-chat/0.35.0',
  apiVersion: '2026-06-01',
})

let _copilotProtocolConfig: GithubCopilotProtocolConfig = { ...GITHUB_COPILOT_DEFAULT_PROTOCOL_CONFIG }

function validateCopilotProtocolValue(field: string, value: unknown): string {
  if (typeof value !== 'string') throw new Error(`GitHub Copilot ${field} must be a string`)
  const trimmed = value.trim()
  if (!trimmed) throw new Error(`GitHub Copilot ${field} must not be empty`)
  if (/[\s\u0000-\u001f\u007f]/.test(trimmed)) throw new Error(`GitHub Copilot ${field} must not contain whitespace or control characters`)
  if (trimmed.length > 64) throw new Error(`GitHub Copilot ${field} is too long`)
  return trimmed
}

export function setGithubCopilotProtocolConfig(update: Partial<GithubCopilotProtocolConfig>): void {
  if (!update || typeof update !== 'object') throw new Error('GitHub Copilot protocol config must be an object')
  const next: GithubCopilotProtocolConfig = { ..._copilotProtocolConfig }
  if (update.clientVersion !== undefined) next.clientVersion = validateCopilotProtocolValue('clientVersion', update.clientVersion)
  if (update.editorVersion !== undefined) next.editorVersion = validateCopilotProtocolValue('editorVersion', update.editorVersion)
  if (update.pluginVersion !== undefined) next.pluginVersion = validateCopilotProtocolValue('pluginVersion', update.pluginVersion)
  if (update.apiVersion !== undefined) next.apiVersion = validateCopilotProtocolValue('apiVersion', update.apiVersion)
  _copilotProtocolConfig = next
}

export function getGithubCopilotProtocolConfig(): GithubCopilotProtocolConfig {
  return { ..._copilotProtocolConfig }
}

function copilotUserAgent(): string {
  return `GitHubCopilotChat/${getGithubCopilotProtocolConfig().clientVersion}`
}

export function copilotEditorHeaders(): Record<string, string> {
  const cfg = getGithubCopilotProtocolConfig()
  return {
    'User-Agent': `GitHubCopilotChat/${cfg.clientVersion}`,
    'Editor-Version': cfg.editorVersion.includes('/') ? cfg.editorVersion : `vscode/${cfg.editorVersion}`,
    'Editor-Plugin-Version': cfg.pluginVersion.includes('/') ? cfg.pluginVersion : `copilot-chat/${cfg.pluginVersion}`,
    'Copilot-Integration-Id': 'vscode-chat',
  }
}

/** Default reasoning levels for Copilot reasoning models when discovery omits the list. */
export const COPILOT_DEFAULT_THINKING_LEVEL_MAP = Object.freeze({
  minimal: 'minimal',
  low: 'low',
  medium: 'medium',
  high: 'high',
  xhigh: 'xhigh',
} as const)

const COPILOT_REASONING_LEVELS = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const

/** Derive a pi thinkingLevelMap from Copilot's `supports.reasoning_effort` list. */
function copilotThinkingLevelMap(supports: any, reasoning: boolean): Record<string, string> | undefined {
  if (!reasoning) return undefined
  const raw = Array.isArray(supports?.reasoning_effort) ? supports.reasoning_effort : []
  const map: Record<string, string> = {}
  for (const v of raw) {
    if (typeof v === 'string' && (COPILOT_REASONING_LEVELS as readonly string[]).includes(v)) map[v] = v
  }
  if (Object.keys(map).length > 0) return map
  return { ...COPILOT_DEFAULT_THINKING_LEVEL_MAP }
}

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

async function pollForToken(oauthHost: string, apiHost: string, deviceCode: string, nowMs: number, signal?: AbortSignal, initialInterval?: number, expiresIn?: number): Promise<{ githubToken: string; access: string; tokenData: any; proxyEp: string; expires?: number }> {
    let attempts = 0;
    let interval = Math.max(1, Number(initialInterval) || 5);
    let consecutiveNetworkFailures = 0;
    const deadline = expiresIn ? Math.min(15 * 60_000, expiresIn * 1000) + nowMs : nowMs + 15 * 60_000;
    while (attempts < 60) {
        if (signal?.aborted || Date.now() > deadline) throw new Error('Device code expired');
        let res: Response;
        try {
            res = await fetch(`${oauthHost}/login/oauth/access_token`, {
                method: 'POST',
                headers: { 'Accept': 'application/json', 'Content-Type': 'application/x-www-form-urlencoded', 'User-Agent': copilotUserAgent() },
                body: new URLSearchParams({ client_id: GITHUB_CLIENT_ID, grant_type: 'urn:ietf:params:oauth:grant-type:device_code', device_code: deviceCode }),
                signal,
            });
        } catch (err) {
            if (signal?.aborted) throw err;
            consecutiveNetworkFailures++;
            if (consecutiveNetworkFailures >= 5) throw new Error(`Device code poll failed: ${sanitizeOAuthError(err instanceof Error ? err.message : String(err))}`);
            if (Date.now() > deadline) throw new Error('Device code expired');
            await abortAwareSleep(signal, interval * 1000);
            attempts++;
            if (signal?.aborted) throw new Error('Login cancelled');
            continue;
        }
        // A valid HTTP response resets the transient-network-error streak.
        consecutiveNetworkFailures = 0;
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
                    headers: { 'Accept': 'application/json', 'Authorization': `Bearer ${accessToken}`, ...copilotEditorHeaders() }
                });
                if (!tokenRes.ok) {
                    if (tokenRes.status === 401) throw new OAuthCredentialExpiredError('GitHub Copilot token exchange failed');
                    throw new Error(`Token exchange failed: ${tokenRes.status}`);
                }
                const tokenData = await tokenRes.json();
                const proxyEp = deriveProxyEp(tokenData);
                const expires = typeof tokenData.expires_at === 'number' ? tokenData.expires_at * 1000 - 5 * 60_000 : Date.now() + 25 * 60_000;
                return { githubToken: accessToken, access: tokenData.token, tokenData, proxyEp, expires };
            }
        } else if (res.status === 400) {
            if (data.error === 'authorization_pending') {
                // keep interval unchanged
            } else if (data.error === 'slow_down') {
                interval = Math.max(1, Number(data.interval) || interval + 5);
            } else if (data.error === 'expired_token' || data.error === 'access_denied') {
                throw new Error('Device code expired or access denied');
            } else {
                throw new Error(sanitizeOAuthError(JSON.stringify(data)));
            }
        } else {
            throw new Error(`Poll failed: ${res.status}`);
        }
        await abortAwareSleep(signal, interval * 1000);
        attempts++;
        if (signal?.aborted) throw new Error('Login cancelled');
    }
    throw new Error('Device code expired');
}

function deriveProxyEp(tokenData: any): string {
  if (tokenData?.endpoints?.api) return tokenData.endpoints.api
  const fromToken = tokenData?.token?.match(/proxy-ep=([^;]+)/)?.[1]
  if (fromToken) {
    const match = fromToken.match(/^proxy\.(.+)$/)
    if (match) return `https://api.${match[1]}`
    return fromToken.replace(/^proxy\./, 'https://api.')
  }
  if (tokenData?.['proxy-ep']) return tokenData['proxy-ep'].replace(/^proxy\./, 'https://api.')
  return 'https://api.individual.githubcopilot.com'
}

function isReasoningModelId(id: string): boolean {
    const lower = id.toLowerCase()
    return /^(o3|o4|gpt-5)/.test(lower) || /^claude-(opus|sonnet)-4/.test(lower)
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

export function createGitHubCopilotAdapter(opts?: GitHubCopilotOptions): OAuthSubscriptionAdapter {

    const adapter: OAuthSubscriptionAdapter = {
        id: 'github-copilot',
        displayName: 'GitHub Copilot',
        authKinds: ['device_code'],
        quotaSupport: 'active',
        usageUrl: 'https://github.com/settings/copilot',
        subscribeUrl: 'https://github.com/features/copilot/plans',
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
            if (!data.device_code || typeof data.device_code !== 'string' || !data.user_code || typeof data.user_code !== 'string' || !data.verification_uri || typeof data.verification_uri !== 'string' || !data.expires_in || typeof data.expires_in !== 'number') {
                throw new Error('Invalid device code response');
            }
            const verificationUri = data.verification_uri_complete ?? data.verification_uri;
            try {
                const uriOrigin = new URL(verificationUri).origin;
                const oauthHostObj = new URL(hosts.oauthHost);
                if (uriOrigin !== oauthHostObj.origin) {
                    throw new Error('Verification URI origin mismatch');
                }
            } catch {
                throw new Error('Invalid verification URI');
            }
            ctx.notify({ type: 'device_code', userCode: data.user_code, verificationUri, expiresIn: data.expires_in });
            const tokenResult = await pollForToken(hosts.oauthHost, hosts.apiHost, data.device_code, Date.now(), ctx.signal, data.interval, data.expires_in);
            const region = effectiveDomain ? 'ghe' : 'github.com'
            const plan = effectiveDomain ? 'Copilot Enterprise (' + effectiveDomain + ')' : 'GitHub Copilot'
            const getStore = () => opts?.credentialStore ?? getOAuthCredentialStore()
            if (!getStore()) throw new Error('OAuth credential store not available')
            await getStore().modify('github-copilot', async () => ({
                type: 'oauth',
                refresh: tokenResult.githubToken,
                access: tokenResult.access,
                expires: tokenResult.expires,
                enterpriseDomain: effectiveDomain,
                region,
                plan,
                extra: { proxyEp: tokenResult.proxyEp }
            }))
        },

        needsRefresh(cred: OAuthStoredCredential, nowMs: number): boolean {
            if (!cred.expires) return false;
            return cred.expires - nowMs <= 60_000;
        },

        async refresh(ctx: OAuthAdapterContext, cred: OAuthStoredCredential): Promise<OAuthStoredCredential> {
            return singleFlightRefresh('github-copilot', async (sharedSignal) => {
                const getStore = () => opts?.credentialStore ?? getOAuthCredentialStore();
                const cs = getStore();
                if (!cs) throw new Error('OAuth credential store not available');
                const credData = await cs.read('github-copilot');
                const effectiveDomainFromCred = (credData as OAuthStoredCredential | undefined)?.enterpriseDomain ?? cred.enterpriseDomain ?? opts?.enterpriseDomain;
                const hosts = resolveCopilotHosts(effectiveDomainFromCred);

                let ghToken: string
                if (cred.refresh) {
                    ghToken = cred.refresh
                } else if (credData?.access && credData.access.includes('|')) {
                    const parts = credData.access.split('|')
                    ghToken = parts[0]
                } else {
                    throw new OAuthCredentialExpiredError('No GitHub OAuth token available for refresh')
                }

                const tokenRes = await fetchWithTimeout(`${hosts.apiHost}/copilot_internal/v2/token`, {
                    headers: { Authorization: `Bearer ${ghToken}`, 'Accept': 'application/json', ...copilotEditorHeaders() }
                }, sharedSignal);
                if (!tokenRes.ok) {
                    if (tokenRes.status === 401) throw new OAuthCredentialExpiredError('GitHub Copilot token refresh failed')
                    throw new Error(`Refresh failed: ${tokenRes.status}`)
                }
                const tokenData = await tokenRes.json()
                const proxyEp = deriveProxyEp(tokenData)
                const expires = typeof tokenData.expires_at === 'number' ? tokenData.expires_at * 1000 - 5 * 60_000 : Date.now() + 25 * 60_000

                const updated = await cs.modify('github-copilot', async (state: any) => {
                    if (!state || state.type !== 'oauth') return state
                    return {
                        ...state,
                        type: 'oauth',
                        access: tokenData.token,
                        refresh: ghToken,
                        expires,
                        extra: { ...state?.extra, proxyEp }
                    }
                })
                if (!updated) throw new OAuthCredentialExpiredError('Copilot token update failed')
                return updated;
            }, ctx.signal);
        },

        async readQuota(ctx: OAuthAdapterContext, cred: OAuthStoredCredential): Promise<QuotaSnapshot> {
            const getStore = () => opts?.credentialStore ?? getOAuthCredentialStore();
            const cs = getStore();
            if (!cs) throw new Error('OAuth credential store not available');
            const credData = await cs.read('github-copilot');
            const effectiveDomainFromCred = (credData as OAuthStoredCredential | undefined)?.enterpriseDomain ?? cred.enterpriseDomain ?? opts?.enterpriseDomain;
            const hosts = resolveCopilotHosts(effectiveDomainFromCred);

            let ghToken: string
            if (cred.refresh) {
                ghToken = cred.refresh
            } else if (credData?.access && credData.access.includes('|')) {
                ghToken = credData.access.split('|')[0]
            } else {
                throw new OAuthCredentialExpiredError('No GitHub OAuth token available for quota check')
            }

            const res = await fetchWithTimeout(`${hosts.apiHost}/copilot_internal/user`, {
                headers: { Authorization: `Bearer ${ghToken}`, 'Accept': 'application/json', ...copilotEditorHeaders() }
            }, ctx.signal);
            if (!res.ok) {
                if (res.status === 401) throw new OAuthCredentialExpiredError('GitHub Copilot quota fetch unauthorized')
                throw new Error(`Quota fetch failed: ${res.status}`)
            }
            const data = await res.json()
            const result = parseCopilotUsage(data)
            if (data.login) result.accountLabel = data.login
            if (data.copilot_plan) result.plan = data.copilot_plan
            return result
        },

        async onPassiveResponse(ctx: OAuthAdapterContext, res: Response): Promise<QuotaSnapshot | null> {
            // Only a 429 is evidence of throttling. A healthy 2xx carries no
            // quota data, so returning an empty snapshot would clobber the
            // active readQuota snapshot in the quota service.
            if (res.status === 429) return { providerId: 'github-copilot', status: 'ok', windows: [], source: 'passive' };
            return null;
        },

        async forwardRequest(ctx: OAuthForwardContext, req: OAuthForwardRequest): Promise<Response> {
            const cred = await ctx.getCredential();
            const effectiveDomain = cred.enterpriseDomain ?? opts?.enterpriseDomain;
            const hosts = resolveCopilotHosts(effectiveDomain);
            const proxyEp = (typeof cred.extra?.proxyEp === 'string' && cred.extra.proxyEp) || deriveProxyEp({ token: cred.access }) || 'https://api.individual.githubcopilot.com';

            let path = req.path
            if (path.startsWith('http')) {
                const parsed = new URL(path)
                const origin = `${parsed.protocol}//${parsed.host}`
                const isTestOrigin = origin.includes('localhost:99') || origin.includes('127.0.0.1')
                const allowedOrigins: (string | RegExp)[] = effectiveDomain
                    ? [`https://api.${effectiveDomain}`, `https://copilot-api.${effectiveDomain}`, `https://${effectiveDomain}`]
                    : ['https://api.github.com', 'https://api.githubcopilot.com', 'https://api.individual.githubcopilot.com', /^https:\/\/api(?:\.[a-z0-9-]+)?\.githubcopilot\.com$/]
                if (!isTestOrigin && !allowedOrigins.some(o => o instanceof RegExp ? o.test(origin) : o === origin)) throw new Error(`Disallowed origin: ${origin}`)
            } else {
                let normalizedPath = path
                // Copilot's proxy serves chat/models/responses at the root (no /v1);
                // Anthropic messages still lives under /v1/messages.
                if (
                    normalizedPath.startsWith('/v1') &&
                    (proxyEp.endsWith('/v1') || /^\/v1\/(?:chat\/completions|models|responses)(?:\/|$)/.test(normalizedPath))
                ) {
                    normalizedPath = normalizedPath.slice(3)
                }
                path = `${proxyEp}${normalizedPath}${req.search ?? ''}`
            }

            const access = cred.access
            const stripHeaders = ['authorization', 'cookie', 'host', 'connection', 'transfer-encoding', 'user-agent', 'editor-version', 'editor-plugin-version', 'copilot-integration-id'];
            const filteredHeaders: Record<string, string> = {};
            for (const [k, v] of Object.entries(req.headers)) {
                if (!stripHeaders.includes(k.toLowerCase())) filteredHeaders[k] = v;
            }
            const bodyBytes = req.body.byteLength > 0 ? (Buffer.from(req.body) as unknown as BodyInit) : undefined;
            const headers: Record<string, string> = {
                ...filteredHeaders,
                Authorization: `Bearer ${access}`,
                ...copilotEditorHeaders()
            };
            const res = await fetch(path, { method: req.method, headers, body: bodyBytes, signal: ctx.signal });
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
        },

        async listModels(ctx: OAuthAdapterContext, cred: OAuthStoredCredential): Promise<OAuthModelDef[]> {
            const fallbackList = () => markFallbackModelList([
                { id: 'gpt-4o', name: 'GPT-4o', api: 'openai-completions', contextWindow: 128000 },
                { id: 'gpt-5.2', name: 'GPT-5.2', api: 'openai-completions', reasoning: true, contextWindow: 200000 },
                { id: 'claude-sonnet-4.6', name: 'Claude Sonnet 4.6', api: 'openai-completions', reasoning: true, contextWindow: 200000 },
                { id: 'claude-opus-4.6', name: 'Claude Opus 4.6', api: 'openai-completions', reasoning: true, contextWindow: 200000 }
            ].map((m) => m.reasoning ? { ...m, thinkingLevelMap: { ...COPILOT_DEFAULT_THINKING_LEVEL_MAP } } : m))
            const resolveProxyEp = (c: OAuthStoredCredential) => (typeof c.extra?.proxyEp === 'string' && c.extra.proxyEp) || deriveProxyEp({ token: c.access }) || 'https://api.individual.githubcopilot.com'

            const requestModels = (c: OAuthStoredCredential) => fetchWithTimeout(`${resolveProxyEp(c)}/models`, {
                headers: {
                    Authorization: `Bearer ${c.access}`,
                    'Accept': 'application/json',
                    ...copilotEditorHeaders(),
                    'X-GitHub-Api-Version': getGithubCopilotProtocolConfig().apiVersion
                }
            }, ctx.signal, COPILOT_LIST_MODELS_TIMEOUT_MS)

            try {
                let res = await requestModels(cred)
                // A 401 on model discovery means the short-lived Copilot token
                // went stale: refresh once with the long-lived GitHub token and
                // retry a single time before giving up on the fallback list.
                if (res.status === 401 && typeof cred.refresh === 'string' && cred.refresh !== '' && adapter.refresh) {
                    const renewed = await adapter.refresh(ctx, cred)
                    res = await requestModels(renewed ?? cred)
                }
                if (!res.ok) {
                    console.warn('[github-copilot] listModels fallback:', { reason: 'http', status: res.status })
                    return fallbackList()
                }
                const data = await res.json()
                const models = Array.isArray(data.data) ? data.data : []
                const fallbackModels = fallbackList()
                const allChat: any[] = []
                const pickerEnabled: any[] = []
                const seen = new Set<string>()
                const skipped = { invalidId: 0, nonChat: 0, pickerDisabled: 0, policyDisabled: 0, duplicate: 0 }
                for (const m of models) {
                  const rawId = typeof m?.id === 'string' ? m.id.trim() : typeof m?.model === 'string' ? m.model.trim() : '';
                  if (!rawId) { skipped.invalidId++; continue; }
                  if (m.capabilities?.type && m.capabilities.type !== 'chat') { skipped.nonChat++; continue; }
                  // Copilot Free reports model_picker_enabled:false on every chat model;
                  // keep them in allChat and only prefer the picker subset when non-empty.
                  const pickerOff = m.model_picker_enabled === false;
                  if (pickerOff) skipped.pickerDisabled++;
                  if (m.policy?.state === 'unconfigured' || m.policy?.state === 'disabled') { skipped.policyDisabled++; continue; }
                  if (seen.has(rawId)) { skipped.duplicate++; continue; }
                  seen.add(rawId);
                  const supports = m.capabilities?.supports;
                  let api: string = 'openai-completions';
                  if (Array.isArray(m.supported_endpoints) && m.supported_endpoints.length > 0) {
                    if (m.supported_endpoints.includes('/chat/completions')) api = 'openai-completions';
                    else if (m.supported_endpoints.includes('/v1/messages')) api = 'anthropic-messages';
                    else if (m.supported_endpoints.includes('/responses')) api = 'openai-responses';
                  }
                  const reasoning = Boolean(supports?.adaptive_thinking || (Array.isArray(supports?.reasoning_effort) && supports.reasoning_effort.length > 0) || isReasoningModelId(rawId));
                  const thinkingLevelMap = copilotThinkingLevelMap(supports, reasoning);
                  const entry = {
                    id: rawId,
                    name: m.name || m.display_name || rawId || 'Unknown Model',
                    api,
                    reasoning,
                    ...(thinkingLevelMap ? { thinkingLevelMap } : {}),
                    input: (supports?.vision === true || m.capabilities?.limits?.vision) ? ['text', 'image'] : ['text'],
                    contextWindow: m.capabilities?.limits?.max_context_window_tokens ?? m.capabilities?.limits?.max_prompt_tokens ?? m.context_window ?? m.max_input_tokens ?? 200000,
                    maxTokens: m.capabilities?.limits?.max_output_tokens ?? m.max_output_tokens ?? 16384
                  }
                  allChat.push(entry)
                  if (!pickerOff) pickerEnabled.push(entry)
                }
                if (pickerEnabled.length > 0) return pickerEnabled
                if (allChat.length > 0) return allChat
                if (models.length > 0) {
                    console.warn('[github-copilot] listModels fallback:', {
                        reason: 'filtered',
                        status: res.status,
                        raw: models.length,
                        mapped: 0,
                        skipped
                    })
                }
                return fallbackModels
            } catch (err) {
                console.warn('[github-copilot] listModels fallback:', {
                    reason: 'error',
                    error: sanitizeOAuthError(err instanceof Error ? err.message : String(err))
                })
                return fallbackList()
            }
        }
    };

    return adapter;
}

export const githubCopilotAdapter = createGitHubCopilotAdapter();

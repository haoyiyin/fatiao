import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseCopilotUsage } from './githubCopilotUsage.js';
import { createGitHubCopilotAdapter } from './githubCopilot.js';
import { setOAuthCredentialStore } from '../storeRef.ts';
import { OAuthCredentialExpiredError } from '../types.ts';
import { isFallbackModelList } from './shared.ts';

await test('githubCopilotUsage selfcheck: modern quota_snapshots with token_based_billing fractional precision', async () => {
    const data = {
        quota_snapshots: {
            premium_interactions: { token_based_billing: true, quota_remaining: 50.5, credits_used: 49.5, total_quota: 100 },
            chat: { quota_remaining: 80, credits_used: 20, total_quota: 100 }
        },
        copilot_plan: 'premium',
        login: 'testuser'
    };
    const result = parseCopilotUsage(data);
    assert.equal(result.windows.length, 2);
    assert.equal(result.windows[0].used, 49.5);
});

await test('githubCopilotUsage selfcheck: unlimited: true + credits_used (managed)', async () => {
    const data = {
        quota_snapshots: {
            premium_interactions: { unlimited: true, credits_used: 100, has_quota: false }
        }
    };
    const result = parseCopilotUsage(data);
    assert.equal(result.windows[0].status, 'unavailable', 'managed (has_quota:false) must be unavailable, not rejected');
});

await test('githubCopilotUsage selfcheck: managed has_quota: false -> unavailable', async () => {
    const data = {
        quota_snapshots: {
            premium_interactions: { unlimited: true, has_quota: false }
        }
    };
    const result = parseCopilotUsage(data);
    assert.equal(result.windows[0].status, 'unavailable');
});

await test('githubCopilotUsage selfcheck: aside: true for completions/overage_permitted', async () => {
    const data = {
        quota_snapshots: {
            completions: { overage_permitted: true, quota_remaining: 50, total_quota: 100 },
            premium_interactions: { quota_remaining: 50, total_quota: 100 }
        }
    };
    const result = parseCopilotUsage(data);
    assert.equal(result.windows[0].aside, true);
});

await test('githubCopilotUsage selfcheck: entitlement === 0 & unknown keys ignored', async () => {
    const data = {
        quota_snapshots: {
            premium_interactions: { entitlement: 0, quota_remaining: 50 },
            unknown_key: { someRandomField: 'value' }
        }
    };
    const result = parseCopilotUsage(data);
    assert.equal(result.windows.length, 0, `Expected 0 windows, got ${result.windows.length}`);
});

await test('githubCopilotUsage selfcheck: legacy monthly_quotas/limited_user_quotas', async () => {
    const data = {
        monthly_quotas: { chat: { used: 50, limit: 100 } },
        limited_user_quotas: { completions: { used: 30, limit: 100 } }
    };
    const result = parseCopilotUsage(data);
    assert.equal(result.windows.length, 2);
});

await test('githubCopilotUsage selfcheck: reset date fallback chain', async () => {
    const data = {
        quota_snapshots: { premium_interactions: { quota_remaining: 50 } },
        quota_reset_date_utc: '2025-01-01T00:00:00Z'
    };
    const result = parseCopilotUsage(data);
    assert.equal(result.windows[0].resetsAt, '2025-01-01T00:00:00Z');
});


await test('githubCopilotUsage selfcheck: unlimited without has_quota:false is unlimited (used 0, limit 0)', async () => {
    const data = { quota_snapshots: { premium_interactions: { unlimited: true, credits_used: 42 } } };
    const result = parseCopilotUsage(data);
    assert.equal(result.windows[0].status, 'unlimited');
    assert.equal(result.windows[0].used, 0);
    assert.equal(result.windows[0].limit, 0);
    assert.equal(result.status, 'ok');
});

await test('githubCopilotUsage selfcheck: percent_remaining derives used when quota_remaining is absent', async () => {
    const data = { quota_snapshots: { premium_interactions: { percent_remaining: 40, total_quota: 200 } } };
    const result = parseCopilotUsage(data);
    assert.equal(result.windows[0].used, 60);
    assert.equal(result.windows[0].limit, 100);
    assert.equal(result.windows[0].status, 'ok');
    const full = parseCopilotUsage({ quota_snapshots: { premium_interactions: { percent_remaining: 0 } } });
    assert.equal(full.windows[0].used, 100, 'percent_remaining 0 → used 100');
    assert.equal(full.windows[0].limit, 100, 'limit defaults to 100');
    assert.equal(full.windows[0].status, 'rejected');
});

await test('githubCopilot selfcheck: onPassiveResponse only reports 429, never an empty healthy snapshot', async () => {
    const adapter = createGitHubCopilotAdapter();
    const passiveOk = await adapter.onPassiveResponse({ dataRoot: '/tmp' }, new Response('{}', { status: 200 }));
    assert.equal(passiveOk, null, '2xx passive response must be null (do not clobber active quota)');
    const passive429 = await adapter.onPassiveResponse({ dataRoot: '/tmp' }, new Response('{}', { status: 429 }));
    assert.ok(passive429, '429 still produces a passive snapshot');
});

await test('githubCopilot selfcheck: readQuota classifies HTTP 401 as OAuthCredentialExpiredError', async () => {
    const { OAuthCredentialExpiredError } = await import('../types.js');
    const realFetch = globalThis.fetch;
    globalThis.fetch = async () => new Response('unauthorized', { status: 401 });
    try {
        const store = {
            read: async () => ({ type: 'oauth', access: 'tid=x', refresh: 'gho_token', expires: Date.now() + 3600_000 }),
            modify: async (_k, fn) => fn(store.read ? await store.read() : undefined),
            delete: async () => {},
        };
        const adapter = createGitHubCopilotAdapter({ credentialStore: store });
        let threw = null;
        try {
            await adapter.readQuota({ dataRoot: '/tmp' }, { type: 'oauth', access: 'tid=x', refresh: 'gho_token', expires: Date.now() + 3600_000 });
        } catch (err) {
            threw = err;
        }
        assert.ok(threw instanceof OAuthCredentialExpiredError, 'readQuota HTTP 401 must throw OAuthCredentialExpiredError');
    } finally {
        globalThis.fetch = realFetch;
    }
});


await test('githubCopilot selfcheck: forwardRequest passes ctx.signal to upstream fetch', async () => {
    const realFetch = globalThis.fetch;
    let capturedSignal;
    globalThis.fetch = async (_url, init) => { capturedSignal = init?.signal; return new Response('{}', { status: 200 }); };
    try {
        const adapter = createGitHubCopilotAdapter();
        const ctrl = new AbortController();
        const cred = { type: 'oauth', access: 'tid=x', expires: Date.now() + 3600_000, extra: { proxyEp: 'https://api.individual.githubcopilot.com' } };
        await adapter.forwardRequest(
            { dataRoot: '/tmp', signal: ctrl.signal, getCredential: async () => cred, forceRefresh: async () => cred, onResponse: async () => {} },
            { method: 'POST', path: '/v1/chat/completions', search: '', headers: {}, body: new Uint8Array() },
        );
        assert.strictEqual(capturedSignal, ctrl.signal, 'ctx.signal must reach upstream fetch');
    } finally {
        globalThis.fetch = realFetch;
    }
});

const originalFetch = globalThis.fetch
let capturedUrls = []

try {
  let accessCallCount = 0
  let effectiveDomain = undefined
  globalThis.fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input.url
    capturedUrls.push(url)

    if (url.includes('/login/device/code')) {
      // Assert Accept header and form-urlencoded body
      const headers = init?.headers
      assert.ok(headers?.Accept === 'application/json', '/login/device/code must have Accept: application/json')
      const body = init?.body.toString()
      assert.ok(body.includes('client_id='), '/login/device/code must receive form-urlencoded client_id')
      assert.ok(!body.includes('{'), '/login/device/code must NOT receive JSON body')
      const expectedDomain = effectiveDomain || 'ghe.company.com'
      return {
        ok: true,
        json: async () => ({ device_code: 'gh-device-123', user_code: 'GHI-456', verification_uri: `https://${expectedDomain}/login/device`, verification_uri_complete: `https://${expectedDomain}/login/device`, expires_in: 900, interval: 5 })
      }
    } else if (url.includes('/login/oauth/access_token')) {
      const headers = init?.headers
      assert.ok(headers?.Accept === 'application/json', '/login/oauth/access_token must have Accept: application/json')
      assert.ok(headers?.['User-Agent'] === 'GitHubCopilotChat/0.35.0', '/login/oauth/access_token must have User-Agent header')
      accessCallCount++
      if (accessCallCount < 3) {
        return {
          status: 200,
          ok: true,
          text: async () => JSON.stringify({ error: 'authorization_pending', interval: 5 })
        }
      }
      return {
        status: 200,
        ok: true,
        text: async () => 'access_token=ghu_test&token_type=bearer'
      }
    } else if (url.includes('/copilot_internal/v2/token')) {
      return {
        ok: true,
        json: async () => ({ token: 'tid=abc123;exp=1700000000;proxy-ep=proxy.individual.githubcopilot.com', 'proxy-ep': 'proxy.individual.githubcopilot.com', expires_at: Math.floor(Date.now() / 1000) + 1800 })
      }
    } else if (url.includes('/copilot_internal/user')) {
      return {
        ok: true,
        json: async () => ({ quota_snapshots: { premium_interactions: { quota_remaining: 100, total_quota: 100 } } })
      }
    }
    return { ok: false }
  }

  await test('githubCopilot selfcheck: login enterprise domain skips prompt and persists', async () => {
    const entries = new Map()
    const store = {
      read: async (key) => entries.get(key) || null,
      modify: async (key, fn) => {
        const existing = entries.get(key) || {}
        const updated = await fn(existing)
        entries.set(key, updated)
        return updated
      }
    }
    setOAuthCredentialStore(store)

    const adapter = createGitHubCopilotAdapter()
    effectiveDomain = 'ghe.company.com'
    let promptCalled = false

    await adapter.login({
      dataRoot: '/tmp',
      signal: new AbortController().signal,
      enterpriseDomain: 'ghe.company.com',
      prompt: async () => { promptCalled = true; throw new Error('no prompt') },
      notify: () => {}
    })

    assert.strictEqual(promptCalled, false, 'prompt should not be called for enterprise domain')

    const cred = entries.get('github-copilot')
    assert.ok(cred, 'credential should be persisted')
    assert.strictEqual(cred.type, 'oauth')
    assert.strictEqual(cred.refresh, 'ghu_test', 'cred.refresh must be GitHub OAuth token ghu_...')
    assert.ok(cred.access.startsWith('tid='), 'cred.access must be Copilot short-lived token tid=...')
    assert.ok(!cred.access.includes('|'), 'cred.access must NOT contain legacy pipe separator')
    assert.strictEqual(cred.enterpriseDomain, 'ghe.company.com')
    assert.strictEqual(cred.region, 'ghe')
    assert.strictEqual(cred.plan, 'Copilot Enterprise (ghe.company.com)')

    assert.ok(capturedUrls.some(u => u.includes('https://ghe.company.com/login/device/code')), 'should hit /login/device/code endpoint')
    assert.ok(capturedUrls.some(u => u.includes('https://ghe.company.com/login/oauth/access_token')), 'should hit access token endpoint')
    assert.ok(capturedUrls.some(u => u.includes('https://api.ghe.company.com/copilot_internal/v2/token')), 'should hit copilot internal token endpoint')
  })

  // Test: pollForToken retries authorization_pending without throwing
  await test('githubCopilot selfcheck: pollForToken retries HTTP 400 authorization_pending', async () => {
    const entries = new Map()
    const store = {
      read: async (key) => entries.get(key) || null,
      modify: async (key, fn) => {
        const existing = entries.get(key) || {}
        const updated = await fn(existing)
        entries.set(key, updated)
        return updated
      }
    }
    setOAuthCredentialStore(store)

    let accessCallCount = 0
    globalThis.fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input.url

      if (url.includes('/login/device/code')) {
        const expectedDomain = effectiveDomain || 'ghe.company.com'
        return {
          ok: true,
          json: async () => ({ device_code: 'gh-device-123', user_code: 'GHI-456', verification_uri: `https://${expectedDomain}/login/device`, verification_uri_complete: `https://${expectedDomain}/login/device`, expires_in: 900, interval: 5 })
        }
      } else if (url.includes('/login/oauth/access_token')) {
        accessCallCount++
        if (accessCallCount < 3) {
          return {
            status: 400,
            ok: false,
            text: async () => JSON.stringify({ error: 'authorization_pending' })
          }
        }
        return {
          status: 200,
          ok: true,
          text: async () => 'access_token=ghu_test&token_type=bearer'
        }
      } else if (url.includes('/copilot_internal/v2/token')) {
        return {
          ok: true,
          json: async () => ({ token: 'tid=test123;exp=1700000000;proxy-ep=proxy.individual.githubcopilot.com', 'proxy-ep': 'proxy.individual.githubcopilot.com', expires_at: Math.floor(Date.now() / 1000) + 1800 })
        }
      }
      return { ok: false }
    }

    const adapter = createGitHubCopilotAdapter()
    await adapter.login({
      dataRoot: '/tmp',
      signal: new AbortController().signal,
      enterpriseDomain: 'ghe.company.com',
      prompt: async () => { throw new Error('no prompt') },
      notify: () => {}
    })

    assert.strictEqual(accessCallCount, 3, 'pollForToken must retry 400 authorization_pending without throwing')

    const cred = entries.get('github-copilot')
    assert.ok(cred, 'credential persisted after retries')
    assert.strictEqual(cred.refresh, 'ghu_test')
    assert.ok(cred.access.startsWith('tid='))

    globalThis.fetch = originalFetch
  })

  await test('githubCopilot selfcheck: rejects invalid enterprise domains', async () => {
    const store = new Map()
    setOAuthCredentialStore(store)
    const adapter = createGitHubCopilotAdapter()

    const invalidDomains = ['https://ghe.company.com', 'ghe.company.com/path', 'bad host.com']
    for (const domain of invalidDomains) {
      try {
        await adapter.login({
          dataRoot: '/tmp',
          signal: new AbortController().signal,
          enterpriseDomain: domain,
          prompt: async () => 'test',
          notify: () => {}
        })
        assert.fail(`Should reject ${domain}`)
      } catch (e) {
        assert.ok(e.message.includes('Invalid GitHub Enterprise domain'), `error message should mention Invalid GitHub Enterprise domain for ${domain}`)
      }
    }
  })

  // Test: listModels returns models
  await test('githubCopilot selfcheck: listModels returns models', async () => {
    const store = {
      read: async (key) => ({ access: 'tid=test123;exp=1700000000;proxy-ep=proxy.individual.githubcopilot.com', refresh: 'ghu_test', enterpriseDomain: undefined, extra: { proxyEp: 'https://api.individual.githubcopilot.com' } }),
      modify: async (key, fn) => await fn(null)
    }
    setOAuthCredentialStore(store)
    const adapter = createGitHubCopilotAdapter()

    let capturedUrl = ''
    globalThis.fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input.url
      capturedUrl = url
      if (url.includes('/models')) {
        return {
          ok: true,
          json: async () => ({ data: [{ id: 'gpt-4o', name: 'GPT-4o', context_window: 128000 }] })
        }
      }
      return { ok: false }
    }

    const ctx = { getCredential: async () => ({ access: 'tid=test', refresh: 'ghu_test', extra: { proxyEp: 'https://api.test' } }), forceRefresh: async () => ({}) }
    const cred = { access: 'tid=test', refresh: 'ghu_test', extra: { proxyEp: 'https://api.test' } }
    const models = await adapter.listModels(ctx, cred)

    assert.ok(Array.isArray(models), 'listModels returns array')
    assert.ok(models.length > 0, 'listModels returns models')
    assert.ok(capturedUrl.includes('/models'), 'listModels hits /models endpoint')

    globalThis.fetch = originalFetch
  })

  await test('githubCopilot selfcheck: readQuota hits correct endpoint', async () => {
    const store = {
      read: async (key) => ({ access: 'ghu_test|https://copilot-api.ghe.company.com', refresh: 'ghu_test', enterpriseDomain: 'ghe.company.com' }),
      modify: async (key, fn) => await fn(null)
    }
    setOAuthCredentialStore(store)
    const adapter = createGitHubCopilotAdapter()

    capturedUrls = []
    let capturedAuth = ''
    globalThis.fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input.url
      capturedUrls.push(url)
      capturedAuth = init?.headers?.Authorization || ''
      return {
        ok: true,
        status: 200,
        json: async () => ({ login: 'octocat', copilot_plan: 'enterprise', quota_snapshots: {} })
      }
    }
    const result = await adapter.readQuota(
      { getCredential: async () => ({ access: 'ghu_test|https://copilot-api.ghe.company.com', refresh: 'ghu_test' }), forceRefresh: async () => ({ access: 'ghu_test|https://copilot-api.ghe.company.com', refresh: 'ghu_test' }) },
      { access: 'ghu_test|https://copilot-api.ghe.company.com', refresh: 'ghu_test', enterpriseDomain: 'ghe.company.com' }
    )
    assert.strictEqual(capturedAuth, 'Bearer ghu_test', 'readQuota should authenticate with GitHub OAuth token')

    assert.ok(result, 'readQuota should return result')
    assert.ok(capturedUrls.some(u => u.includes('https://api.ghe.company.com/copilot_internal/user')), 'readQuota should hit /copilot_internal/user')
  })

  // Test: forwardRequest sends Copilot token + headers
  await test('githubCopilot selfcheck: forwardRequest sends Copilot token + headers', async () => {
    const store = {
      read: async (key) => ({ access: 'tid=test123;exp=1700000000;proxy-ep=proxy.individual.githubcopilot.com', refresh: 'ghu_test', enterpriseDomain: undefined, extra: { proxyEp: 'https://api.individual.githubcopilot.com' } }),
      modify: async (key, fn) => await fn(null)
    }
    setOAuthCredentialStore(store)
    const adapter = createGitHubCopilotAdapter()

    let capturedHeaders = null
    globalThis.fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input.url
      capturedHeaders = init?.headers
      if (url.includes('/v1/chat/completions')) {
        return {
          ok: true,
          json: async () => ({ choices: [{ message: { content: 'ok' } }] })
        }
      }
      return { ok: false }
    }

    const ctx = { getCredential: async () => ({ access: 'tid=test123', refresh: 'ghu_test', extra: { proxyEp: 'https://api.individual.githubcopilot.com' } }), onResponse: async () => {} }
    const req = { method: 'POST', path: '/v1/chat/completions', search: '', headers: {}, body: new Uint8Array() }
    const cred = { access: 'tid=test123', refresh: 'ghu_test', extra: { proxyEp: 'https://api.individual.githubcopilot.com' } }
    await adapter.forwardRequest(ctx, req)

    assert.ok(capturedHeaders, 'forwardRequest sends headers')
    assert.ok(capturedHeaders.Authorization.startsWith('Bearer tid='), 'forwardRequest uses Copilot short-lived token in Authorization')
    assert.strictEqual(capturedHeaders['User-Agent'], 'GitHubCopilotChat/0.35.0', 'forwardRequest sends User-Agent header')
    assert.strictEqual(capturedHeaders['Editor-Version'], 'vscode/1.107.0', 'forwardRequest sends Editor-Version header')
    assert.strictEqual(capturedHeaders['Copilot-Integration-Id'], 'vscode-chat', 'forwardRequest sends Copilot-Integration-Id header')

    globalThis.fetch = originalFetch
  })
} finally {
  globalThis.fetch = originalFetch
}

await test('githubCopilot selfcheck: needsRefresh uses cred.access and cred.expires', async () => {
    const adapter = createGitHubCopilotAdapter();
    const mockCred = { access: 'test-token|https://api.test', refresh: undefined, expires: Date.now() + 300_000 };
    assert.equal(adapter.needsRefresh(mockCred, Date.now()), false);
    const expiredCred = { ...mockCred, expires: Date.now() - 100_000 };
    assert.equal(adapter.needsRefresh(expiredCred, Date.now()), true);
});

await test('githubCopilot selfcheck: listModels falls back on empty data, malformed data, and aborted signal', async () => {
    const adapter = createGitHubCopilotAdapter();
    const cred = { access: 'tid=test;exp=1700000000;proxy-ep=proxy.individual.githubcopilot.com', refresh: 'ghu_test', extra: { proxyEp: 'https://api.individual.githubcopilot.com' } };
    const realFetch = globalThis.fetch;
    const fallbacks = ['gpt-4o', 'gpt-5.2', 'claude-sonnet-4.6', 'claude-opus-4.6'];
    const stub = (payload) => async (input, init) => {
        assert.ok(init?.signal, 'listModels must pass an AbortSignal to fetch');
        if (init.signal.aborted) throw new DOMException('The operation was aborted.', 'AbortError');
        return new Response(JSON.stringify(payload), { status: 200, headers: { 'Content-Type': 'application/json' } });
    };
    const withDeadline = async (promise, ms, label) => {
        let timer;
        const guard = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`${label} did not settle within ${ms}ms`)), ms); });
        try { return await Promise.race([promise, guard]); } finally { clearTimeout(timer); }
    };
    try {
        globalThis.fetch = stub({ data: [] });
        let models = await withDeadline(adapter.listModels({ getCredential: async () => cred }, cred), 2000, 'listModels empty data');
        for (const id of fallbacks) assert.ok(models.some(m => m.id === id), `empty data must fall back to ${id}, got ${models.map(m => m.id).join(',')}`);
        assert.equal(isFallbackModelList(models), true, 'empty data fallback must be marked');

        globalThis.fetch = stub({ data: [{}] });
        models = await withDeadline(adapter.listModels({ getCredential: async () => cred }, cred), 2000, 'listModels malformed data');
        for (const id of fallbacks) assert.ok(models.some(m => m.id === id), `malformed data must fall back to ${id}, got ${models.map(m => m.id).join(',')}`);
        assert.equal(isFallbackModelList(models), true, 'malformed data fallback must be marked');

        const ctrl = new AbortController();
        ctrl.abort();
        models = await withDeadline(adapter.listModels({ getCredential: async () => cred, signal: ctrl.signal }, cred), 2000, 'listModels aborted signal');
        for (const id of fallbacks) assert.ok(models.some(m => m.id === id), `aborted signal must fall back to ${id}, got ${models.map(m => m.id).join(',')}`);
        assert.equal(isFallbackModelList(models), true, 'aborted fallback must be marked');
    } finally {
        globalThis.fetch = realFetch;
        setOAuthCredentialStore(undefined);
    }
});

await test('githubCopilot selfcheck: gateway forwarding without exposing GitHub OAuth token', async () => {
    const adapter = createGitHubCopilotAdapter();
    const mockCred = { access: 'ghu_test|https://api.test', refresh: undefined, expires: Date.now() + 300_000 };
    const ctx = {
        dataRoot: '/tmp/test',
        getCredential: async () => mockCred,
        forceRefresh: async () => mockCred,
        onResponse: async () => {}
    };
    try {
        const res = await adapter.forwardRequest(ctx, { method: 'GET', path: 'https://api.github.com/test', search: '', headers: {}, body: new Uint8Array() });
        assert.ok(res);
    } catch (e) {
        // Network failure is expected for fake domain
        assert.ok(e.message.includes('ENOTFOUND') || e.message.includes('fetch failed'));
    }
});

// === New pins: paid percent_remaining bug, Free numeric quotas, timestamp reset, /models capabilities ===
await test('githubCopilotUsage: paid premium_interactions percent_remaining+quota_remaining => used 25 not 0', async () => {
    const data = { quota_snapshots: { premium_interactions: { entitlement: 300, remaining: 225, quota_remaining: 225, percent_remaining: 75, unlimited: false } }, copilot_plan: 'individual', login: 'paiduser', quota_reset_date_utc: '2026-01-01T00:00:00Z' };
    const r = parseCopilotUsage(data);
    assert.equal(r.windows.length, 1);
    assert.equal(r.windows[0].used, 25);
    assert.equal(r.windows[0].limit, 100);
    assert.equal(r.windows[0].note, '75/300');
    assert.equal(r.windows[0].status, 'ok');
    assert.equal(r.plan, 'individual');
    assert.equal(r.accountLabel, 'paiduser');
    assert.ok(r.readAt);
    assert.equal(r.usageUrl, 'https://github.com/settings/copilot');
});

await test('githubCopilotUsage: Free numeric monthly_quotas/limited_user_quotas (remaining)', async () => {
    const r = parseCopilotUsage({ monthly_quotas: { chat: 50, completions: 2000 }, limited_user_quotas: { chat: 42, completions: 1950 }, limited_user_reset_date: 1735689600 });
    assert.equal(r.windows.length, 2);
    const chat = r.windows.find(w => w.id === 'chat');
    assert.equal(chat.used, 16);
    assert.equal(chat.limit, 100);
    assert.equal(chat.note, '8/50');
    assert.equal(chat.name, 'Chat');
    const comp = r.windows.find(w => w.id === 'completions');
    assert.equal(comp.used, 2.5);
    assert.equal(comp.note, '50/2000');
    assert.equal(comp.aside, true);
    assert.ok(chat.resetsAt && chat.resetsAt.startsWith('2025'));
    // ms timestamp also normalizes
    const r2 = parseCopilotUsage({ monthly_quotas: { chat: 50 }, limited_user_quotas: { chat: 0 }, limited_user_reset_date: 1735689600000 });
    assert.equal(r2.windows[0].status, 'rejected');
    assert.ok(r2.windows[0].resetsAt);
});

await test('githubCopilotUsage: credits_used/total and remaining/total fallbacks, warn band', async () => {
    const a = parseCopilotUsage({ quota_snapshots: { premium_interactions: { credits_used: 90, total_quota: 100 } } });
    assert.equal(a.windows[0].used, 90); assert.equal(a.windows[0].status, 'warn'); assert.equal(a.windows[0].note, '90/100');
    const b = parseCopilotUsage({ quota_snapshots: { chat: { quota_remaining: 10, total_quota: 100 } } });
    assert.equal(b.windows[0].used, 90); assert.equal(b.windows[0].status, 'warn');
    const c = parseCopilotUsage({ quota_snapshots: { premium_interactions: { credits_used: 42 } } });
    assert.equal(c.windows[0].used, 42); assert.equal(c.windows[0].limit, 100);
});

await test('githubCopilot selfcheck: listModels capability extraction, embedding/unconfigured filtering, dedupe', async () => {
    const adapter = createGitHubCopilotAdapter();
    const cred = { access: 'tid=x', extra: { proxyEp: 'https://api.test' } };
    const realFetch = globalThis.fetch;
    globalThis.fetch = async () => new Response(JSON.stringify({ data: [
        { id: 'gpt-5.2', name: 'GPT-5.2', capabilities: { type: 'chat', limits: { max_context_window_tokens: 400000, max_output_tokens: 128000, vision: true }, supports: { vision: true, reasoning_effort: ['high'] } } },
        { id: 'embed-model', capabilities: { type: 'embeddings' } },
        { id: 'unconfigured-model', capabilities: { type: 'chat' }, policy: { state: 'unconfigured' } },
        { id: 'gpt-5.2', name: 'dup' },
        { id: 'claude-sonnet-4.6', capabilities: { type: 'chat', limits: { max_prompt_tokens: 180000, max_output_tokens: 64000 }, supports: { adaptive_thinking: true } } },
        { id: 'plain-model' },
    ]}), { status: 200, headers: { 'Content-Type': 'application/json' } });
    try {
        const models = await adapter.listModels({ dataRoot: '/tmp' }, cred);
        assert.ok(!models.some(m => m.id === 'embed-model'), 'embeddings filtered');
        assert.ok(!models.some(m => m.id === 'unconfigured-model'), 'unconfigured filtered');
        assert.equal(models.filter(m => m.id === 'gpt-5.2').length, 1, 'deduped');
        const g5 = models.find(m => m.id === 'gpt-5.2');
        assert.equal(g5.contextWindow, 400000); assert.equal(g5.maxTokens, 128000);
        assert.deepEqual(g5.input, ['text', 'image']); assert.equal(g5.reasoning, true);
        const cl = models.find(m => m.id === 'claude-sonnet-4.6');
        assert.equal(cl.contextWindow, 180000); assert.equal(cl.reasoning, true);
        const plain = models.find(m => m.id === 'plain-model');
        assert.equal(plain.contextWindow, 200000); assert.equal(plain.maxTokens, 16384); assert.deepEqual(plain.input, ['text']);
    } finally { globalThis.fetch = realFetch; }
});

// === listModels 401 => single refresh + single retry with the renewed proxy endpoint ===
// Regression: a stale short-lived Copilot token returned 401 and model discovery
// silently degraded to the static fallback list instead of refreshing once.
await test('githubCopilot selfcheck: listModels refreshes once on HTTP 401 and returns discovered models from the retry', async () => {
    const realFetch = globalThis.fetch;
    let modelCalls = 0;
    let refreshCalls = 0;
    const seenUrls = [];
    const store = {
        read: async () => ({ type: 'oauth', access: 'stale-token', refresh: 'gho_test', expires: Date.now() + 3600_000, extra: { proxyEp: 'https://api.stale.test' } }),
        modify: async (_k, fn) => fn(await store.read()),
        delete: async () => {},
    };
    const adapter = createGitHubCopilotAdapter({ credentialStore: store });
    globalThis.fetch = async (input) => {
        const url = String(input);
        seenUrls.push(url);
        if (url.endsWith('/copilot_internal/v2/token')) {
            refreshCalls++;
            return new Response(JSON.stringify({ token: 'fresh-token;proxy-ep=proxy.fresh.githubcopilot.com', expires_at: Math.floor(Date.now() / 1000) + 3600 }), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
        if (url.endsWith('/models')) {
            modelCalls++;
            if (modelCalls === 1) {
                assert.ok(url.startsWith('https://api.stale.test'), `first /models call uses the stored proxy endpoint, got ${url}`);
                return new Response('unauthorized', { status: 401 });
            }
            assert.equal(url, 'https://api.fresh.githubcopilot.com/models', 'retry must recompute proxyEp from the renewed credential');
            return new Response(JSON.stringify({ data: [{ id: 'gpt-5.3-codex', name: 'GPT-5.3 Codex', capabilities: { type: 'chat' } }] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
        throw new Error(`unexpected fetch: ${url}`);
    };
    try {
        const cred = { type: 'oauth', access: 'stale-token', refresh: 'gho_test', expires: Date.now() + 3600_000, extra: { proxyEp: 'https://api.stale.test' } };
        const models = await adapter.listModels({ dataRoot: '/tmp' }, cred);
        assert.equal(refreshCalls, 1, 'refresh must run exactly once on 401');
        assert.equal(modelCalls, 2, 'listModels must retry /models exactly once');
        assert.ok(models.some(m => m.id === 'gpt-5.3-codex'), `discovered models must come from the retry, got ${models.map(m => m.id).join(',')}`);
    } finally {
        globalThis.fetch = realFetch;
        setOAuthCredentialStore(undefined);
    }
});

await test('githubCopilot selfcheck: forwardRequest strips lowercase/duplicate Copilot headers', async () => {
    const adapter = createGitHubCopilotAdapter();
    const realFetch = globalThis.fetch;
    let capturedHeaders = null;
    globalThis.fetch = async (_url, init) => { capturedHeaders = init?.headers; return new Response('{}', { status: 200 }); };
    try {
        const cred = { type: 'oauth', access: 'tid=x', expires: Date.now() + 3600_000, extra: { proxyEp: 'https://api.individual.githubcopilot.com' } };
        await adapter.forwardRequest(
            { dataRoot: '/tmp', signal: new AbortController().signal, getCredential: async () => cred, onResponse: async () => {} },
            {
                method: 'POST', path: '/v1/chat/completions', search: '', body: new Uint8Array(),
                headers: {
                    'copilot-integration-id': 'vscode-chat',
                    'user-agent': 'node',
                    'editor-version': 'old',
                    'editor-plugin-version': 'old',
                    'x-custom': 'keep',
                },
            },
        );
        assert.ok(capturedHeaders, 'headers captured');
        assert.equal(capturedHeaders['Copilot-Integration-Id'], 'vscode-chat');
        assert.equal(capturedHeaders['User-Agent'], 'GitHubCopilotChat/0.35.0');
        assert.equal(capturedHeaders['Editor-Version'], 'vscode/1.107.0');
        assert.equal(capturedHeaders['Editor-Plugin-Version'], 'copilot-chat/0.35.0');
        assert.equal(capturedHeaders['copilot-integration-id'], undefined, 'lowercase duplicate stripped');
        assert.equal(capturedHeaders['user-agent'], undefined, 'lowercase user-agent stripped');
        assert.equal(capturedHeaders['x-custom'], 'keep', 'unrelated header preserved');
        const integrationKeys = Object.keys(capturedHeaders).filter((k) => k.toLowerCase() === 'copilot-integration-id');
        assert.equal(integrationKeys.length, 1, 'only one Copilot-Integration-Id header');
    } finally {
        globalThis.fetch = realFetch;
    }
});

await test('githubCopilot selfcheck: forwardRequest normalizes /v1 paths per endpoint', async () => {
    const adapter = createGitHubCopilotAdapter();
    const realFetch = globalThis.fetch;
    const urls = [];
    globalThis.fetch = async (input) => { urls.push(String(input)); return new Response('{}', { status: 200 }); };
    const call = async (proxyEp, path) => {
        const cred = { type: 'oauth', access: 'tid=x', expires: Date.now() + 3600_000, extra: { proxyEp } };
        await adapter.forwardRequest(
            { dataRoot: '/tmp', signal: new AbortController().signal, getCredential: async () => cred, onResponse: async () => {} },
            { method: 'POST', path, search: '', headers: {}, body: new Uint8Array() },
        );
    };
    try {
        await call('https://api.individual.githubcopilot.com', '/v1/chat/completions');
        await call('https://api.individual.githubcopilot.com', '/v1/models');
        await call('https://api.individual.githubcopilot.com', '/v1/responses');
        await call('https://api.individual.githubcopilot.com', '/v1/messages');
        await call('https://api.individual.githubcopilot.com/v1', '/v1/messages');
        assert.deepEqual(urls, [
            'https://api.individual.githubcopilot.com/chat/completions',
            'https://api.individual.githubcopilot.com/models',
            'https://api.individual.githubcopilot.com/responses',
            'https://api.individual.githubcopilot.com/v1/messages',
            'https://api.individual.githubcopilot.com/v1/messages',
        ]);
    } finally {
        globalThis.fetch = realFetch;
    }
});

await test('githubCopilot selfcheck: listModels filters disabled/unpicker models and detects endpoint API', async () => {
    const adapter = createGitHubCopilotAdapter();
    const cred = { access: 'tid=x', extra: { proxyEp: 'https://api.test' } };
    const realFetch = globalThis.fetch;
    globalThis.fetch = async () => new Response(JSON.stringify({ data: [
        { id: 'hidden-picker', name: 'Hidden', model_picker_enabled: false },
        { id: 'disabled-policy', name: 'Disabled', policy: { state: 'disabled' } },
        { id: 'unconfigured-policy', name: 'Unconfigured', policy: { state: 'unconfigured' } },
        { id: 'sparse-model', name: 'Sparse' },
        { id: 'chat-endpoint', name: 'Chat', supported_endpoints: ['/chat/completions', '/v1/messages'] },
        { id: 'anthropic-endpoint', name: 'Anthropic', supported_endpoints: ['/v1/messages'] },
        { id: 'responses-endpoint', name: 'Responses', supported_endpoints: ['/responses'] },
        { id: 'unknown-endpoint', name: 'Unknown', supported_endpoints: ['/embeddings'] },
    ] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    try {
        const models = await adapter.listModels({ dataRoot: '/tmp' }, cred);
        assert.ok(!models.some((m) => m.id === 'hidden-picker'), 'model_picker_enabled:false filtered');
        assert.ok(!models.some((m) => m.id === 'disabled-policy'), 'policy disabled filtered');
        assert.ok(!models.some((m) => m.id === 'unconfigured-policy'), 'policy unconfigured filtered');
        assert.equal(models.find((m) => m.id === 'sparse-model')?.api, 'openai-completions');
        assert.equal(models.find((m) => m.id === 'chat-endpoint')?.api, 'openai-completions');
        assert.equal(models.find((m) => m.id === 'anthropic-endpoint')?.api, 'anthropic-messages');
        assert.equal(models.find((m) => m.id === 'responses-endpoint')?.api, 'openai-responses');
        assert.equal(models.find((m) => m.id === 'unknown-endpoint')?.api, 'openai-completions');
    } finally {
        globalThis.fetch = realFetch;
    }
});

// Regression: a real Copilot Free (plan: individual) account returned 41 live chat
// models, every one with model_picker_enabled:false. The old unconditional filter
// dropped them all and degraded to the 4-model static fallback.
await test('githubCopilot selfcheck: listModels keeps all chat models when every model_picker_enabled is false (Copilot Free)', async () => {
    const adapter = createGitHubCopilotAdapter();
    const cred = { access: 'tid=x', extra: { proxyEp: 'https://api.test' } };
    const realFetch = globalThis.fetch;
    globalThis.fetch = async () => new Response(JSON.stringify({ data: [
        { id: 'gpt-4.1', name: 'GPT-4.1', model_picker_enabled: false, capabilities: { type: 'chat' } },
        { id: 'claude-haiku-4.5', name: 'Claude Haiku 4.5', model_picker_enabled: false, capabilities: { type: 'chat' }, supported_endpoints: ['/v1/messages'] },
        { id: 'gpt-5-mini', name: 'GPT-5 mini', model_picker_enabled: false },
        { id: 'free-disabled', name: 'Disabled', model_picker_enabled: false, policy: { state: 'disabled' } },
        { id: 'embed-free', name: 'Embed', model_picker_enabled: false, capabilities: { type: 'embeddings' } },
        { id: 'gpt-4.1', name: 'dup', model_picker_enabled: false, capabilities: { type: 'chat' } },
    ] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    try {
        const models = await adapter.listModels({ dataRoot: '/tmp' }, cred);
        assert.deepEqual(models.map((m) => m.id), ['gpt-4.1', 'claude-haiku-4.5', 'gpt-5-mini'], 'all surviving chat models returned, not the static fallback');
        assert.equal(isFallbackModelList(models), false, 'Copilot Free discovery must not be marked as fallback');
        assert.equal(models.find((m) => m.id === 'claude-haiku-4.5')?.api, 'anthropic-messages');
        assert.ok(!models.some((m) => m.id === 'gpt-4o' || m.id === 'claude-opus-4.6'), 'static fallback models must not appear');
    } finally {
        globalThis.fetch = realFetch;
    }
});

await test('githubCopilot selfcheck: listModels sends Accept: application/json and maps Copilot chat models', async () => {
    const adapter = createGitHubCopilotAdapter();
    const cred = { type: 'oauth', access: 'tid=secret-token;exp=9999999999', refresh: 'gho_test', extra: { proxyEp: 'https://api.individual.githubcopilot.com' } };
    const realFetch = globalThis.fetch;
    let capturedHeaders = null;
    globalThis.fetch = async (_input, init) => {
        capturedHeaders = init?.headers;
        return new Response(JSON.stringify({ data: [
            { id: 'gpt-5.2', name: 'GPT-5.2', capabilities: { type: 'chat', limits: { max_context_window_tokens: 400000, max_output_tokens: 128000 }, supports: { vision: true, reasoning_effort: ['high'] } } },
            { id: 'claude-sonnet-4.6', name: 'Claude Sonnet 4.6', capabilities: { type: 'chat' }, supported_endpoints: ['/v1/messages'] },
            { id: 'gpt-4o', name: 'GPT-4o', capabilities: { type: 'chat' } },
            { id: 'embed-only', capabilities: { type: 'embeddings' } },
        ] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    };
    try {
        const models = await adapter.listModels({ dataRoot: '/tmp' }, cred);
        assert.equal(capturedHeaders?.Accept, 'application/json', 'listModels /models request must send Accept: application/json');
        assert.equal(capturedHeaders?.Authorization, `Bearer ${cred.access}`, 'listModels must authenticate with the Copilot token');
        assert.deepEqual(models.map((m) => m.id), ['gpt-5.2', 'claude-sonnet-4.6', 'gpt-4o'], 'Copilot chat models are mapped and non-chat filtered');
        assert.equal(isFallbackModelList(models), false, 'discovered chat models must not be marked as fallback');
        assert.equal(models.find((m) => m.id === 'claude-sonnet-4.6')?.api, 'anthropic-messages');
    } finally {
        globalThis.fetch = realFetch;
    }
});

await test('githubCopilot selfcheck: listModels fallback logs one sanitized diagnostic line without credentials', async () => {
    const adapter = createGitHubCopilotAdapter();
    const cred = { type: 'oauth', access: 'tid=secret-token;exp=9999999999', refresh: 'gho_secret_refresh', extra: { proxyEp: 'https://api.individual.githubcopilot.com' } };
    const realFetch = globalThis.fetch;
    const realWarn = console.warn;
    const warnings = [];
    console.warn = (...args) => { warnings.push(args); };
    globalThis.fetch = async () => new Response('upstream error', { status: 500 });
    try {
        const models = await adapter.listModels({ dataRoot: '/tmp' }, cred);
        assert.equal(isFallbackModelList(models), true, 'HTTP 500 still returns the marked fallback list');
        assert.equal(warnings.length, 1, 'fallback must log exactly one diagnostic line');
        assert.equal(warnings[0][0], '[github-copilot] listModels fallback:');
        const logged = JSON.stringify(warnings[0]);
        assert.ok(logged.includes('500'), 'diagnostic should include the HTTP status');
        assert.ok(!logged.includes('secret-token'), 'diagnostic must not leak access token');
        assert.ok(!logged.includes('gho_secret_refresh'), 'diagnostic must not leak refresh token');
    } finally {
        globalThis.fetch = realFetch;
        console.warn = realWarn;
    }
});

await test('githubCopilot selfcheck: pollForToken retries transient network errors', async () => {
    const realFetch = globalThis.fetch;
    const entries = new Map();
    const store = {
        read: async (key) => entries.get(key) || null,
        modify: async (key, fn) => { const existing = entries.get(key) || {}; const updated = await fn(existing); entries.set(key, updated); return updated; },
    };
    setOAuthCredentialStore(store);
    let accessCalls = 0;
    globalThis.fetch = async (input) => {
        const url = typeof input === 'string' ? input : input.url;
        if (url.includes('/login/device/code')) {
            return new Response(JSON.stringify({ device_code: 'dev', user_code: 'CODE', verification_uri: 'https://github.com/login/device', expires_in: 900, interval: 0.1 }), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
        if (url.includes('/login/oauth/access_token')) {
            accessCalls++;
            if (accessCalls <= 2) throw new TypeError('fetch failed');
            return new Response('access_token=ghu_net&token_type=bearer', { status: 200 });
        }
        if (url.includes('/copilot_internal/v2/token')) {
            return new Response(JSON.stringify({ token: 'tid=abc;exp=1', expires_at: Math.floor(Date.now() / 1000) + 1800 }), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
        throw new Error(`unexpected fetch: ${url}`);
    };
    try {
        const adapter = createGitHubCopilotAdapter();
        await adapter.login({
            dataRoot: '/tmp',
            signal: new AbortController().signal,
            prompt: async () => { throw new Error('no prompt'); },
            notify: () => {},
        });
        assert.equal(accessCalls, 3, 'two transient failures retried then succeeded');
        assert.equal(entries.get('github-copilot')?.refresh, 'ghu_net');
    } finally {
        globalThis.fetch = realFetch;
        setOAuthCredentialStore(undefined);
    }
});

await test('githubCopilot selfcheck: pollForToken does not retry after abort', async () => {
    const realFetch = globalThis.fetch;
    setOAuthCredentialStore(new Map());
    const ctrl = new AbortController();
    let accessCalls = 0;
    globalThis.fetch = async (input) => {
        const url = typeof input === 'string' ? input : input.url;
        if (url.includes('/login/device/code')) {
            return new Response(JSON.stringify({ device_code: 'dev', user_code: 'CODE', verification_uri: 'https://github.com/login/device', expires_in: 900, interval: 5 }), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
        if (url.includes('/login/oauth/access_token')) {
            accessCalls++;
            ctrl.abort();
            throw new DOMException('The operation was aborted.', 'AbortError');
        }
        throw new Error(`unexpected fetch: ${url}`);
    };
    try {
        const adapter = createGitHubCopilotAdapter();
        await assert.rejects(() => adapter.login({
            dataRoot: '/tmp',
            signal: ctrl.signal,
            prompt: async () => { throw new Error('no prompt'); },
            notify: () => {},
        }));
        assert.equal(accessCalls, 1, 'aborted poll throws immediately without retry/sleep');
    } finally {
        globalThis.fetch = realFetch;
        setOAuthCredentialStore(undefined);
    }
});

test('githubCopilot selfcheck: refresh logout during write-back never resurrects credential', async () => {
    const realFetch = globalThis.fetch;
    let wrote = false;
    const cred = { type: 'oauth', access: 'stale-token', refresh: 'gho_test', expires: Date.now() + 3600_000, extra: { proxyEp: 'https://api.individual.githubcopilot.com' } };
    const store = {
        read: async () => cred,
        modify: async (_k, fn) => { const next = await fn(undefined); if (next !== undefined) wrote = true; return next; },
        delete: async () => {},
    };
    globalThis.fetch = async () => new Response(JSON.stringify({ token: 'fresh-token;proxy-ep=proxy.fresh.githubcopilot.com', expires_at: Math.floor(Date.now() / 1000) + 3600 }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    try {
        const adapter = createGitHubCopilotAdapter({ credentialStore: store });
        await assert.rejects(
            () => adapter.refresh({ dataRoot: '/tmp' }, cred),
            (err) => err instanceof OAuthCredentialExpiredError,
        );
        assert.equal(wrote, false, 'logged-out Copilot account must not be written back');
    } finally {
        globalThis.fetch = realFetch;
        setOAuthCredentialStore(undefined);
    }
});

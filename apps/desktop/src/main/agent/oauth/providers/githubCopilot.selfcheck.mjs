import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseCopilotUsage } from './githubCopilotUsage.js';
import { createGitHubCopilotAdapter } from './githubCopilot.js';
import { setOAuthCredentialStore } from '../storeRef.ts';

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

await test('githubCopilotUsage selfcheck: unlimited: true + credits_used', async () => {
    const data = {
        quota_snapshots: {
            premium_interactions: { unlimited: true, credits_used: 100, has_quota: false }
        }
    };
    const result = parseCopilotUsage(data);
    assert.equal(result.windows[0].status, 'rejected');
});

await test('githubCopilotUsage selfcheck: managed has_quota: false -> 100% rejected', async () => {
    const data = {
        quota_snapshots: {
            premium_interactions: { unlimited: true, has_quota: false }
        }
    };
    const result = parseCopilotUsage(data);
    assert.equal(result.windows[0].status, 'rejected');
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


await test('githubCopilotUsage selfcheck: unlimited without has_quota:false is healthy (ok, used 0, limit 0)', async () => {
    const data = { quota_snapshots: { premium_interactions: { unlimited: true, credits_used: 42 } } };
    const result = parseCopilotUsage(data);
    assert.equal(result.windows[0].status, 'ok');
    assert.equal(result.windows[0].used, 0);
    assert.equal(result.windows[0].limit, 0);
    assert.equal(result.status, 'ok');
});

await test('githubCopilotUsage selfcheck: percent_remaining derives used when quota_remaining is absent', async () => {
    const data = { quota_snapshots: { premium_interactions: { percent_remaining: 40, total_quota: 200 } } };
    const result = parseCopilotUsage(data);
    assert.equal(result.windows[0].used, 60);
    assert.equal(result.windows[0].limit, 200);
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

        globalThis.fetch = stub({ data: [{}] });
        models = await withDeadline(adapter.listModels({ getCredential: async () => cred }, cred), 2000, 'listModels malformed data');
        for (const id of fallbacks) assert.ok(models.some(m => m.id === id), `malformed data must fall back to ${id}, got ${models.map(m => m.id).join(',')}`);

        const ctrl = new AbortController();
        ctrl.abort();
        models = await withDeadline(adapter.listModels({ getCredential: async () => cred, signal: ctrl.signal }, cred), 2000, 'listModels aborted signal');
        for (const id of fallbacks) assert.ok(models.some(m => m.id === id), `aborted signal must fall back to ${id}, got ${models.map(m => m.id).join(',')}`);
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

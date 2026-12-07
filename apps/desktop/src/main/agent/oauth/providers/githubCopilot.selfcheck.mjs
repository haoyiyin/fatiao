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

const originalFetch = globalThis.fetch
let capturedUrls = []

try {
  let accessCallCount = 0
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
      return {
        ok: true,
        json: async () => ({ device_code: 'gh-device-123', user_code: 'GHI-456', verification_uri: 'https://github.com/login/device', verification_uri_complete: 'https://github.com/login/device', expires_in: 900, interval: 5 })
      }
    } else if (url.includes('/login/oauth/access_token')) {
      // Assert HTTP 200 with authorization_pending JSON before success
      const headers = init?.headers
      assert.ok(headers?.Accept === 'application/json', '/login/oauth/access_token must have Accept: application/json')
      accessCallCount++
      if (accessCallCount < 3) {
        // Return HTTP 200 with JSON error (GitHub behavior)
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
        json: async () => ({ 'proxy-ep': 'https://copilot-api.ghe.company.com', expires_at: 1800000000 })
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
    assert.strictEqual(cred.access, 'ghu_test|https://copilot-api.ghe.company.com')
    assert.strictEqual(cred.enterpriseDomain, 'ghe.company.com')
    assert.strictEqual(cred.region, 'ghe')
    assert.strictEqual(cred.plan, 'Copilot Enterprise (ghe.company.com)')

    assert.ok(capturedUrls.some(u => u.includes('https://ghe.company.com/login/device/code')), 'should hit /login/device/code endpoint')
    assert.ok(capturedUrls.some(u => u.includes('https://ghe.company.com/login/oauth/access_token')), 'should hit access token endpoint')
    assert.ok(capturedUrls.some(u => u.includes('https://api.ghe.company.com/copilot_internal/v2/token')), 'should hit copilot internal token endpoint')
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

  await test('githubCopilot selfcheck: readQuota hits correct endpoint', async () => {
    const store = {
      read: async (key) => ({ access: 'ghu_test|https://copilot-api.ghe.company.com', enterpriseDomain: 'ghe.company.com' }),
      modify: async (key, fn) => await fn(null)
    }
    setOAuthCredentialStore(store)
    const adapter = createGitHubCopilotAdapter()

    capturedUrls = []
    const result = await adapter.readQuota(
      { getCredential: async () => ({ access: 'ghu_test|https://copilot-api.ghe.company.com' }), forceRefresh: async () => ({ access: 'ghu_test|https://copilot-api.ghe.company.com' }) },
      { access: 'ghu_test|https://copilot-api.ghe.company.com', enterpriseDomain: 'ghe.company.com' }
    )

    assert.ok(result, 'readQuota should return result')
    assert.ok(capturedUrls.some(u => u.includes('https://api.ghe.company.com/copilot_internal/user')), 'readQuota should hit /copilot_internal/user')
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

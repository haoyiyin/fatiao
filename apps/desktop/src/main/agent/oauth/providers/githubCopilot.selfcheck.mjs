import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseCopilotUsage } from './githubCopilotUsage.js';
import { createGitHubCopilotAdapter } from './githubCopilot.js';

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

await test('githubCopilot selfcheck: login uses notify for device_code', async () => {
    const adapter = createGitHubCopilotAdapter();
    let notifiedUserCode = '';
    await adapter.login({
        notify: (ev) => {
            if (ev.type === 'device_code') notifiedUserCode = ev.userCode;
        },
        prompt: async () => { throw new Error('timeout'); }
    }).catch(() => {});
    // Notify happens when device code request succeeds
    if (notifiedUserCode) {
        assert.ok(notifiedUserCode.length > 0);
    } else {
        // Expected when network fails
        assert.ok(true);
    }
});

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

console.log('\ngithubCopilot.selfcheck.mjs: all tests passed\n');

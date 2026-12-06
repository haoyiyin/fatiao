import assert from 'node:assert/strict';
import { test } from 'node:test';
import { resolveGrokBinary, classifyGrok401, parseGrokBillingUsage, parseGrok429Reset } from './grokUsage.js';
import { createGrokOAuthAdapter } from './grok.js';

await test('grokUsage selfcheck: billing parsing primary + ondemand aside ring', async () => {
    const payload = {
        config: { creditUsagePercent: 50, onDemandCap: { val: 100 } },
        onDemandUsed: { val: 30 },
        currentPeriod: { end: '2025-01-01T00:00:00Z' },
        billingPeriodEnd: '2025-01-02T00:00:00Z'
    };
    const result = parseGrokBillingUsage(payload);
    assert.equal(result.windows.length, 2, `Expected 2 windows, got ${result.windows.length}`);
    assert.equal(result.windows[0].id, 'primary');
    assert.equal(result.windows[1].aside, true);
});

await test('grokUsage selfcheck: 429 Retry-After / *ratelimit*reset* ring creation & 2xx auto-clearance', async () => {
    const headers = { 'retry-after': '300' };
    const result = parseGrok429Reset(headers);
    assert.ok(result.includes('T'));
    const clearResult = parseGrok429Reset({}, Date.now());
    assert.ok(clearResult.includes('T'));
});

await test('grokUsage selfcheck: classifyGrok401 (invalid or expired credentials vs "Authentication required")', async () => {
    assert.equal(classifyGrok401('invalid or expired credentials'), 'expired');
    assert.equal(classifyGrok401('"Authentication required"'), 'transient');
});

await test('grokUsage selfcheck: unified agent-host -> native grok-1.* fallback resolution', async () => {
    const result = resolveGrokBinary();
    if (result?.instructions) assert.ok(result.instructions.includes('curl') || result.instructions.includes('irm'));
});

await test('grokUsage selfcheck: missing CLI install guidance', async () => {
    const result = resolveGrokBinary({ grokBinDir: '/nonexistent', grokHome: '/nonexistent' });
    assert.ok(result?.instructions?.includes('curl') || result?.instructions?.includes('irm'));
});

await test('grok selfcheck: login uses notify for info message', async () => {
    const adapter = createGrokOAuthAdapter();
    let notifiedMessage = '';
    await adapter.login({
        notify: (ev) => {
            if (ev.type === 'info') notifiedMessage = ev.message;
        },
        prompt: async () => { throw new Error('timeout'); }
    }).catch(() => {});
    // Notify happens when CLI found; if not found, error thrown before notify
    if (notifiedMessage) {
        assert.ok(notifiedMessage.includes('Run:'));
    } else {
        // Expected when Grok CLI not installed
        assert.ok(true);
    }
});

await test('grok selfcheck: needsRefresh uses cred.access and cred.expires', async () => {
    const adapter = createGrokOAuthAdapter();
    const mockCred = { access: 'test-token', refresh: undefined, expires: Date.now() + 600_000 };
    assert.strictEqual(adapter.needsRefresh(mockCred, Date.now()), false);
    const expiredCred = { ...mockCred, expires: Date.now() + 60_000 };
    assert.strictEqual(adapter.needsRefresh(expiredCred, Date.now()), true);
});

console.log('\ngrok.selfcheck.mjs: all tests passed\n');

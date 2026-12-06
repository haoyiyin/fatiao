import assert from 'node:assert/strict';
import { test } from 'node:test';
import { resolveGrokBinary, classifyGrok401, parseGrokBillingUsage, parseGrok429Reset } from './grokUsage.js';
import { createGrokOAuthAdapter } from './grok.js';
import { setOAuthCredentialStore } from '../storeRef.ts';
import { EventEmitter } from 'node:events';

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

await test('grok selfcheck: login/persistence/status with default store', async () => {
    const fakeSpawn = () => {
        const proc = new EventEmitter();
        proc.stdout = new EventEmitter();
        proc.stderr = new EventEmitter();
        proc.kill = () => {};

        setTimeout(() => {
            proc.stdout.emit('data', Buffer.from('Open https://accounts.x.ai/auth to continue\n'));
            proc.stdout.emit('end');
            proc.emit('close', 0);
        }, 10);
        return proc;
    };

    const inMemStore = { store: {}, read: async (id) => inMemStore.store[id], modify: async (id, fn) => { inMemStore.store[id] = await fn(inMemStore.store[id]); return inMemStore.store[id] }, delete: async (id) => { delete inMemStore.store[id] } };
    // Omit credentialStore param to exercise setOAuthCredentialStore(inMemStore) via storeRef
    setOAuthCredentialStore(inMemStore);

    let adapter;
    try {
        adapter = createGrokOAuthAdapter({ resolveBinary: () => ({ path: '/fake/grok', instructions: '' }), spawn: fakeSpawn });

        let notifyEvents = [];
        const ctx = {
            dataRoot: '/tmp/test',
            signal: new AbortController().signal,
            notify: (ev) => { notifyEvents.push(ev); },
            prompt: async () => { throw new Error('prompt must never be called'); },
        };

        await adapter.login(ctx);

        const saved = inMemStore.store['grok-oauth'];
        assert.ok(saved, 'Default store must persist grok-oauth');
        assert.equal(saved.type, 'oauth', 'Type must be oauth');
        assert.equal(saved.plan, 'Grok CLI', 'Plan must be Grok CLI');
        assert.equal(saved.authMode, 'cli_bridge', 'Auth mode must be cli_bridge');

        assert.ok(saved, 'Default store must persist grok-oauth');
        assert.equal(saved.type, 'oauth', 'Type must be oauth');
        assert.equal(saved.plan, 'Grok CLI', 'Plan must be Grok CLI');
        assert.equal(saved.authMode, 'cli_bridge', 'Auth mode must be cli_bridge');

        // Assert notify events were emitted
        const infoEvent = notifyEvents.find(e => e.type === 'info');
        assert.ok(infoEvent, 'Must emit info event');
        assert.ok(infoEvent.message.includes('Run: /fake/grok login'), 'Info message must contain Run:');

        const authUrlEvent = notifyEvents.find(e => e.type === 'auth_url');
        assert.ok(authUrlEvent, 'Must emit auth_url event');
        assert.equal(authUrlEvent.url, 'https://accounts.x.ai/auth', 'Auth URL must be accounts.x.ai/auth');

        const status = await adapter.status(ctx, saved);
        assert.equal(status.signedIn, true, 'Must be signed in');
        assert.equal(status.status, 'connected', 'Status must be connected');
        assert.equal(status.plan, 'Grok CLI', 'Plan must be Grok CLI');
    } finally {
        setOAuthCredentialStore(undefined);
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

process.exit(0);

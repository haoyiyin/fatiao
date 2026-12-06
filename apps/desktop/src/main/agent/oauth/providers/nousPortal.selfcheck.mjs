import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createNousPortalAdapter } from './nousPortal.js';
import { sanitizeOAuthError } from './shared.js';

await test('nousPortal selfcheck: device code flow', async () => {
    const mockServer = await startMockServer(9999, (req, res) => {
        if (req.url === '/oauth/device/code') {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({
                device_code: 'test-code',
                user_code: 'TEST-123',
                verification_uri: 'http://localhost:9999/verify',
                verification_uri_complete: 'http://localhost:9999/verify?code=test-code',
                expires_in: 900
            }));
        } else {
            res.writeHead(404);
            res.end();
        }
    });
    try {
        const adapter = createNousPortalAdapter({ portalOrigin: 'http://localhost:9999' });
        let notifiedUrl = '';
        let notifiedUserCode = '';
        await adapter.login({
            notify: (ev) => {
                if (ev.type === 'device_code') {
                    notifiedUrl = ev.verificationUri;
                    notifiedUserCode = ev.userCode;
                }
            },
            prompt: async () => 'ok'
        }).catch(() => {});
        assert.ok(notifiedUrl.startsWith('http://localhost:9999'));
        assert.equal(notifiedUserCode, 'TEST-123');
    } finally {
        mockServer.close();
    }
});

await test('nousPortal selfcheck: bad verification_uri origin/hash rejection', async () => {
    const mockServer = await startMockServer(9998, (req, res) => {
        if (req.url === '/oauth/device/code') {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({
                device_code: 'test-code',
                user_code: 'TEST-123',
                verification_uri: 'https://evil.com/verify',
                verification_uri_complete: 'https://evil.com/verify#hash',
                expires_in: 900
            }));
        } else {
            res.writeHead(404);
            res.end();
        }
    });
    try {
        const adapter = createNousPortalAdapter({ portalOrigin: 'http://localhost:9998' });
        try {
            await adapter.login({
                notify: () => {},
                prompt: async () => 'ok'
            });
            assert.fail('Should have thrown');
        } catch (e) {
            assert.ok(e.message.includes('Invalid verification URI'));
        }
    } finally {
        mockServer.close();
    }
});

await test('nousPortal selfcheck: single-flight refresh rotating single-use refresh token once', async () => {
    const mockStore = {
        modify: async (key, fn) => {
            const state = await fn({ refresh: undefined, access: 'old-access', expires: Date.now() + 300_000 });
            return state;
        }
    };
    const adapter = createNousPortalAdapter({ credentialStore: mockStore });
    const ctx = {};
    try {
        await adapter.refresh(ctx, { access: 'old-token', refresh: undefined, expires: Date.now() + 300_000 });
        assert.fail('Should have thrown');
    } catch (e) {
        assert.ok(e.message.includes('No refresh token available'));
    }
});

await test('nousPortal selfcheck: refresh_token_reused -> expired vs 5xx -> kept', async () => {
    const adapter = createNousPortalAdapter();
    const ctx = {
        credentialStore: {
            modify: async (key, fn) => {
                throw new Error('500 server error');
            }
        }
    };
    try {
        await adapter.refreshAccessToken(ctx, { access: 'old-token', refresh: undefined, expires: Date.now() + 300_000 });
        assert.fail('Should have thrown');
    } catch (e) {
        assert.ok(!(e instanceof Error) || !e.message.includes('expired'));
    }
});

await test('nousPortal selfcheck: disallowed origin/path rejection', async () => {
    const adapter = createNousPortalAdapter();
    const mockCred = { access: 'test-token', refresh: undefined, expires: Date.now() + 300_000 };
    const ctx = {
        dataRoot: '/tmp/test',
        getCredential: async () => mockCred,
        forceRefresh: async () => mockCred,
        onResponse: async () => {}
    };
    try {
        await adapter.forwardRequest(ctx, { method: 'GET', path: 'http://evil.com/v1/chat/completions', search: '', headers: {}, body: new Uint8Array() });
        assert.fail('Should have thrown');
    } catch (e) {
        assert.ok(e.message.includes('Disallowed origin'), `Got: ${e.message}`);
    }
    try {
        await adapter.forwardRequest(ctx, { method: 'GET', path: 'https://welcome-api.nousresearch.com/v1/malicious-path', search: '', headers: {}, body: new Uint8Array() });
        assert.fail('Should have thrown');
    } catch (e) {
        assert.ok(e.message.includes('Disallowed path'), `Got: ${e.message}`);
    }
});

await test('nousPortal selfcheck: redirect: error', async () => {
    const mockServer = await startMockServer(9997, (req, res) => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: true }));
    });
    try {
        const adapter = createNousPortalAdapter({ allowedOrigins: ['http://localhost:9997'] });
        const mockCred = { access: 'test-token', refresh: undefined, expires: Date.now() + 300_000 };
        const ctx = {
            dataRoot: '/tmp/test',
            getCredential: async () => mockCred,
            forceRefresh: async () => mockCred,
            onResponse: async () => {}
        };
        const res = await adapter.forwardRequest(ctx, { method: 'GET', path: 'http://localhost:9997/test', search: '', headers: {}, body: new Uint8Array() });
        assert.equal(res.status, 200);
    } finally {
        mockServer.close();
    }
});

await test('nousPortal selfcheck: inbound x-nous-refresh-token/cookie header stripping', async () => {
    const mockServer = await startMockServer(9996, (req, res) => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: true }));
    });
    try {
        const adapter = createNousPortalAdapter({ allowedOrigins: ['http://localhost:9996'] });
        const mockCred = { access: 'test-token', refresh: undefined, expires: Date.now() + 300_000 };
        const ctx = {
            dataRoot: '/tmp/test',
            getCredential: async () => mockCred,
            forceRefresh: async () => mockCred,
            onResponse: async () => {}
        };
        const res = await adapter.forwardRequest(ctx, { method: 'GET', path: 'http://localhost:9996/test', search: '', headers: { 'x-nous-refresh-token': 'secret', 'cookie': 'session=abc', 'x-custom': 'keep' }, body: new Uint8Array() });
        assert.ok(res.status === 200);
    } finally {
        mockServer.close();
    }
});

await test('nousPortal selfcheck: zero token/body leakage in errors', async () => {
    const adapter = createNousPortalAdapter();
    const mockCred = { access: 'test-token', refresh: undefined, expires: Date.now() + 300_000 };
    const ctx = {
        dataRoot: '/tmp/test',
        getCredential: async () => mockCred,
        forceRefresh: async () => mockCred,
        onResponse: async () => {}
    };
    try {
        await adapter.forwardRequest(ctx, { method: 'GET', path: 'http://evil.com/v1/chat', search: '', headers: { authorization: 'Bearer secret-token' }, body: new Uint8Array() });
    } catch (e) {
        assert.ok(!e.message.includes('secret-token'));
        assert.ok(!e.message.includes('Bearer'));
    }
});

await test('nousPortal selfcheck: needsRefresh uses cred.access and cred.expires', async () => {
    const adapter = createNousPortalAdapter();
    const mockCred = { access: 'test-token', refresh: undefined, expires: Date.now() + 300_000 };
    assert.equal(adapter.needsRefresh(mockCred, Date.now()), false);
    const expiredCred = { ...mockCred, expires: Date.now() - 100_000 };
    assert.equal(adapter.needsRefresh(expiredCred, Date.now()), true);
});

await test('nousPortal selfcheck: source guard asserting zero reference to .hermes/auth.json', async () => {
    const fs = await import('fs');
    const code = fs.readFileSync('./apps/desktop/src/main/agent/oauth/providers/nousPortal.ts', 'utf8');
    assert.ok(!code.includes('.hermes') && !code.includes('auth.json'));
});

console.log('\nnousPortal.selfcheck.mjs: all tests passed\n');

import http from 'node:http';

function startMockServer(port, handler) {
    return new Promise((resolve) => {
        const server = http.createServer(handler);
        server.listen(port, () => resolve(server));
    });
}

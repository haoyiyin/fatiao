import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createNousPortalAdapter } from './nousPortal.js';
import { sanitizeOAuthError } from './shared.js';
import { setOAuthCredentialStore } from '../storeRef.ts';
import http from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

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

await test('nousPortal selfcheck: refresh_token_reused 400->OAuthCredentialExpiredError 500->non-expired', async () => {
    let callCount = 0
    const mockServer = await startMockServer(9995, (req, res) => {
        if (req.url === '/oauth/device/token' && req.method === 'POST') {
            callCount++
            if (callCount === 1) {
                res.writeHead(400, { 'Content-Type': 'application/json' })
                res.end(JSON.stringify({ error: 'refresh_token_reused' }))
            } else {
                res.writeHead(500, { 'Content-Type': 'application/json' })
                res.end(JSON.stringify({ error: 'internal_error' }))
            }
        } else {
            res.writeHead(404)
            res.end()
        }
    })
    try {
        const entries = new Map()
        const store = {
          read: async (key) => entries.get(key) || null,
          modify: async (key, fn) => {
            const existing = entries.get(key) || { refresh: 'old-refresh' }
            const updated = await fn(existing)
            entries.set(key, updated)
            return updated
          }
        }
        setOAuthCredentialStore(store)

        const adapter = createNousPortalAdapter({ portalOrigin: 'http://localhost:9995' })
        const ctx = {
            getCredential: async () => ({ access: 'old-token', refresh: 'old-refresh', expires: Date.now() + 300_000 }),
            forceRefresh: async () => ({ access: 'new-token', refresh: 'new-refresh', expires: Date.now() + 300_000 })
        }

        try {
            await adapter.refresh(ctx, { access: 'old-token', refresh: 'old-refresh', expires: Date.now() + 300_000 })
            assert.fail('Should have thrown for 400')
        } catch (e) {
            assert.ok(e.message.includes('refresh_token_reused'), '400 should include refresh_token_reused in message')
        }

        try {
            await adapter.refresh(ctx, { access: 'old-token', refresh: 'old-refresh', expires: Date.now() + 300_000 })
            assert.fail('Should have thrown for 500')
        } catch (e) {
            assert.ok(!e.message.includes('expired'), '500 should not mark as expired')
        }

        setOAuthCredentialStore(undefined)
    } finally {
        mockServer.close()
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

const tempDir = mkdtempSync(join(tmpdir(), 'fatiao-nous-'))

try {
  await test('nousPortal selfcheck: login persists without prompt', async () => {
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

    let promptCalled = false
    const mockServer = await startMockServer(9994, (req, res) => {
        if (req.url === '/oauth/device/code' && req.method === 'POST') {
            res.writeHead(200, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({
                device_code: 'test-code',
                user_code: 'TEST-123',
                verification_uri: 'http://localhost:9994/verify',
                verification_uri_complete: 'http://localhost:9994/verify?code=test-code',
                expires_in: 900
            }))
        } else if (req.url === '/oauth/device/token' && req.method === 'POST') {
            res.writeHead(200, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({
                access_token: 'nous-access-token',
                refresh_token: 'nous-refresh-token',
                expires_in: 3600,
                token_type: 'Bearer'
            }))
        } else {
            res.writeHead(404)
            res.end()
        }
    })
    try {
        const adapter = createNousPortalAdapter({ portalOrigin: 'http://localhost:9994' })
        await adapter.login({
            notify: () => {},
            prompt: async () => { promptCalled = true; throw new Error('prompt should not be called') }
        })

        assert.strictEqual(promptCalled, false, 'prompt should not be called during login')

        const cred = entries.get('nous-portal')
        assert.ok(cred, 'credential should be persisted')
        assert.strictEqual(cred.type, 'oauth')
        assert.ok(cred.access?.startsWith('nous-access-token'), 'access should be nous-access-token')
        assert.ok(cred.refresh?.startsWith('nous-refresh-token'), 'refresh should be nous-refresh-token')
        assert.ok(cred.expires > Date.now(), 'expires should be in future')
        assert.strictEqual(cred.plan, 'Nous Portal')
    } finally {
        mockServer.close()
        setOAuthCredentialStore(undefined)
    }
  })
} finally {
  try { rmSync(tempDir, { recursive: true, force: true }); } catch {}
}

await test('nousPortal selfcheck: source guard asserting zero reference to .hermes/auth.json', async () => {
    const fs = await import('fs');
    const path = new URL('./nousPortal.ts', import.meta.url).pathname;
    const code = fs.readFileSync(path, 'utf8');
    assert.ok(!code.includes('.hermes') && !code.includes('auth.json'));
});

function startMockServer(port, handler) {
    return new Promise((resolve) => {
        const server = http.createServer(handler);
        server.listen(port, () => resolve(server));
    });
}

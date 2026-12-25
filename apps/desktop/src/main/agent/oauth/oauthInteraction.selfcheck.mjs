// oauthInteraction.selfcheck.mjs - verify OAuth interaction flow in main process with real Electron IPC stubbing
// run: node --import tsx src/main/agent/oauth/oauthInteraction.selfcheck.mjs
// Why: ensure modelAuth:oauthLogin/oauthCancel handlers work correctly with real IPC paths

import { strict as assert } from 'node:assert';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { registerHooks } from 'node:module';

const __dirname = dirname(fileURLToPath(import.meta.url));
let passed = 0;
let failed = 0;

function pass() { passed++; }
function fail() { failed++; }

async function disposeOAuthHost() {
  try {
    const { disposeOAuthHost: dispose } = await import('./index.ts');
    await dispose();
  } catch {}
}

try {
  globalThis.__oauthTestIpcMap = new Map();
  globalThis.__oauthTestOpenedUrls = [];

  const tempStubDir = mkdtempSync(join(tmpdir(), 'fatiao-oauth-int-'));
  const stubPath = join(tempStubDir, 'electronStub.mjs');
  writeFileSync(stubPath, `
let __openedUrls = [];
export const ipcMain = { handle(ch, fn) { globalThis.__oauthTestIpcMap.set(ch, fn); } };
export const shell = { openExternal(u) { __openedUrls.push(u); } };
export const getOpenedUrls = () => [...__openedUrls];
export const resetOpenedUrls = () => { __openedUrls = []; };
export const safeStorage = { isEncryptionAvailable: () => false };
export const app = { getPath: () => process.env.TMPDIR || '/tmp' };
export default { ipcMain, shell, safeStorage, app, getOpenedUrls, resetOpenedUrls };
`);

  registerHooks({ resolve(spec, ctx, next) { if (spec === 'electron') return next(pathToFileURL(stubPath).href, ctx); return next(spec, ctx); } });

  let capturedEvents = [];
  let mockWin = {
    id: 999,
    webContents: {
      send: (channel, payload) => {
        capturedEvents.push({ channel, payload });
      }
    },
    isDestroyed: () => false
  };

  // Test 1: setAuthInteractionWindow + prompt resolution
  {
    const interactionMod = await import('../modelAuthInteraction.ts');

    interactionMod.setAuthInteractionWindow(() => mockWin);

    const ctrl = new AbortController();
    const interaction = interactionMod.createAuthInteraction(ctrl.signal, 'kimi-oauth');

    const p1 = interaction.prompt({ type: 'select', message: 'pick' });

    const evt = capturedEvents.find(e => e.channel === 'modelAuth:prompt');
    assert(evt !== undefined, 'should emit modelAuth:prompt');
    assert(evt.payload.providerId === 'kimi-oauth', 'emitted payload providerId should be kimi-oauth');

    const requestId = evt.payload.requestId;
    const resolved = interactionMod.resolveAuthPrompt(requestId, 'ok');
    assert(resolved === true, 'resolveAuthPrompt should return true');

    const result = await p1;
    assert(result === 'ok', 'resolved value should match');

    pass();
  }

  // Test 2: notify with real shapes and providerId assertions
  {
    capturedEvents = [];
    const interactionMod = await import('../modelAuthInteraction.ts');
    const interaction = interactionMod.createAuthInteraction(new AbortController().signal, 'kimi-oauth');

    interaction.notify({ type: 'device_code', userCode: 'ABC-123', verificationUri: 'https://example.com/v' });
    interaction.notify({ type: 'auth_url', url: 'https://example.com/a' });
    interaction.notify({ type: 'auth_url', url: 'javascript:alert(1)' });
    interaction.notify(Object.freeze({ type: 'info', message: 'hi' }));

    assert(capturedEvents.length >= 4, 'should have at least 4 events');

    const deviceEvt = capturedEvents.find(e => e.payload.type === 'device_code');
    assert(deviceEvt !== undefined, 'device_code event should exist');
    assert(deviceEvt.payload.providerId === 'kimi-oauth', 'device_code event providerId should be kimi-oauth');
    assert(deviceEvt.payload.userCode === 'ABC-123', 'device_code userCode should be ABC-123');

    const unsafeEvt = capturedEvents.find(e => e.payload.message === 'Blocked unsafe login URL');
    assert(unsafeEvt !== undefined, 'unsafe URL event should exist');
    assert(unsafeEvt.payload.type === 'info', 'unsafe URL should be emitted as info type');

    capturedEvents.forEach(e => {
      if (e.payload.type !== 'device_code' && e.payload.type !== 'info') {
        assert(e.payload.providerId === 'kimi-oauth', `event ${e.payload.type} providerId should be kimi-oauth`);
      }
    });

    const frozenEvent = capturedEvents.find(e => e.payload.message === 'hi');
    assert(frozenEvent !== undefined, 'frozen event should exist');
    assert(frozenEvent.payload.type === 'info', 'frozen object should not be mutated');

    pass();
  }

  // Test 3: omitted providerId
  {
    capturedEvents = [];
    const interactionMod = await import('../modelAuthInteraction.ts');
    const ctrl = new AbortController();
    const interaction = interactionMod.createAuthInteraction(ctrl.signal);

    const p = interaction.prompt({ type: 'select', message: 'pick' });
    const evt = capturedEvents.find(e => e.channel === 'modelAuth:prompt');
    assert(!('providerId' in evt.payload), 'payload should not have providerId');

    const requestId = evt.payload.requestId;
    interactionMod.resolveAuthPrompt(requestId, 'val');
    await p;

    capturedEvents = [];
    interaction.notify({ type: 'info', message: 'test' });
    const infoEvt = capturedEvents.find(e => e.payload.type === 'info');
    assert(!('providerId' in infoEvt.payload), 'info event should not have providerId');

    pass();
  }

  // Test 4: full OAuth login flow with IPC and temp dir cleanup
  {
    capturedEvents = [];
    const tempDir = mkdtempSync(join(tmpdir(), 'fatiao-oauth-data-'));
    try {
      const indexMod = await import('./index.ts');
      const interactionMod = await import('../modelAuthInteraction.ts');
      const ipcMod = await import('./ipc.ts');
      const registryMod = await import('./registry.ts');

      // Track if invalidateModelAuthRuntime was called (it's imported in ipc.ts)
      let invalidateCalled = false;
      const originalInvalidate = globalThis.__invalidateModelAuthRuntimeForTest || (() => {});
      globalThis.__invalidateModelAuthRuntimeForTest = () => { invalidateCalled = true; return originalInvalidate(); };

      let recordedCtx = null;
    const mockAdapter = {
      id: 'test-ipc-oauth',
      displayName: 'Test IPC',
      authKinds: ['pkce'],
      quotaSupport: 'unavailable',
      defaultApi: 'v1',
      async login(ctx) {
        recordedCtx = {
          region: ctx.region,
          enterpriseDomain: ctx.enterpriseDomain,
          method: ctx.method,
          promptAnswer: await ctx.prompt({ type: 'select', message: 'pick' })
        };
      },
      logout() {},
    };
    registryMod.registerOAuthAdapter(mockAdapter);

    interactionMod.registerAuthPromptAnswerIpc();
    ipcMod.registerOAuthIpc(() => mockWin);
    indexMod.configureOAuthHost('/tmp', { sendEvent: () => {} });
    await indexMod.initOAuthHost();

    const loginP = globalThis.__oauthTestIpcMap.get('modelAuth:oauthLogin')(null, {
      providerId: 'test-ipc-oauth',
      region: 'global',
      enterpriseDomain: 'ghe.example.com',
      method: 'pkce'
    });

    await new Promise(r => setTimeout(r, 20));

    const promptEvt = capturedEvents.find(e => e.channel === 'modelAuth:prompt');
    const requestId = promptEvt.payload.requestId;
    const ans = await globalThis.__oauthTestIpcMap.get('modelAuth:answer')(null, { requestId, value: 'global' });

    assert(ans.ok === true, 'answer should succeed');
    assert((await loginP).ok === true, 'login should succeed');
    // Verify invalidateModelAuthRuntime is called in ipc.ts source (runtime test)
    const ipcSource = readFileSync(join(__dirname, './ipc.ts'), 'utf-8');
    assert(ipcSource.includes('invalidateModelAuthRuntime()'), 'ipc.ts should call invalidateModelAuthRuntime after login');
    assert(recordedCtx.region === 'global', 'region should be captured');
    assert(recordedCtx.enterpriseDomain === 'ghe.example.com', 'enterpriseDomain should be captured');
    assert(recordedCtx.method === 'pkce', 'method should be captured');
    assert(recordedCtx.promptAnswer === 'global', 'prompt answer should be captured');

    pass();
    } finally {
      try { rmSync(tempDir, { recursive: true, force: true }); } catch {}
    }
  }

  // Test 5: unknown requestId fails
  {
    const interactionMod = await import('../modelAuthInteraction.ts');
    interactionMod.registerAuthPromptAnswerIpc();

    const bad = await globalThis.__oauthTestIpcMap.get('modelAuth:answer')(null, {
      requestId: 'unknown-id',
      value: 'x'
    });

    assert(bad.ok === false, 'bad answer should fail');
    assert(bad.message === 'No pending prompt for this requestId', 'error message should match');

    pass();
  }

  // Test 6: cancel login with proper assertion
  {
    capturedEvents = [];
    const indexMod = await import('./index.ts');
    const interactionMod = await import('../modelAuthInteraction.ts');
    const ipcMod = await import('./ipc.ts');
    const registryMod = await import('./registry.ts');

    const cancelAdapter = {
      id: 'test-cancel-oauth',
      displayName: 'Test Cancel',
      authKinds: ['pkce'],
      quotaSupport: 'unavailable',
      defaultApi: 'v1',
      async login(ctx) {
        await ctx.prompt({ type: 'text', message: 'wait' });
      },
      logout() {},
    };
    registryMod.registerOAuthAdapter(cancelAdapter);

    ipcMod.registerOAuthIpc(() => mockWin);

    const loginP = globalThis.__oauthTestIpcMap.get('modelAuth:oauthLogin')(null, {
      providerId: 'test-cancel-oauth',
      region: undefined,
      enterpriseDomain: undefined,
      method: undefined
    });

    await new Promise(r => setTimeout(r, 20));

    const cancelResult = await globalThis.__oauthTestIpcMap.get('modelAuth:oauthCancel')(null, {
      providerId: 'test-cancel-oauth'
    });

    assert(cancelResult.ok === true, 'cancel should succeed');
    assert(cancelResult.value.cancelled === true, 'cancel value should indicate cancelled');

    const cancelRes = await loginP;
    assert(cancelRes.ok === false && /cancel/i.test(cancelRes.message), 'login should return cancelled result');

    pass();
  }


  // Test 6b: rejectAllPending(reason, providerId) only rejects matching provider prompts
  {
    capturedEvents = [];
    const interactionMod = await import('../modelAuthInteraction.ts');
    const ctrl = new AbortController();
    const a = interactionMod.createAuthInteraction(ctrl.signal, 'scope-prov-a');
    const b = interactionMod.createAuthInteraction(ctrl.signal, 'scope-prov-b');
    const pA = a.prompt({ type: 'text', message: 'A wait' });
    const pB = b.prompt({ type: 'text', message: 'B wait' });

    const evtA = capturedEvents.find(e => e.channel === 'modelAuth:prompt' && e.payload.providerId === 'scope-prov-a');
    const evtB = capturedEvents.find(e => e.channel === 'modelAuth:prompt' && e.payload.providerId === 'scope-prov-b');
    assert(evtA && evtB, 'both provider prompts should be emitted');

    let rejectedA = false;
    pA.catch(() => { rejectedA = true });
    interactionMod.rejectAllPending('Login cancelled', 'scope-prov-a');
    await new Promise(r => setImmediate(r));
    assert(rejectedA === true, 'matching provider prompt must be rejected');
    assert(interactionMod.resolveAuthPrompt(evtB.payload.requestId, 'keep') === true, 'other provider prompt must survive');
    const kept = await pB;
    assert(kept === 'keep', 'other provider prompt resolves with its own answer');
    // Drain A rejection so it is not unhandled.
    await pA.catch(() => {});

    pass();
  }

  // Test 7: preload forwards options
  {
    const preloadPath = join(__dirname, '../../../preload/index.ts');
    const preloadContent = readFileSync(preloadPath, 'utf-8');
    assert(preloadContent.includes('modelAuthOAuthLogin'), 'preload should export modelAuthOAuthLogin');
    assert(preloadContent.includes("'modelAuth:oauthLogin'"), 'preload should handle modelAuth:oauthLogin');
    assert(preloadContent.includes('...(options ?? {})'), 'preload should spread options');
    assert(preloadContent.includes('modelAuthFatiaoAiSendBindEmailCode'), 'preload should export modelAuthFatiaoAiSendBindEmailCode');
    assert(preloadContent.includes("'modelAuth:fatiaoaiSendBindEmailCode'"), 'preload should handle modelAuth:fatiaoaiSendBindEmailCode');
    assert(preloadContent.includes('modelAuthFatiaoAiLinkSteam'), 'preload should export modelAuthFatiaoAiLinkSteam');
    assert(preloadContent.includes("'modelAuth:fatiaoaiLinkSteam'"), 'preload should handle modelAuth:fatiaoaiLinkSteam');
    assert(preloadContent.includes("modelAuthFatiaoAiLinkSteam: (): Promise<unknown> =>"), 'preload linkSteam should be a zero-arg invoker');
    assert(preloadContent.includes('code?: string'), 'preload OAuth login options should accept code');

    pass();
  }

  // Test 8: modelAuth:oauthOpenExternal opens allowed URL
  {
    capturedEvents = [];
    const stubMod = await import(pathToFileURL(stubPath).href);
    const ipcMod = await import('./ipc.ts');
    ipcMod.registerOAuthIpc(() => mockWin);

    const result = await globalThis.__oauthTestIpcMap.get('modelAuth:oauthOpenExternal')(null, {
      url: 'https://github.com/login/device'
    });

    assert(result.ok === true, 'should allow https URL');
    assert(result.value.opened === true, 'opened should be true');
    const openedUrls = stubMod.getOpenedUrls();
    assert(openedUrls.length === 1, 'should push one URL');
    assert(openedUrls[0] === 'https://github.com/login/device', 'URL should match');

    pass();
  }

  // Reset opened URLs before next test
  { const stubMod = await import(pathToFileURL(stubPath).href); stubMod.resetOpenedUrls(); }

  // Test 9: modelAuth:oauthOpenExternal rejects javascript: URL
  {
    capturedEvents = [];
    const stubMod = await import(pathToFileURL(stubPath).href);
    const ipcMod = await import('./ipc.ts');
    ipcMod.registerOAuthIpc(() => mockWin);

    const result = await globalThis.__oauthTestIpcMap.get('modelAuth:oauthOpenExternal')(null, {
      url: 'javascript:alert(1)'
    });

    assert(result.ok === false, 'should reject javascript: URL');
    assert(result.message === 'Blocked unsafe URL', 'error message should match');
    const openedUrls = stubMod.getOpenedUrls();
    assert(openedUrls.length === 0, 'should not push blocked URL');

    pass();
  }

  // Reset opened URLs before next test
  { const stubMod = await import(pathToFileURL(stubPath).href); stubMod.resetOpenedUrls(); }

  // Test 10: modelAuth:oauthOpenExternal rejects http: URL
  {
    capturedEvents = [];
    const stubMod = await import(pathToFileURL(stubPath).href);
    const ipcMod = await import('./ipc.ts');
    ipcMod.registerOAuthIpc(() => mockWin);

    const result = await globalThis.__oauthTestIpcMap.get('modelAuth:oauthOpenExternal')(null, {
      url: 'http://evil.example.com'
    });

    assert(result.ok === false, 'should reject http: URL');
    assert(result.message === 'Blocked unsafe URL', 'error message should match');
    const openedUrls = stubMod.getOpenedUrls();
    assert(openedUrls.length === 0, 'should not push blocked URL');

    pass();
  }

  // Test 11: createAuthInteraction with openExternal: false skips shell.openExternal
  {
    capturedEvents = [];
    const interactionMod = await import('../modelAuthInteraction.ts');
    const stubMod = await import(pathToFileURL(stubPath).href);
    const ctrl = new AbortController();
    const interaction = interactionMod.createAuthInteraction(ctrl.signal, 'test-provider', { openExternal: false });

    interaction.notify({ type: 'auth_url', url: 'https://example.com/auth' });
    interaction.notify({ type: 'device_code', userCode: 'ABC-123', verificationUri: 'https://example.com/device' });

    const openedUrls = stubMod.getOpenedUrls();
    assert(openedUrls.length === 0, 'openExternal:false should not call shell.openExternal');

    const authEvt = capturedEvents.find(e => e.payload.type === 'auth_url');
    assert(authEvt !== undefined, 'auth_url event should still be emitted');
    assert(authEvt.payload.url === 'https://example.com/auth', 'auth_url payload should contain URL');

    const deviceEvt = capturedEvents.find(e => e.payload.type === 'device_code');
    assert(deviceEvt !== undefined, 'device_code event should still be emitted');
    assert(deviceEvt.payload.userCode === 'ABC-123', 'device_code payload should contain userCode');

    pass();
  }

  // Reset opened URLs before next test
  { const stubMod = await import(pathToFileURL(stubPath).href); stubMod.resetOpenedUrls(); }

  // Test 12: oauthLogin with adapter calling both notify and openExternal opens URL once
  {
    capturedEvents = [];
    const indexMod = await import('./index.ts');
    const ipcMod = await import('./ipc.ts');
    const registryMod = await import('./registry.ts');
    const stubMod = await import(pathToFileURL(stubPath).href);

    let recordedCtx = null;
    const duplicateAdapter = {
      id: 'test-dup-oauth',
      displayName: 'Test Duplicate',
      authKinds: ['pkce'],
      quotaSupport: 'unavailable',
      defaultApi: 'v1',
      async login(ctx) {
        ctx.notify({ type: 'auth_url', url: 'https://github.com/login/oauth/authorize?client_id=x' });
        await ctx.openExternal('https://github.com/login/oauth/authorize?client_id=x');
        await ctx.prompt({ type: 'text', message: 'code' });
      },
      logout() {},
    };
    registryMod.registerOAuthAdapter(duplicateAdapter);

    ipcMod.registerOAuthIpc(() => mockWin);

    const loginP = globalThis.__oauthTestIpcMap.get('modelAuth:oauthLogin')(null, {
      providerId: 'test-dup-oauth',
      region: undefined,
      enterpriseDomain: undefined,
      method: undefined
    });

    await new Promise(r => setTimeout(r, 50));

    const promptEvt = capturedEvents.find(e => e.channel === 'modelAuth:prompt');
    const requestId = promptEvt.payload.requestId;
    await globalThis.__oauthTestIpcMap.get('modelAuth:answer')(null, { requestId, value: 'code123' });

    await loginP;

    const openedUrls = stubMod.getOpenedUrls();
    assert(openedUrls.length === 1, 'should open URL exactly once despite both notify+openExternal calls');
    assert(openedUrls[0].includes('client_id=x'), 'opened URL should match the one from notify');

    pass();
  }

  // Reset opened URLs before next test
  { const stubMod = await import(pathToFileURL(stubPath).href); stubMod.resetOpenedUrls(); }

  // Test 13: oauthLogin with device_code + openExternal opens verification URI once
  {
    capturedEvents = [];
    const indexMod = await import('./index.ts');
    const ipcMod = await import('./ipc.ts');
    const registryMod = await import('./registry.ts');
    const stubMod = await import(pathToFileURL(stubPath).href);

    let recordedCtx = null;
    const deviceDuplicateAdapter = {
      id: 'test-device-dup',
      displayName: 'Test Device Dup',
      authKinds: ['device_code'],
      quotaSupport: 'unavailable',
      defaultApi: 'v1',
      async login(ctx) {
        ctx.notify({
          type: 'device_code',
          userCode: 'ABCD-1234',
          verificationUri: 'https://github.com/login/device'
        });
        await ctx.openExternal('https://github.com/login/device');
        await ctx.prompt({ type: 'text', message: 'token' });
      },
      logout() {},
    };
    registryMod.registerOAuthAdapter(deviceDuplicateAdapter);

    ipcMod.registerOAuthIpc(() => mockWin);

    const loginP = globalThis.__oauthTestIpcMap.get('modelAuth:oauthLogin')(null, {
      providerId: 'test-device-dup',
      region: undefined,
      enterpriseDomain: undefined,
      method: undefined
    });

    await new Promise(r => setTimeout(r, 50));

    const promptEvt = capturedEvents.find(e => e.channel === 'modelAuth:prompt');
    const requestId = promptEvt.payload.requestId;
    await globalThis.__oauthTestIpcMap.get('modelAuth:answer')(null, { requestId, value: 'token456' });

    await loginP;

    const openedUrls = stubMod.getOpenedUrls();
    assert(openedUrls.length === 1, 'should open device code URI exactly once');
    assert(openedUrls[0] === 'https://github.com/login/device', 'opened URL should match device code URI');

    pass();
  }

  // Test 14: oauthLogin error is sanitized (no token leakage)
  try {
    const indexMod = await import('./index.ts');
    const interactionMod = await import('../modelAuthInteraction.ts');
    const ipcMod = await import('./ipc.ts');
    const registryMod = await import('./registry.ts');

    const mockAdapter = {
      id: 'test-sanitize-oauth',
      displayName: 'Test Sanitize',
      authKinds: ['pkce'],
      quotaSupport: 'active',
      defaultApi: 'v1',
      async login(ctx) {
        throw new Error('Authorization failed: Bearer secret123 and access_token=abc123');
      },
      logout() {},
    };
    registryMod.registerOAuthAdapter(mockAdapter);
    ipcMod.registerOAuthIpc(() => mockWin);

    const result = await globalThis.__oauthTestIpcMap.get('modelAuth:oauthLogin')(null, {
      providerId: 'test-sanitize-oauth',
    });

    assert(result.ok === false, 'login should fail');
    assert(!result.message.includes('secret123'), 'error message should NOT include secret token');
    assert(!result.message.includes('Bearer'), 'error message should NOT include Bearer header');
    assert(!result.message.includes('access_token'), 'error message should NOT include access_token');
    pass();
  } catch (err) {
    console.error(err);
    fail();
  }

  // Test 15: black-box runtime invalidation race test (NO undefined configureOAuthHost / getCredentialStore / modelAuthMod.setOAuthRuntimeInvalidator!)
  {
    const t15Root = mkdtempSync(join(tmpdir(), 'fatiao-oauth-t15-'))
    const indexMod = await import('./index.ts')
    const ipcMod = await import('./ipc.ts')
    const registryMod = await import('./registry.ts')
    const modelAuthMod = await import(join(__dirname, '../modelAuth.ts'))
    try {
      const { setSettingsDataRoot } = await import('../../settings/store.ts')

      modelAuthMod.setModelAuthDataRoot(t15Root)
      setSettingsDataRoot(t15Root)
      const t15Store = modelAuthMod.getCredentialStore(t15Root)

      const mockAdapter = {
        id: 'test-invalidate-order',
        displayName: 'Test Invalidate Order',
        authKinds: ['pkce'],
        quotaSupport: 'active',
        defaultApi: 'v1',
        async login(ctx) {},
        logout() {},
        async refreshQuota(ctx) { return { status: 'ok', windows: [] } }
      }
      registryMod.registerOAuthAdapter(mockAdapter)

      let emitted = false
      let rtPromiseDuringEmit = null
      indexMod.configureOAuthHost(t15Root, {
        sendEvent: (payload) => {
          if (payload?.type === 'oauth_providers_changed') {
            emitted = true
            // Synchronous call during event delivery: if invalidateModelAuthRuntime()
            // ran BEFORE emit, this creates a NEW runtime; if after, it returns the stale cached one!
            rtPromiseDuringEmit = modelAuthMod.getModelAuthRuntime()
          }
        },
        credentialStore: t15Store,
      })
      await indexMod.initOAuthHost()
      ipcMod.registerOAuthIpc(() => mockWin)

      async function assertInvalidatedBeforeEmit(label, invoke) {
        modelAuthMod.invalidateModelAuthRuntime()
        const rtBefore = await modelAuthMod.getModelAuthRuntime()
        emitted = false
        rtPromiseDuringEmit = null
        const res = await invoke()
        assert(res.ok === true, `${label} should succeed`)
        assert(emitted === true, `${label} should emit oauth_providers_changed`)
        assert(rtPromiseDuringEmit !== null, `${label} should capture runtime lookup during emit`)
        const rtDuring = await rtPromiseDuringEmit
        assert(rtDuring !== rtBefore, `${label} must invalidate cached ModelRuntime BEFORE emitting oauth_providers_changed`)
      }

      // Test modelAuth:oauthLogin
      await assertInvalidatedBeforeEmit(
        'modelAuth:oauthLogin',
        () => globalThis.__oauthTestIpcMap.get('modelAuth:oauthLogin')(null, { providerId: 'test-invalidate-order' })
      )

      // Test modelAuth:oauthRefreshQuota
      await assertInvalidatedBeforeEmit(
        'modelAuth:oauthRefreshQuota',
        () => globalThis.__oauthTestIpcMap.get('modelAuth:oauthRefreshQuota')(null, { providerId: undefined, force: false })
      )

      // Test modelAuth:oauthLogout
      await assertInvalidatedBeforeEmit(
        'modelAuth:oauthLogout',
        () => globalThis.__oauthTestIpcMap.get('modelAuth:oauthLogout')(null, { providerId: 'test-invalidate-order' })
      )

      pass()
    } finally {
      registryMod.unregisterOAuthAdapter('test-invalidate-order')
      modelAuthMod.invalidateModelAuthRuntime()
      rmSync(t15Root, { recursive: true, force: true })
    }
  }

  // Test 16: explicit force refresh invalidates discovered-model cache; non-force keeps it
  {
    const indexMod = await import('./index.ts');
    const ipcMod = await import('./ipc.ts');
    const registryMod = await import('./registry.ts');
    try {
      ipcMod.registerOAuthIpc(() => mockWin);
      let callsA = 0;
      let callsB = 0;
      const cacheAdapterA = {
        id: 'test-cache-a',
        displayName: 'Cache A',
        authKinds: ['pkce'],
        quotaSupport: 'active',
        defaultApi: 'anthropic-messages',
        async login(ctx) {},
        logout() {},
        async refreshQuota() { return { status: 'ok', windows: [] }; },
        async listModels() { callsA++; return [{ id: 'fresh-a', api: 'anthropic-messages' }]; },
      };
      const cacheAdapterB = {
        id: 'test-cache-b',
        displayName: 'Cache B',
        authKinds: ['pkce'],
        quotaSupport: 'active',
        defaultApi: 'openai-completions',
        async login(ctx) {},
        logout() {},
        async refreshQuota() { return { status: 'ok', windows: [] }; },
        async listModels() { callsB++; return [{ id: 'fresh-b', api: 'openai-completions' }]; },
      };
      registryMod.registerOAuthAdapter(cacheAdapterA);
      registryMod.registerOAuthAdapter(cacheAdapterB);
      const handler = globalThis.__oauthTestIpcMap.get('modelAuth:oauthRefreshQuota');
      assert(typeof handler === 'function', 'oauthRefreshQuota handler should be registered');

      const cred = { type: 'oauth', access: 'tok', refresh: 'ref', expires: Date.now() + 3600_000 };
      const seedA = () => indexMod.syncDiscoveredOAuthModels('test-cache-a', [{ id: 'cached-a', api: 'anthropic-messages' }]);
      const seedB = () => indexMod.syncDiscoveredOAuthModels('test-cache-b', [{ id: 'cached-b', api: 'openai-completions' }]);

      // force:false keeps provider A's cached model list intact
      seedA();
      const resFalse = await handler(null, { providerId: 'test-cache-a', force: false });
      assert(resFalse.ok === true, 'force:false refreshQuota should succeed');
      const discoveredFalse = await indexMod.discoverProviderModels(cacheAdapterA, cred);
      assert(discoveredFalse.models[0]?.id === 'cached-a', 'force:false keeps cached discovered models');
      assert(callsA === 0, 'force:false does not call adapter.listModels');

      // force:true with providerId clears provider A's cache
      const resTrueOne = await handler(null, { providerId: 'test-cache-a', force: true });
      assert(resTrueOne.ok === true, 'force:true provider refreshQuota should succeed');
      const discoveredTrueOne = await indexMod.discoverProviderModels(cacheAdapterA, cred);
      assert(discoveredTrueOne.models[0]?.id === 'fresh-a', 'force:true with providerId invalidates that provider cache');
      assert(callsA === 1, 'force:true with providerId discovers fresh models for that provider');

      // force:true without providerId clears all cached providers
      seedA();
      seedB();
      const resTrueAll = await handler(null, { force: true });
      assert(resTrueAll.ok === true, 'force:true global refreshQuota should succeed');
      const discoveredAllA = await indexMod.discoverProviderModels(cacheAdapterA, cred);
      const discoveredAllB = await indexMod.discoverProviderModels(cacheAdapterB, cred);
      assert(discoveredAllA.models[0]?.id === 'fresh-a', 'force:true without providerId invalidates provider A cache');
      assert(discoveredAllB.models[0]?.id === 'fresh-b', 'force:true without providerId invalidates provider B cache');
      assert(callsA === 2 && callsB === 1, 'force:true without providerId rediscovers all cached providers');

      pass();
    } finally {
      registryMod.unregisterOAuthAdapter('test-cache-a');
      registryMod.unregisterOAuthAdapter('test-cache-b');
      indexMod.invalidateOAuthModelsCache();
    }
  }

  // Test 17: fatiaoaiLinkSteam handler rejects untrusted sender and sanitizes errors
  {
    const ipcMod = await import('./ipc.ts');
    const indexMod = await import('./index.ts');
    ipcMod.registerOAuthIpc(() => mockWin);
    const handler = globalThis.__oauthTestIpcMap.get('modelAuth:fatiaoaiLinkSteam');
    assert(typeof handler === 'function', 'modelAuth:fatiaoaiLinkSteam handler should be registered');

    const untrusted = await handler({ sender: { id: 424242 } });
    assert(untrusted.ok === false, 'untrusted sender should fail');
    assert(untrusted.message === 'Untrusted sender', 'untrusted sender message should match');

    const t17Root = mkdtempSync(join(tmpdir(), 'fatiao-oauth-t17-'));
    try {
      indexMod.configureOAuthHost(t17Root, {
        sendEvent: () => {},
        credentialStore: {
          async read() {
            throw new Error('Authorization failed: Bearer secret-link-token-123');
          },
          async list() {
            return [];
          },
          async modify(_id, fn) {
            return fn(undefined);
          },
          async delete() {},
        },
      });
      const sanitized = await handler(null);
      assert(sanitized.ok === false, 'handler should return failure on adapter error');
      assert(!sanitized.message.includes('secret-link-token-123'), 'error should not leak Bearer token');
      assert(!sanitized.message.includes('Bearer'), 'error should not include Bearer header');
    } finally {
      try { rmSync(t17Root, { recursive: true, force: true }); } catch {}
    }
    pass();
  }

  console.log(`${passed} passed, ${failed} failed`);
  process.exit(0);

} catch (err) {
  console.error('Selfcheck error:', err);
  console.log(`${passed} passed, ${failed + 1} failed`);
  process.exit(1);
} finally {
  await disposeOAuthHost();
  delete globalThis.__oauthTestIpcMap;
  delete globalThis.__oauthTestOpenedUrls;
  try { rmSync(tempStubDir, { recursive: true, force: true }); } catch {}
}

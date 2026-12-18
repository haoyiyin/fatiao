#!/usr/bin/env node
/**
 * r3 Steam/OAuth hardening selfcheck — run from the worktree root:
 *   node --import tsx apps/desktop/src/main/workshop/r3SteamOauthHardening.selfcheck.mjs
 *
 * Why this gate exists (each fix has a runtime test where the module is
 * importable without Electron, plus a source assertion where it is not —
 * helperHost/workshopIpc sit behind the real `electron` module):
 *  1. Steam sign-in finishing 1-3s after boot: the FatiaoAI auto-connect
 *     `no-steam` retry waited only 1500ms by default and the follow-up ticket
 *     read was still throttled by STEAM_RETRY_COOLDOWN_MS (3000ms), so the
 *     retry could never succeed. Default delay is now 3200ms AND the retry
 *     passes `{ force: true }` through getSteamAuthTicketAsync /
 *     getSteamProfileAsync / retrySteamInitIfFailed.
 *  2. A background auto-connect racing a manual FatiaoAI login/logout must
 *     never overwrite the manual credential or clear the opt-out file.
 *     oauth/index.ts aborts the auto-connect controller on manual
 *     login/logout; adapter.login re-checks abort/opt-out/already-signed-in
 *     inside store.modify when `autoConnect` is set.
 *  3. disposeOAuthHost() is async and awaits adapter dispose + gateway
 *     close, so before-quit cannot strand detached ACP children.
 *  4. createSteamMicrotxnController defaults onBalanceUpdated to
 *     defaultOnBalanceUpdated (the process-wide controller previously
 *     refreshed nothing) and swallows refresh failures.
 *  5. SteamHelperHost kills a timed-out/unready child and ignores stale
 *     events from a previous child generation.
 *  6. workshop:status / workshop:list reject untrusted IPC senders like
 *     every other workshop handler.
 *
 * Negative controls: dropping `{ force: true }` fails test 1; removing the
 * autoConnect guard fails test 2 (manual-login control still writes);
 * reverting disposeOAuthHost to sync fails test 3 (not a Promise, dispose
 * flag unset after await); removing the defaultOnBalanceUpdated fallback
 * fails test 4's source pin; removing the kill/guard fails test 5;
 * removing either isTrustedSender guard fails test 6.
 */
import assert from 'node:assert/strict'
import http from 'node:http'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  STEAM_RETRY_COOLDOWN_MS,
  retrySteamInitIfFailed,
  resetSteamClientForTest,
} from './steamClient.ts'
import {
  createFatiaoAiOAuthAdapter,
  isFatiaoAiAutoConnectOptedOut,
  setFatiaoAiAutoConnectOptOut,
  tryAutoConnectFatiaoAiWithSteam,
} from '../agent/oauth/providers/fatiaoai.ts'
import { createSteamMicrotxnController } from './steamMicrotxn.ts'

const here = fileURLToPath(new URL('.', import.meta.url))
const read = (rel) => readFileSync(join(here, rel), 'utf8')

let passed = 0
let failed = 0
async function test(name, fn) {
  try {
    await fn()
    passed++
    console.log(`✓ ${name}`)
  } catch (err) {
    failed++
    console.error(`✗ ${name}`)
    console.error(err)
  }
}

const tempRoot = mkdtempSync(join(tmpdir(), 'fatiao-r3hardening-'))
const openServers = []
async function startServer(handler) {
  const server = http.createServer((req, res) => {
    Promise.resolve(handler(req, res)).catch(() => {
      try { res.writeHead(500); res.end('err') } catch { /* gone */ }
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  openServers.push(server)
  return { server, origin: `http://127.0.0.1:${server.address().port}` }
}
function sendJson(res, status, payload) {
  res.writeHead(status, { 'Content-Type': 'application/json' })
  res.end(JSON.stringify(payload))
}
function makeStore() {
  const data = new Map()
  return {
    data,
    async read(id) { return data.get(id) },
    async list() { return [...data.keys()].map((providerId) => ({ providerId })) },
    async modify(id, fn) {
      const next = await fn(data.get(id))
      if (next !== undefined) data.set(id, next)
      return next
    },
    async delete(id) { data.delete(id) },
  }
}
function loginContext(overrides) {
  return {
    dataRoot: tempRoot,
    signal: new AbortController().signal,
    notify: () => {},
    prompt: async () => '',
    ...overrides,
  }
}

try {
  // ── (1) cooldown bypass ──────────────────────────────────────────────
  await test('(1) retrySteamInitIfFailed force bypasses STEAM_RETRY_COOLDOWN_MS; no-force stays throttled', async () => {
    assert.equal(STEAM_RETRY_COOLDOWN_MS, 3000)
    resetSteamClientForTest({ attempted: true, lastFailedInitAt: 10_000 })
    assert.equal(retrySteamInitIfFailed({ now: 11_000 }), false, 'negative control: no force = throttled')
    resetSteamClientForTest({ attempted: true, lastFailedInitAt: 10_000 })
    assert.equal(retrySteamInitIfFailed({ now: 11_000, force: true }), true, 'force bypasses cooldown')
    assert.equal(retrySteamInitIfFailed({ now: 11_000 }), true, 'force retry cleared attempted')
    resetSteamClientForTest()
  })

  await test('(1) runAutoConnect retries no-steam with force + autoConnect marker; default delay outlasts cooldown', async () => {
    const dir = join(tempRoot, 'ac-force')
    mkdirSync(dir, { recursive: true })
    const seenOpts = []
    let loginCtx
    const result = await tryAutoConnectFatiaoAiWithSteam({
      dataRoot: dir,
      credStore: makeStore(),
      hasSteamLaunchContext: () => true,
      retryDelayMs: 1, // fast-injectable for tests; production default pinned below
      getSteamAuthTicket: async (opts) => {
        seenOpts.push(opts)
        return seenOpts.length === 1
          ? { ok: false, reason: 'no-steam' }
          : { ok: true, ticketHex: 'ticket-force' }
      },
      loginProvider: async (_id, ctx) => { loginCtx = ctx },
    })
    assert.deepEqual(result, { connected: true, reason: 'connected' })
    assert.equal(seenOpts.length, 2)
    assert.deepEqual(seenOpts[1], { force: true }, 'retry ticket read must force past the cooldown')
    assert.equal(loginCtx.autoConnect, true, 'auto-connect must mark its login ctx')

    const fatiaoSrc = read('../agent/oauth/providers/fatiaoai.ts')
    assert.match(fatiaoSrc, /retryDelayMs \?\? 3200/, 'default retry delay must exceed STEAM_RETRY_COOLDOWN_MS (3000)')
    assert.match(fatiaoSrc, /getSteamProfileAsync\(\{ force: true \}\)/, 'profile warm-up on retry must force too')
    const profileSrc = read('./steamProfile.ts')
    assert.match(profileSrc, /getSteamAuthTicketAsync\(opts\?: \{ force\?: boolean \}\)/)
    assert.match(profileSrc, /getSteamProfileAsync\(opts\?: \{ force\?: boolean \}\)/)
    assert.match(profileSrc, /retrySteamInitIfFailed\(opts\?\.\s*force \? \{ force: true \} : undefined\)/)
  })

  // ── (2) auto-connect race guard ──────────────────────────────────────
  await test('(2) autoConnect login does not overwrite a signed-in credential or clear opt-out; manual login does', async () => {
    const dir = join(tempRoot, 'ac-race')
    mkdirSync(dir, { recursive: true })
    const mock = await startServer(async (req, res) => {
      if (req.url === '/api/auth/steam/ticket') {
        sendJson(res, 200, { accessToken: 'auto-access', refreshToken: 'auto-refresh', expiresIn: 3600, user: { email: 'steam@example.com' } })
        return
      }
      if (req.url === '/v2/account/keys') { sendJson(res, 201, { key: { id: 'k1' }, secret: 'sk-auto' }); return }
      sendJson(res, 404, {})
    })
    const ticket = async () => ({ ok: true, ticketHex: 'deadbeef' })

    // Already signed in: auto-connect write must be skipped inside modify.
    const store = makeStore()
    const existing = { type: 'oauth', access: 'manual-access', refresh: 'r', expires: Date.now() + 3_600_000, accountLabel: 'manual@example.com', extra: {} }
    store.data.set('fatiaoai-oauth', existing)
    setFatiaoAiAutoConnectOptOut(dir, true)
    const adapter = createFatiaoAiOAuthAdapter({ origin: mock.origin, credentialStore: store, getSteamAuthTicket: ticket })
    await adapter.login(loginContext({ dataRoot: dir, method: 'steam_ticket', autoConnect: true }))
    assert.equal(store.data.get('fatiaoai-oauth').access, 'manual-access', 'auto-connect must not overwrite existing credential')
    assert.equal(isFatiaoAiAutoConnectOptedOut(dir), true, 'skipped auto-connect must not clear opt-out')

    // Opted out (store empty): also skipped.
    const store2 = makeStore()
    const adapter2 = createFatiaoAiOAuthAdapter({ origin: mock.origin, credentialStore: store2, getSteamAuthTicket: ticket })
    await adapter2.login(loginContext({ dataRoot: dir, method: 'steam_ticket', autoConnect: true }))
    assert.equal(store2.data.get('fatiaoai-oauth'), undefined, 'opted-out auto-connect must not write')
    assert.equal(isFatiaoAiAutoConnectOptedOut(dir), true)

    // Negative control: manual login (no autoConnect) writes + clears opt-out.
    await adapter2.login(loginContext({ dataRoot: dir, method: 'steam_ticket' }))
    assert.equal(store2.data.get('fatiaoai-oauth')?.access, 'auto-access')
    assert.equal(isFatiaoAiAutoConnectOptedOut(dir), false, 'manual login clears opt-out')
  })

  await test('(2) oauth/index aborts auto-connect on manual login/logout (source pin)', async () => {
    const src = read('../agent/oauth/index.ts')
    assert.match(src, /providerId === 'fatiaoai-oauth' && !isAutoConnect[\s\S]{0,200}_fatiaoAiAutoConnectController\?\.\s*abort\(\)/, 'manual login aborts auto-connect')
    const logout = src.slice(src.indexOf('export async function logoutOAuthProvider'))
    assert.match(logout, /providerId === 'fatiaoai-oauth'[\s\S]{0,200}_fatiaoAiAutoConnectController\?\.\s*abort\(\)/, 'logout aborts auto-connect')
    const fatiaoSrc = read('../agent/oauth/providers/fatiaoai.ts')
    assert.match(fatiaoSrc, /current\?\.type === 'oauth'[\s\S]{0,80}return current/, 'modify updater keeps current credential')
    assert.match(fatiaoSrc, /if \(!writeSkipped && ctx\.dataRoot\) setFatiaoAiAutoConnectOptOut\(ctx\.dataRoot, false\)/, 'opt-out cleared only on real write')
  })

  // ── (4) microtxn default balance refresh ─────────────────────────────
  await test('(4) controller defaults onBalanceUpdated, invokes injected callback, swallows its errors', async () => {
    const src = read('./steamMicrotxn.ts')
    assert.match(src, /const onBalanceUpdated = deps\.onBalanceUpdated \?\? defaultOnBalanceUpdated/)
    assert.equal((src.match(/await onBalanceUpdated\(\)/g) || []).length, 2, 'settleSucceeded + finalize both call the resolved callback')

    const jsonRes = (payload) => new Response(JSON.stringify(payload), { status: 200, headers: { 'Content-Type': 'application/json' } })
    const fetchFn = async (_input, init) => {
      const body = JSON.parse(init.body)
      if (body.pack_id) return jsonRes({ order: { orderId: 'order-1', sandbox: false, creditUsd: '5.00000000', steamUrl: null } })
      return jsonRes({ order: { orderId: 'order-1', sandbox: false, creditUsd: '5.00000000' } })
    }
    const drive = async (extraDeps) => {
      let handler
      const controller = createSteamMicrotxnController({
        origin: 'http://127.0.0.1:9',
        fetchFn,
        getAccessToken: async () => ({ accessToken: 'tok', origin: 'http://127.0.0.1:9' }),
        subscribeAuthResponse: async (h) => { handler = h; return () => {} },
        ...extraDeps,
      })
      const started = controller.start({ packId: 'pack_5' })
      // let subscribe+init settle, then fire the overlay authorization
      for (let i = 0; i < 200 && !handler; i++) await new Promise((r) => setTimeout(r, 2))
      handler({ appId: 1416190, orderId: 'order-1', authorized: true })
      return started
    }

    let calls = 0
    const ok = await drive({ onBalanceUpdated: async () => { calls++ } })
    assert.equal(ok.status, 'succeeded')
    assert.equal(calls, 1, 'injected onBalanceUpdated invoked once on settle')

    const swallowed = await drive({ onBalanceUpdated: async () => { throw new Error('refresh down') } })
    assert.equal(swallowed.status, 'succeeded', 'balance-refresh failure must never fail a settled order')

    // No injected callback: default runs (oauth quota refresh is a no-op
    // without a configured host) and the purchase still settles.
    const withDefault = await drive({})
    assert.equal(withDefault.status, 'succeeded')
  })

  // ── (5) helperHost kill + stale guard ────────────────────────────────
  await test('(5) SteamHelperHost kills timed-out child and ignores stale child events (source pin)', async () => {
    const src = read('./steamHelper/helperHost.ts')
    assert.match(src, /private handleCrash\(reason: string, targetChild\?: ChildProcess\)/)
    assert.match(src, /if \(targetChild && this\.child !== targetChild\) return/)
    assert.match(src, /crashingChild\.stdin\?\.\s*end\(\)[\s\S]{0,120}crashingChild\.kill\(\)/, 'child terminated before this.child = null')
    assert.ok((src.match(/if \(this\.child !== child\) return/g) || []).length >= 4, 'guards on error/readLoop/exit/readyTimer')
    assert.match(src, /timed out waiting for ready[\s\S]{0,80}handleCrash\([^)]*,\s*child\)|handleCrash\(`timed out waiting for ready \(\$\{READY_TIMEOUT_MS\}ms\)`, child\)/, 'ready timeout kills its own child')
  })

  // ── (6) workshop IPC sender checks ───────────────────────────────────
  await test('(6) workshop handlers resolve the main window via getMainWindow and reject untrusted senders', async () => {
    const src = read('./workshopIpc.ts')
    assert.match(
      src,
      /export function registerWorkshopIpc\(\s*dataRoot: string,\s*getMainWindow\?: \(\) => BrowserWindow \| null,?\s*\): void/,
      'registerWorkshopIpc must accept optional getMainWindow getter',
    )
    assert.match(
      src,
      /const resolveMainContents = \(\) => \{\s*const win = getMainWindow \? getMainWindow\(\) : BrowserWindow\.getAllWindows\(\)\[0\][\s\S]{0,200}return win\.webContents \?\? null/,
      'resolveMainContents must prefer getMainWindow with getAllWindows fallback',
    )
    const statusBlock = src.slice(src.indexOf("'workshop:status'"), src.indexOf("'workshop:list'"))
    const listBlock = src.slice(src.indexOf("'workshop:list'"), src.indexOf("'workshop:install'"))
    for (const [name, block] of [['workshop:status', statusBlock], ['workshop:list', listBlock]]) {
      assert.match(block, /isTrustedSender\(e\.senderFrame \?\? e\.sender, mainContents\)/, `${name} must guard with isTrustedSender`)
      assert.match(block, /E_IPC_SENDER/, `${name} must return E_IPC_SENDER`)
    }
    // Negative control: all seven handlers are guarded, use resolveMainContents,
    // and no handler reads BrowserWindow.getAllWindows()[0] directly.
    assert.equal((src.match(/isTrustedSender\(e\.senderFrame \?\? e\.sender, mainContents\)/g) || []).length, 7)
    assert.equal((src.match(/ipcMain\.handle\(/g) || []).length, 7)
    assert.equal((src.match(/E_IPC_SENDER/g) || []).length, 7)
    assert.equal((src.match(/const mainContents = resolveMainContents\(\)/g) || []).length, 7)
    assert.equal(
      (src.match(/BrowserWindow\.getAllWindows\(\)\[0\]/g) || []).length,
      1,
      'only the resolveMainContents fallback may use BrowserWindow.getAllWindows()[0]',
    )
    const indexSrc = read('../index.ts')
    assert.match(indexSrc, /registerWorkshopIpc\(dataRoot, \(\) => mainWindow\)/, 'index.ts must pass the mainWindow getter')

    // Runtime check: hidden probeHost window at index 0, main window at index 1.
    const { isTrustedSender } = await import('../ipcSender.ts')
    const probeHost = {
      isDestroyed: () => false,
      webContents: { id: 22, mainFrame: { frameTreeNodeId: 22 } },
    }
    const mainWindow = {
      isDestroyed: () => false,
      webContents: { id: 11, mainFrame: { frameTreeNodeId: 11 } },
    }
    const windows = [probeHost, mainWindow]
    const resolveMainContents = (getMainWindow) => {
      const win = getMainWindow ? getMainWindow() : windows[0]
      if (!win || (typeof win.isDestroyed === 'function' && win.isDestroyed())) return null
      return win.webContents ?? null
    }
    const resolved = resolveMainContents(() => mainWindow)
    assert.equal(
      isTrustedSender(mainWindow.webContents, resolved),
      true,
      'getMainWindow resolution must accept the real main renderer when probeHost is index 0',
    )
    assert.equal(
      isTrustedSender(probeHost.webContents, resolved),
      false,
      'getMainWindow resolution must reject the hidden probeHost webContents',
    )
    assert.equal(
      isTrustedSender(mainWindow.webContents, windows[0].webContents),
      false,
      'negative control: index-0 lookup would reject the main renderer',
    )
    assert.equal(
      resolveMainContents(() => ({ isDestroyed: () => true, webContents: mainWindow.webContents })),
      null,
      'destroyed main window resolves to null (fail closed)',
    )
  })

  // ── (3) async disposeOAuthHost ───────────────────────────────────────
  await test('(3) disposeOAuthHost returns a Promise and awaits async adapter dispose', async () => {
    const oauth = await import('../agent/oauth/index.ts')
    const registry = await import('../agent/oauth/registry.ts')
    const dir = join(tempRoot, 'dispose')
    mkdirSync(dir, { recursive: true })
    const store = makeStore()
    oauth.configureOAuthHost(dir, { credentialStore: store })
    let disposeDone = false
    registry.registerOAuthAdapter({
      id: 'fatiaoai-oauth',
      displayName: 'FatiaoAI',
      authKinds: ['email_password'],
      quotaSupport: 'active',
      defaultApi: 'openai-completions',
      login: async () => {},
      logout: async () => {},
      forwardRequest: async () => { throw new Error('n/a') },
      dispose: async () => { await new Promise((r) => setTimeout(r, 30)); disposeDone = true },
    })
    await oauth.initOAuthHost()
    const p = oauth.disposeOAuthHost()
    assert.ok(p instanceof Promise, 'disposeOAuthHost must return a Promise')
    assert.equal(disposeDone, false, 'negative control: async dispose not finished synchronously')
    await p
    assert.equal(disposeDone, true, 'awaited disposeOAuthHost must wait for adapter dispose')
    const src = read('../agent/oauth/index.ts')
    assert.match(src, /export async function disposeOAuthHost\(\): Promise<void>/)
    assert.match(src, /await Promise\.allSettled\(pending\)/)
    assert.ok(existsSync(dir))
  })
} finally {
  for (const server of openServers) {
    await new Promise((resolve) => server.close(resolve)).catch(() => {})
  }
  try { rmSync(tempRoot, { recursive: true, force: true }) } catch { /* best effort */ }
}

console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)

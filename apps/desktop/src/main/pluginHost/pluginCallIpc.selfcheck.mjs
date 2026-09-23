#!/usr/bin/env node
/**
 * pluginHost/pluginCallIpc selfcheck — run:
 *   node apps/desktop/src/main/pluginHost/pluginCallIpc.selfcheck.mjs
 *
 * Exercises the REAL PORT A router (handlePluginCall) + the real ipcMain
 * registrar (registerPluginCallIpc) under plain node. Electron is stubbed to a
 * capturing ipcMain so the registered 'plugins:call' handler is invocable; the
 * capability/registry/backend layers are the real ones.
 *
 * Assertions cover the whole fail-closed chain:
 *   - valid payload dispatches to the pack's registered service (value + args)
 *   - args omitted → handler receives undefined
 *   - unknown slug denied
 *   - disabled (tombstoned) pack denied
 *   - bad method name / missing method rejected (zod)
 *   - bad slug shape rejected (zod)
 *   - registered pack, unknown service → { ok:false, message } (not throw)
 *   - valid pack whose backend was NEVER loaded → { ok:false } (not active)
 *   - pack handler throw is surfaced as { ok:false, message }, never thrown
 *   - ipc registrar: untrusted sender denied, trusted sender dispatched
 *
 * Imports the REAL pluginCallIpc.ts via the node typeless ESM resolve hook
 * (same mechanism as scheduleIpc.selfcheck.mjs / todoIpc.selfcheck.mjs).
 */
import { registerHooks } from 'node:module'
import { pathToFileURL } from 'node:url'
import { join as joinPath } from 'node:path'
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

const SHARED_INDEX = pathToFileURL(joinPath(process.cwd(), 'packages/shared/src/index.ts')).href

// The real modules value-import `ipcMain` from electron. Stub it with a
// capturing object so registerPluginCallIpc's handler lands on globalThis and
// can be invoked with fake sender events (mirrors scheduleIpc.selfcheck).
const STUBS = {
  electron:
    'export const ipcMain = { handle(chan, fn) { (globalThis.__fatiaoIpcHandlers ||= {})[chan] = fn } };' +
    ' export const BrowserWindow = class BrowserWindow {};',
}

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (Object.prototype.hasOwnProperty.call(STUBS, specifier)) {
      return { url: 'virtual://stub/' + encodeURIComponent(specifier), shortCircuit: true }
    }
    if (specifier === '@fatiao/shared') {
      return { url: SHARED_INDEX, shortCircuit: true }
    }
    if (
      (specifier.startsWith('./') || specifier.startsWith('../')) &&
      !/\.(ts|mjs|cjs|js|json)$/.test(specifier)
    ) {
      return nextResolve(specifier + '.ts', context)
    }
    return nextResolve(specifier, context)
  },
  load(url, context, nextLoad) {
    if (url.startsWith('virtual://stub/')) {
      const key = decodeURIComponent(url.slice('virtual://stub/'.length))
      return { format: 'module', source: STUBS[key], shortCircuit: true }
    }
    return nextLoad(url, context)
  },
})

const { handlePluginCall, registerPluginCallIpc, PluginCallSchema } = await import(
  './pluginCallIpc.ts'
)
const { createHostBridge, disposePackBackend } = await import('../plugins/hostBridge.ts')
const { setPluginDisabledKey } = await import('../pluginsStore.ts')

let failed = 0
function check(name, cond) {
  if (cond) console.log(`PASS  ${name}`)
  else {
    failed++
    console.log(`FAIL  ${name}`)
  }
}

const CLIENT = 'return (ctx) => ctx.slots.register({ name: "plugin.config", id: "x" }, () => null)\n'

function writePack(dataRoot, slug, { disabled = false } = {}) {
  const dir = join(dataRoot, 'agent', 'plugins', slug)
  mkdirSync(join(dir, 'ui'), { recursive: true })
  writeFileSync(
    join(dir, 'plugin.json'),
    JSON.stringify({ id: slug, name: slug, version: '1.0.0', api: 2, bricks: ['ui'] }, null, 2),
  )
  writeFileSync(join(dir, 'ui', 'client.js'), CLIENT)
  if (disabled) setPluginDisabledKey(dataRoot, slug, true)
}

function scenario(name, packs, fn) {
  const dr = mkdtempSync(join(tmpdir(), `fatiao-pcall-${name}-`))
  for (const p of packs) writePack(dr, p.slug, p)
  try {
    return fn(dr)
  } finally {
    for (const p of packs) rmSync(join(dr, 'agent', 'plugins', p.slug), { recursive: true, force: true })
    rmSync(dr, { recursive: true, force: true })
  }
}

// ── ① valid payload dispatch (registered service, args round-trip) ──
const dispatched = { args: 'unset' }
{
  const dr = mkdtempSync(join(tmpdir(), 'fatiao-pcall-dispatch-'))
  writePack(dr, 'alpha')
  const bridge = createHostBridge('alpha', null)
  bridge.registerService('echo', (args) => {
    dispatched.args = args
    return { got: args }
  })
  const r = await handlePluginCall(dr, { slug: 'alpha', method: 'echo', args: { x: 1 } })
  check('valid payload → ok:true', r.ok === true)
  check('valid payload → value round-trips args', r.ok === true && r.value.got.x === 1)
  check('handler received the args object', dispatched.args?.x === 1)
  const r2 = await handlePluginCall(dr, { slug: 'alpha', method: 'echo' })
  check('args omitted → handler receives undefined', r2.ok === true && dispatched.args === undefined)
  await disposePackBackend('alpha')
  rmSync(dr, { recursive: true, force: true })
}

// ── ② unknown slug denied ──
{
  const r = await scenario('unknown', [], (dr) =>
    handlePluginCall(dr, { slug: 'ghost', method: 'echo' }),
  )
  check('unknown slug → ok:false', r.ok === false)
  check('unknown slug message names it', r.ok === false && /not found/.test(r.message))
}

// ── ③ disabled pack denied ──
{
  const r = await scenario('disabled', [{ slug: 'offpack', disabled: true }], (dr) =>
    handlePluginCall(dr, { slug: 'offpack', method: 'echo' }),
  )
  check('disabled pack → ok:false', r.ok === false)
  check('disabled pack message names it', r.ok === false && /disabled/.test(r.message))
}

// ── ④ bad method rejected (zod) ──
{
  const r = await scenario('badmethod', [{ slug: 'beta' }], (dr) =>
    handlePluginCall(dr, { slug: 'beta', method: '1bad-name!' }),
  )
  check('bad method name → ok:false', r.ok === false)
  const r2 = await scenario('nomethod', [{ slug: 'beta' }], (dr) =>
    handlePluginCall(dr, { slug: 'beta' }),
  )
  check('missing method → ok:false', r2.ok === false)
  const r3 = PluginCallSchema.safeParse({ slug: 'beta', method: 'ok' })
  check('valid method/SAFE_SLUG passes schema', r3.success === true)
  const r4 = PluginCallSchema.safeParse({ slug: 'Bad Slug', method: 'ok' })
  check('bad slug shape → schema rejects', r4.success === false)
}

// ── ⑤ unknown service surfaced as { ok:false } (backend loaded) ──
{
  const dr = mkdtempSync(join(tmpdir(), 'fatiao-pcall-nosvc-'))
  writePack(dr, 'gamma')
  createHostBridge('gamma', null) // backend entry exists, no service registered
  const r = await handlePluginCall(dr, { slug: 'gamma', method: 'missing' })
  check('unknown service → ok:false', r.ok === false)
  check('unknown service message says not registered', r.ok === false && /not registered/.test(r.message))
  await disposePackBackend('gamma')
  rmSync(dr, { recursive: true, force: true })
}

// ── ⑥ pack-not-loaded path (valid pack, backend never activated) ──
{
  const r = await scenario('notloaded', [{ slug: 'delta' }], (dr) =>
    handlePluginCall(dr, { slug: 'delta', method: 'anything' }),
  )
  check('backend not active → ok:false', r.ok === false)
  check('backend-not-active message distinguishes it', r.ok === false && /not active/.test(r.message))
}

// ── ⑦ pack handler throw is surfaced, never thrown across the router ──
{
  const dr = mkdtempSync(join(tmpdir(), 'fatiao-pcall-throw-'))
  writePack(dr, 'epsilon')
  const bridge = createHostBridge('epsilon', null)
  bridge.registerService('boom', () => {
    throw new Error('pack exploded')
  })
  let threw = false
  let r
  try {
    r = await handlePluginCall(dr, { slug: 'epsilon', method: 'boom' })
  } catch {
    threw = true
  }
  check('handler throw does not escape router', threw === false)
  check('handler throw surfaces as ok:false + message', r?.ok === false && /pack exploded/.test(r.message))
  await disposePackBackend('epsilon')
  rmSync(dr, { recursive: true, force: true })
}

// ── ⑧ ipc registrar: sender gate + dispatch through the registered handler ──
{
  const dr = mkdtempSync(join(tmpdir(), 'fatiao-pcall-ipc-'))
  writePack(dr, 'zeta')
  const bridge = createHostBridge('zeta', null)
  bridge.registerService('ping', () => 'pong')
  const mainFrame = { frameTreeNodeId: 1 }
  const win = { webContents: { id: 7, mainFrame } }
  registerPluginCallIpc(() => dr, () => win)
  const handler = globalThis.__fatiaoIpcHandlers?.['plugins:call']
  check('plugins:call handler registered', typeof handler === 'function')
  const trusted = {
    senderFrame: { frameTreeNodeId: 1, top: { frameTreeNodeId: 1 } },
    sender: { id: 7 },
  }
  const untrusted = {
    senderFrame: { frameTreeNodeId: 2, top: { frameTreeNodeId: 2 } },
    sender: { id: 9 },
  }
  const denied = await handler(untrusted, { slug: 'zeta', method: 'ping' })
  check('untrusted sender denied', denied.ok === false && /发送方/.test(denied.message))
  const allowed = await handler(trusted, { slug: 'zeta', method: 'ping' })
  check('trusted sender dispatched → value', allowed.ok === true && allowed.value === 'pong')
  await disposePackBackend('zeta')
  rmSync(dr, { recursive: true, force: true })
}

console.log(failed === 0 ? '\nPASSED' : `\n${failed} failed`)
if (failed) process.exit(1)

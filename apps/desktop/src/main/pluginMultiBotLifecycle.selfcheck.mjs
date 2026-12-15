#!/usr/bin/env node
/**
 * pluginMultiBotLifecycle selfcheck — run:
 *   node --import tsx apps/desktop/src/main/pluginMultiBotLifecycle.selfcheck.mjs
 *
 * Why: the pack catalog is shared but the on/off switches are per bot, and
 * there is exactly ONE backend per pack in the process. Gates that ask
 * "is it enabled on `default`?" would reject IPC calls, dispose backends,
 * skip hot-reloads, and drain subagents for a pack another bot still has
 * on. And removePlugin must persist the disabled set WITHOUT the slug, or
 * the dead entry resurrects as "disabled" forever. Negative control: make
 * any gate read only the default bot (or write the unmodified disabled set
 * on remove) and the named checks go red.
 */
import { registerHooks } from 'node:module'
import { pathToFileURL } from 'node:url'
import { join as joinPath, join, dirname } from 'node:path'
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const SHARED_INDEX = pathToFileURL(joinPath(process.cwd(), 'packages/shared/src/index.ts')).href
const STUBS = {
  electron:
    'export const ipcMain = { handle(chan, fn) { (globalThis.__fatiaoIpcHandlers ||= {})[chan] = fn } };' +
    ' export const app = { on(){}, whenReady: async () => {} };' +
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
    if (specifier.includes('koffi')) {
      return { url: 'virtual://stub/koffi', shortCircuit: true }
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
      if (key === 'koffi') {
        return {
          format: 'module',
          source: 'const stub = new Proxy(function(){}, { get(){ return function(){ return {} } }, apply(){ return {} } }); export default stub',
          shortCircuit: true,
        }
      }
      return { format: 'module', source: STUBS[key], shortCircuit: true }
    }
    if (url.includes('/node_modules/koffi/')) {
      return {
        format: 'module',
        source: 'const stub = new Proxy(function(){}, { get(){ return function(){ return {} } }, apply(){ return {} } }); export default stub',
        shortCircuit: true,
      }
    }
    return nextLoad(url, context)
  },
})

let passed = 0
let failed = 0
function check(name, cond, detail = '') {
  if (cond) {
    passed++
    console.log(`PASS  ${name}`)
  } else {
    failed++
    console.log(`FAIL  ${name}${detail ? ' — ' + detail : ''}`)
  }
}

const store = await import('./pluginsStore.ts')
const { handlePluginCall } = await import('./pluginHost/pluginCallIpc.ts')
const registry = await import('./pluginHost/registry.ts')
const runtime = await import('./pluginRuntime.ts')

const root = mkdtempSync(joinPath(tmpdir(), 'fatiao-multibot-'))
try {
  const mkPlugin = (slug, extra = {}) =>
    store.authorPlugin(root, {
      slug,
      name: slug,
      description: slug + ' pack',
      body: '# ' + slug,
      tools: [
        { name: 'ping', description: 'ping', kind: 'text', template: 'pong', parameters: { type: 'object', properties: {} } },
      ],
      ...extra,
    })

  mkPlugin('union-pack')
  mkPlugin('gone-pack')
  mkPlugin('sub-pack', { capabilities: { subagent: true } })

  // bots registry: default + bot-a
  mkdirSync(join(root, 'bots'), { recursive: true })
  writeFileSync(
    join(root, 'bots', 'bots.json'),
    JSON.stringify({ version: 1, bots: [{ id: 'default', name: 'Fatiao' }, { id: 'bot-a', name: 'A' }] }),
    'utf-8',
  )

  // ── union: default OFF, bot-a ON ──
  store.setPluginEnabled(root, 'union-pack', false, 'default')
  store.setPluginEnabled(root, 'union-pack', true, 'bot-a')
  check('union-pack disabled on default row', store.getPlugin(root, 'union-pack')?.enabled === false)
  check('union-pack enabled on bot-a row', store.getPlugin(root, 'union-pack', 'bot-a')?.enabled === true)
  check(
    'isPluginEnabledForAnyBot is true when only a non-default bot has it on',
    store.isPluginEnabledForAnyBot(root, 'union-pack') === true,
  )

  // pluginCallIpc: a non-default-bot-enabled pack must not be rejected disabled.
  {
    const res = await handlePluginCall(root, { slug: 'union-pack', method: 'pingSvc', args: {} })
    check(
      'plugins:call accepts pack enabled only on a non-default bot (not "plugin disabled")',
      !(res.ok === false && /plugin disabled/.test(res.message)),
      JSON.stringify(res),
    )
  }
  // Fully disabled everywhere still rejected.
  store.setPluginEnabled(root, 'gone-pack', false, 'default')
  store.setPluginEnabled(root, 'gone-pack', false, 'bot-a')
  check('gone-pack disabled on every bot', store.isPluginEnabledForAnyBot(root, 'gone-pack') === false)
  {
    const res = await handlePluginCall(root, { slug: 'gone-pack', method: 'pingSvc', args: {} })
    check('plugins:call rejects pack disabled on every bot', res.ok === false && /plugin disabled/.test(res.message), JSON.stringify(res))
  }

  // registry: disabling on default must NOT dispose while bot-a still enables it.
  {
    let disposed = 0
    registry.pushDisposer('union-pack', () => { disposed++ })
    registry.setAnyPluginEnabled(root, 'union-pack', false, 'default')
    check('registry does not runDispose while another bot still enables the pack', disposed === 0)
    // Now disable on bot-a too -> union off -> dispose runs.
    registry.setAnyPluginEnabled(root, 'union-pack', false, 'bot-a')
    check('registry runDispose fires when disabled on every bot', disposed === 1)
    // Restore for later checks.
    store.setPluginEnabled(root, 'union-pack', true, 'default')
    store.setPluginEnabled(root, 'union-pack', true, 'bot-a')
  }

  // pluginRuntime.reloadPackBackend: enabled only on non-default bot => reload attempted.
  {
    store.setPluginEnabled(root, 'union-pack', false, 'default')
    // union-pack has no backend.js (authorPlugin writes none) -> load is a
    // no-op success path; the key assertion is it does NOT early-return
    // false for the disabled-on-default reason. A throw from a missing
    // backend would also prove it proceeded past the gate; accept either
    // true or a load error, reject only the disabled-gate false.
    let result
    let threw = false
    try {
      result = await runtime.reloadPackBackend(root, 'union-pack')
    } catch {
      threw = true
    }
    check(
      'reloadPackBackend does not skip when enabled on a non-default bot',
      threw || result === true,
      `result=${result} threw=${threw}`,
    )
    // Fully disabled everywhere -> gate returns false without loading.
    store.setPluginEnabled(root, 'union-pack', false, 'bot-a')
    const gated = await runtime.reloadPackBackend(root, 'union-pack')
    check('reloadPackBackend returns false when disabled on every bot', gated === false)
    store.setPluginEnabled(root, 'union-pack', true, 'default')
    store.setPluginEnabled(root, 'union-pack', true, 'bot-a')
  }

  // pluginsStore.setPluginEnabled: disabling subagent pack on default while
  // bot-a still enables it must not drain. Observable: source guard + the
  // drain is fire-and-forget, so we assert the gate expression and that the
  // union helper governs it.
  {
    const src = readFileSync(joinPath(here, 'pluginsStore.ts'), 'utf8')
    const drainIdx = src.indexOf("drainRunningSubagents(dataRoot, 'plugin_disable')")
    const gateWindow = src.slice(Math.max(0, drainIdx - 400), drainIdx)
    check(
      'setPluginEnabled subagent drain is gated on the any-bot union',
      drainIdx >= 0 && gateWindow.includes('isPluginEnabledForAnyBot'),
    )
    // Behavioural: disable sub-pack on default only -> union still true.
    store.setPluginEnabled(root, 'sub-pack', false, 'default')
    check('sub-pack still enabled for bot-a after default disables it', store.isPluginEnabledForAnyBot(root, 'sub-pack') === true)
  }

  // ── removePlugin clears disabled.json entry (persisted, not the old set) ──
  {
    store.setPluginEnabled(root, 'gone-pack', false, 'default')
    const disabledPath = join(store.pluginsRoot(root), 'disabled.json')
    const before = existsSync(disabledPath) ? JSON.parse(readFileSync(disabledPath, 'utf8')) : []
    check('gone-pack present in disabled.json before remove', before.includes('gone-pack'), JSON.stringify(before))
    await store.removePlugin(root, 'gone-pack')
    const after = existsSync(disabledPath) ? JSON.parse(readFileSync(disabledPath, 'utf8')) : []
    check('removePlugin clears the slug from persisted disabled.json', !after.includes('gone-pack'), JSON.stringify(after))
    check('removePlugin removes the pack dir', !existsSync(join(store.pluginsRoot(root), 'gone-pack')))
  }

  // Source guards for the union sites not directly invocable here.
  {
    const callSrc = readFileSync(joinPath(here, 'pluginHost/pluginCallIpc.ts'), 'utf8')
    check('pluginCallIpc uses any-bot union', callSrc.includes('isPluginEnabledForAnyBot'))
    const regSrc = readFileSync(joinPath(here, 'pluginHost/registry.ts'), 'utf8')
    check('registry dispose gated on any-bot union', regSrc.includes('isPluginEnabledForAnyBot'))
    const rtSrc = readFileSync(joinPath(here, 'pluginRuntime.ts'), 'utf8')
    const reloadIdx = rtSrc.indexOf('export async function reloadPackBackend')
    check('reloadPackBackend uses any-bot union', rtSrc.slice(reloadIdx, reloadIdx + 600).includes('isPluginEnabledForAnyBot'))
  }
} finally {
  rmSync(root, { recursive: true, force: true })
}

console.log(`\n${passed} passed, ${failed} failed`)
console.log(failed === 0 ? 'PASSED' : 'FAILED')
if (failed) process.exit(1)

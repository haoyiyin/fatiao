#!/usr/bin/env node
/**
 * pluginHost/pluginAskIpc selfcheck — run:
 *   node apps/desktop/src/main/pluginHost/pluginAskIpc.selfcheck.mjs
 *
 * Verifies the fail-closed askUser capability gate (pluginAskGateAllows), the
 * zod raise schema (options 2..20, optional multiSelect), and the full
 * raise → show → answer → result round-trip against a fake ipcMain +
 * fake renderer sender (no electron). The gate is open only when SOME enabled
 * plugin declares `askUser: true`; the ask prompt is forwarded to the
 * renderer on raise; submitting chosen indices resolves the pending promise
 * and the cached answer is returned by result.
 *
 * Imports the REAL pluginAskIpc.ts via the node typeless ESM resolve hook
 * (same mechanism as todoIpc.selfcheck.mjs / capabilityRegistry.selfcheck.mjs).
 */
import { registerHooks } from 'node:module'
import { join as joinPath } from 'node:path'
import { pathToFileURL } from 'node:url'
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === '@fatiao/shared') {
      return nextResolve(
        pathToFileURL(joinPath(process.cwd(), 'packages/shared/src/index.ts')).href,
        context,
      )
    }
    if (
      (specifier.startsWith('./') || specifier.startsWith('../')) &&
      !/\.(ts|mjs|cjs|js|json)$/.test(specifier)
    ) {
      return nextResolve(specifier + '.ts', context)
    }
    return nextResolve(specifier, context)
  },
})

const {
  registerPluginAskIpc,
  pluginAskGateAllows,
  resetPluginAskState,
} = await import('./pluginAskIpc.ts')
const { setPluginDisabledKey } = await import('../pluginsStore.ts')

let failed = 0
function check(name, cond) {
  if (cond) console.log(`PASS  ${name}`)
  else {
    failed++
    console.log(`FAIL  ${name}`)
  }
}

// ── fake ipcMain + renderer sender ──
function makeHarness() {
  const handlers = {}
  const ipcMain = {
    handle(ch, fn) {
      handlers[ch] = fn
    },
  }
  const sent = []
  const sender = { send: (ch, payload) => sent.push({ ch, payload }) }
  const senderWc = { isDestroyed: () => false, send: sender.send }
  const ev = { sender: senderWc }
  return {
    handlers,
    ipcMain,
    sent,
    sender,
    ev,
    raise: (params) => handlers['pluginAsk:raise'](ev, params),
    answer: (params) => handlers['pluginAsk:answer'](ev, params),
    result: (params) => handlers['pluginAsk:result'](ev, params),
  }
}

function writePack(dataRoot, slug, { capabilities, disabled = false }) {
  const dir = join(dataRoot, 'agent', 'plugins', slug)
  mkdirSync(join(dir, 'ui'), { recursive: true })
  const manifest = { id: slug, name: slug, version: '1.0.0', api: 2, bricks: ['ui'] }
  if (capabilities) manifest.capabilities = capabilities
  writeFileSync(join(dir, 'plugin.json'), JSON.stringify(manifest, null, 2))
  writeFileSync(join(dir, 'ui', 'client.js'), 'return (ctx) => null\n')
  if (disabled) setPluginDisabledKey(dataRoot, slug, true)
}

function scenario(name, packs, fn) {
  const dr = mkdtempSync(join(tmpdir(), `fatiao-ask-${name}-`))
  for (const p of packs) writePack(dr, p.slug, p)
  try {
    fn(dr)
  } finally {
    rmSync(dr, { recursive: true, force: true })
  }
}

// ── gate: no dataRoot → closed (fail-closed; missing dataRoot never opens a cap) ──
check('no dataRoot: gate closed', pluginAskGateAllows(undefined) === false)

// ── gate: askUser:true enabled → open ──
scenario('ask-on', [{ slug: 'p', capabilities: { askUser: true } }], (dr) => {
  check('askUser:true enabled → gate open', pluginAskGateAllows(dr) === true)
})

// ── gate: askUser:false → closed ──
scenario('ask-off', [{ slug: 'p', capabilities: { askUser: false } }], (dr) => {
  check('askUser:false → gate closed', pluginAskGateAllows(dr) === false)
})

// ── gate: capability object but no askUser key → closed ──
scenario('no-cap', [{ slug: 'p', capabilities: {} }], (dr) => {
  check('no askUser cap → gate closed', pluginAskGateAllows(dr) === false)
})

// ── gate: disabled pack with askUser:true → closed ──
scenario('disabled', [{ slug: 'p', capabilities: { askUser: true }, disabled: true }], (dr) => {
  check('disabled pack → gate closed', pluginAskGateAllows(dr) === false)
})

// ── raise denied when gate closed ──
scenario('deny', [{ slug: 'p', capabilities: {} }], (dr) => {
  resetPluginAskState()
  const h = makeHarness()
  registerPluginAskIpc(dr, h.ipcMain)
  const r = h.raise({ title: 'T', options: ['a', 'b'] })
  check('raise denied → E_ASK_DISABLED', r.ok === false && r.fatiaoCode === 'E_ASK_DISABLED')
  check('no show sent on deny', h.sent.length === 0)
})

// ── zod: options too few → E_INVALID ──
scenario('gate-on', [{ slug: 'p', capabilities: { askUser: true } }], (dr) => {
  resetPluginAskState()
  const h = makeHarness()
  registerPluginAskIpc(dr, h.ipcMain)
  const r = h.raise({ title: 'T', options: ['only-one'] })
  check('options<2 → E_INVALID', r.ok === false && r.fatiaoCode === 'E_INVALID')

  const r2 = h.raise({ title: '', options: ['a', 'b'] })
  check('empty title → E_INVALID', r2.ok === false && r2.fatiaoCode === 'E_INVALID')

  const many = Array.from({ length: 21 }, (_, i) => `o${i}`)
  const r3 = h.raise({ title: 'T', options: many })
  check('options>20 → E_INVALID', r3.ok === false && r3.fatiaoCode === 'E_INVALID')
})

// ── round-trip: single-select ──
scenario('rt-single', [{ slug: 'p', capabilities: { askUser: true } }], async (dr) => {
  resetPluginAskState()
  const h = makeHarness()
  registerPluginAskIpc(dr, h.ipcMain)
  const r = h.raise({ title: 'Pick', message: 'msg', options: ['x', 'y', 'z'], multiSelect: false })
  check('raise ok + askId', r.ok === true && typeof r.value.askId === 'string')
  check('show forwarded to renderer', h.sent.length === 1 && h.sent[0].ch === 'pluginAsk:show')
  const shown = h.sent[0].payload
  check('show payload shape', shown.askId === r.value.askId && shown.options.length === 3 && shown.multiSelect === false)

  const ans = h.answer({ askId: r.value.askId, indices: [1] })
  check('answer ok', ans.ok === true)

  const res = await h.result({ askId: r.value.askId })
  check('result returns chosen index+value', res.ok === true && res.value.indices[0] === 1 && res.value.values[0] === 'y')
})

// ── round-trip: multi-select ──
scenario('rt-multi', [{ slug: 'p', capabilities: { askUser: true } }], async (dr) => {
  resetPluginAskState()
  const h = makeHarness()
  registerPluginAskIpc(dr, h.ipcMain)
  const r = h.raise({ title: 'Pick', options: ['a', 'b', 'c'], multiSelect: true })
  check('raise ok', r.ok === true)
  const ans = h.answer({ askId: r.value.askId, indices: [0, 2] })
  check('multi answer ok', ans.ok === true)
  const res = await h.result({ askId: r.value.askId })
  check('result returns both indices+values', res.ok === true && res.value.indices.join(',') === '0,2' && res.value.values.join(',') === 'a,c')
})

// ── answer validation ──
scenario('answer-validate', [{ slug: 'p', capabilities: { askUser: true } }], async (dr) => {
  resetPluginAskState()
  const h = makeHarness()
  registerPluginAskIpc(dr, h.ipcMain)
  const r = h.raise({ title: 'T', options: ['a', 'b'], multiSelect: false })
  const badRange = h.answer({ askId: r.value.askId, indices: [5] })
  check('index out of range → E_BAD_ARG', badRange.ok === false && badRange.fatiaoCode === 'E_BAD_ARG')
  const badMulti = h.answer({ askId: r.value.askId, indices: [0, 1] })
  check('single-select >1 → E_BAD_ARG', badMulti.ok === false && badMulti.fatiaoCode === 'E_BAD_ARG')

  const cancel = h.answer({ askId: r.value.askId, indices: [] })
  check('empty indices = cancel → ok', cancel.ok === true)
  const res = await h.result({ askId: r.value.askId })
  check('cancel resolves empty answer', res.ok === true && res.value.indices.length === 0 && res.value.values.length === 0)
})

console.log(failed === 0 ? '\nPASSED' : `\n${failed} failed`)
if (failed) process.exit(1)

#!/usr/bin/env node
/**
 * knowledge ask-scope selfcheck — run:
 *   node apps/desktop/resources/plugins/knowledge/askScope.selfcheck.mjs
 *
 * Locks the plugin.knowledge.ask argument/jail contract that used to fail the
 * call (and made the agent answer "no knowledge base") even when the session
 * had KBs mounted:
 *   - kbIds is OPTIONAL (models omit it, or echo a KB *name*);
 *   - the jail is the per-session mount scope, so unknown ids resolve against
 *     the mounted set instead of rejecting the whole call;
 *   - with NOTHING mounted the call still fails closed (product rule: no @, no
 *     KB), before the sidecar is touched.
 *
 * No python sidecar is started here: every path under test returns before it.
 */
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const mod = await import('./backend.js')

let failed = 0
function check(label, cond, detail) {
  if (cond) console.log('PASS:', label)
  else {
    failed++
    console.error('FAIL:', label, detail !== undefined ? `| ${detail}` : '')
  }
}

const { parseSearchArgs, resolveScopedKbIds } = mod.__askScope

// ── argument parsing: kbIds optional, malformed list still rejected ──
check('query alone is accepted (kbIds optional)', parseSearchArgs({ query: 'hi' })?.kbIds === undefined)
check('explicit ids pass through', JSON.stringify(parseSearchArgs({ query: 'hi', kbIds: ['kb_a'] })?.kbIds) === '["kb_a"]')
check('empty id list is treated as absent', parseSearchArgs({ query: 'hi', kbIds: [] })?.kbIds === undefined || parseSearchArgs({ query: 'hi', kbIds: [] })?.kbIds.length === 0)
check('unknown arg shape is rejected', parseSearchArgs({ query: 'hi', kbIds: 'kb_a' }) === null)
check('non-string ids are rejected', parseSearchArgs({ query: 'hi', kbIds: [1] }) === null)
check('>8 ids are rejected', parseSearchArgs({ query: 'hi', kbIds: ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i'] }) === null)
check('missing query is rejected', parseSearchArgs({ kbIds: ['kb_a'] }) === null)
check('bad limit is rejected', parseSearchArgs({ query: 'hi', limit: 0 }) === null)

// ── scope resolution: mounted set is the authority ──
const mounted = ['kb_1', 'kb_2']
check('exact mounted id is honoured', JSON.stringify(resolveScopedKbIds(mounted, ['kb_1'])) === '["kb_1"]')
check('subset of mounted ids is honoured', JSON.stringify(resolveScopedKbIds(mounted, ['kb_2'])) === '["kb_2"]')
check('name-shaped id falls back to every mounted KB', JSON.stringify(resolveScopedKbIds(mounted, ['我的文档'])) === JSON.stringify(mounted))
check('mixed valid+invalid keeps the valid subset', JSON.stringify(resolveScopedKbIds(mounted, ['我的文档', 'kb_2'])) === '["kb_2"]')
check('omitted ids search every mounted KB', JSON.stringify(resolveScopedKbIds(mounted, undefined)) === JSON.stringify(mounted))
check('ids never widen the scope', resolveScopedKbIds(['kb_1'], ['kb_9']).every((id) => id === 'kb_1'))

// ── retrieval handler: fail-closed without a mount, before the sidecar ──
const root = mkdtempSync(join(tmpdir(), 'fatiao-kb-askscope-'))
const packDir = join(root, 'agent', 'plugins', 'knowledge')
mkdirSync(packDir, { recursive: true })
writeFileSync(
  join(packDir, 'plugin.json'),
  JSON.stringify({ id: 'knowledge', name: 'k', version: '1.0.0', api: 2, bricks: ['tools'], capabilities: { knowledge: true, retrieval: true } }),
)
const services = new Map()
let retrieval = null
const bridge = {
  slug: 'knowledge',
  require: async (id) => await import(id),
  registerTool: () => {},
  registerIpcChannel: () => {},
  registerService: (name, fn) => services.set(name, fn),
  registerRetrieval: (fn) => { retrieval = fn },
  onLifecycle: () => {},
  host: { call: async () => undefined },
}

try {
  const dispose = mod.register(bridge)
  check('retrieval handler registered', typeof retrieval === 'function')
  services.get('setDataRoot')({ root })
  const denied = await retrieval('sess-no-mount', { query: 'hello' })
  check('no mount → fail closed', denied?.ok === false && denied?.fatiaoCode === 'E_KB_NOT_FOUND', JSON.stringify(denied))
  check('no mount → message tells the user to @-pick', String(denied?.message ?? '').includes('未挂载'))

  // Mounted session but empty query → rejected by the argument gate, still no
  // sidecar boot (proves the gate order: args before sidecar).
  services.get('setKnowledgeScope')({ sessionId: 'sess-mounted', kbIds: ['kb_1'] })
  const badArgs = await retrieval('sess-mounted', { query: '' })
  check('mounted session + bad args → invalid params', badArgs?.ok === false && String(badArgs.message).includes('参数无效'), JSON.stringify(badArgs))
  // Unregistering the scope (run end) must close the door again.
  services.get('clearKnowledgeScope')({ sessionId: 'sess-mounted' })
  const afterClear = await retrieval('sess-mounted', { query: 'hello' })
  check('cleared scope → fail closed again', afterClear?.ok === false && afterClear?.fatiaoCode === 'E_KB_NOT_FOUND')
  dispose()
} finally {
  rmSync(root, { recursive: true, force: true })
}

console.log(failed === 0 ? 'askScope: all passed' : `askScope: ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)

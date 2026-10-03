#!/usr/bin/env node
/**
 * knowledge ask-gate selfcheck — run:
 *   node apps/desktop/resources/plugins/knowledge/askScope.selfcheck.mjs
 *
 * Locks the plugin.knowledge.ask contract as it is NOW (2026-09-29 design):
 * the knowledge pack keeps NO per-session state, so the request is not filtered
 * by any scope/jail — the one requirement is that the requested knowledge bases
 * EXIST.
 *   - kbIds is OPTIONAL; omitted (or an empty list) means "search every
 *     knowledge base";
 *   - a given kbId is honoured by id OR by exact name;
 *   - an unknown kbId fails the whole call with KB_NOT_FOUND, naming the
 *     available knowledge bases (so the model can retry in the same turn);
 *   - a store with no knowledge base at all → KB_NOT_FOUND '还没有任何知识库';
 *   - a malformed argument shape is rejected before the sidecar is touched.
 *
 * No python sidecar is started here: the readiness gate is replaced through the
 * module's documented test seam (__setSidecarEnsureForTest), so every path that
 * clears the KB gate reports the stub's message instead of booting uvicorn.
 */
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createMemoryFactory } from './kb-node/service/testDouble.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const mod = await import(join(HERE, 'backend.js'))
const SRC = readFileSync(join(HERE, 'backend.js'), 'utf8')

// The real runtime (kb-node store + embedder) is a separate lane; inject an
// in-memory runtime so this gate exercises the backend logic without it.
mod.__setKnowledgeFactoryForTest(createMemoryFactory())

let failed = 0
function check(label, cond, detail) {
  if (cond) console.log('PASS:', label)
  else {
    failed++
    console.error('FAIL:', label, detail !== undefined ? `| ${detail}` : '')
  }
}

const { parseSearchArgs, resolveAskKbIds } = mod.__askScope

// ── argument parsing: kbIds optional, malformed shapes still rejected ──
check('query alone is accepted (kbIds optional)', parseSearchArgs({ query: 'hi' })?.kbIds === undefined)
check('explicit ids pass through', JSON.stringify(parseSearchArgs({ query: 'hi', kbIds: ['kb_a'] })?.kbIds) === '["kb_a"]')
check('empty id list is treated as absent', parseSearchArgs({ query: 'hi', kbIds: [] })?.kbIds.length === 0)
check('non-array kbIds is rejected', parseSearchArgs({ query: 'hi', kbIds: 'kb_a' }) === null)
check('non-string ids are rejected', parseSearchArgs({ query: 'hi', kbIds: [1] }) === null)
check('empty-string ids are rejected', parseSearchArgs({ query: 'hi', kbIds: [''] }) === null)
check('>8 ids are rejected', parseSearchArgs({ query: 'hi', kbIds: ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i'] }) === null)
check('missing query is rejected', parseSearchArgs({ kbIds: ['kb_a'] }) === null)
check('bad limit is rejected', parseSearchArgs({ query: 'hi', limit: 0 }) === null)

// ── existence resolution: the KB index is the whole gate ──
const kbs = [
  { id: 'kb_1', name: 'Notes' },
  { id: 'kb_2', name: 'Papers' },
]
check('omitted kbIds ⇒ every knowledge base', JSON.stringify(resolveAskKbIds(undefined, kbs).kbIds) === '["kb_1","kb_2"]')
check('empty kbIds ⇒ every knowledge base', JSON.stringify(resolveAskKbIds([], kbs).kbIds) === '["kb_1","kb_2"]')
check('an existing id is honoured', JSON.stringify(resolveAskKbIds(['kb_2'], kbs).kbIds) === '["kb_2"]')
check('an existing name resolves to its id', JSON.stringify(resolveAskKbIds(['Papers'], kbs).kbIds) === '["kb_2"]')
check('duplicate refs collapse', JSON.stringify(resolveAskKbIds(['kb_1', 'Notes'], kbs).kbIds) === '["kb_1"]')
const unknown = resolveAskKbIds(['我的文档'], kbs)
check('an unknown ref fails the call', unknown.ok === false && unknown.fatiaoCode === 'E_KB_NOT_FOUND', JSON.stringify(unknown))
check('…with the 知识库不存在 wording', String(unknown.message).includes('知识库不存在'), unknown.message)
check('…naming every available knowledge base', String(unknown.message).includes('Notes') && String(unknown.message).includes('Papers'), unknown.message)
check('one unknown ref poisons a mixed list', resolveAskKbIds(['kb_1', 'nope'], kbs).ok === false)

// ── handler: register() + a real store, sidecar gate stubbed ──
const STUB = '知识库服务启动失败(stub)'
const root = mkdtempSync(join(tmpdir(), 'fatiao-kb-askscope-'))
const emptyRoot = mkdtempSync(join(tmpdir(), 'fatiao-kb-askscope-empty-'))
function seedCapability(dataRoot) {
  mkdirSync(join(dataRoot, 'agent', 'plugins', 'knowledge'), { recursive: true })
  writeFileSync(
    join(dataRoot, 'agent', 'plugins', 'knowledge', 'plugin.json'),
    JSON.stringify({ id: 'knowledge', name: 'k', version: '1.4.0', api: 2, bricks: ['tools'], capabilities: { knowledge: true, retrieval: true } }),
  )
}
seedCapability(root)
seedCapability(emptyRoot)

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
  mod.__setSidecarEnsureForTest(() => ({ ok: false, message: STUB, fatiaoCode: 'E_KB_BOOTSTRAP_FAILED' }))
  const dispose = mod.register(bridge)
  check('retrieval handler registered', typeof retrieval === 'function')
  check('no kbScope left in backend.js', !SRC.includes('kbScope'))
  for (const svc of ['setKnowledgeScope', 'clearKnowledgeScope', 'clearComposerScope', 'getKnowledgeScope']) {
    check(`scope service '${svc}' is gone`, services.get(svc) === undefined)
  }

  await services.get('initStore')({ dataRoot: root })
  await services.get('setDataRoot')({ root })
  const created = await services.get('kbCreate')({ name: 'Notes' })
  const notesId = created.id

  // existing KB (by id and by name) clears the gate and reaches the sidecar.
  const byId = await retrieval('sess-a', { query: 'hello', kbIds: [notesId] })
  check('existing kbId ⇒ not KB_NOT_FOUND', byId?.fatiaoCode !== 'E_KB_NOT_FOUND', JSON.stringify(byId))
  check('existing kbId ⇒ sidecar gate reached', String(byId?.message ?? '').includes(STUB), JSON.stringify(byId))
  const byName = await retrieval('sess-a', { query: 'hello', kbIds: ['Notes'] })
  check('existing KB name ⇒ sidecar gate reached', String(byName?.message ?? '').includes(STUB), JSON.stringify(byName))

  // no session at all — ask no longer requires one.
  const noSession = await retrieval(undefined, { query: 'hello' })
  check('ask works without a session', noSession?.fatiaoCode !== 'E_KB_NOT_FOUND', JSON.stringify(noSession))
  check('omitted kbIds ⇒ every knowledge base (gate cleared)', String(noSession?.message ?? '').includes(STUB), JSON.stringify(noSession))

  // unknown KB ⇒ the existence gate, BEFORE the sidecar.
  const missing = await retrieval('sess-a', { query: 'hello', kbIds: ['nope'] })
  check('unknown kbId ⇒ fail closed', missing?.ok === false && missing?.fatiaoCode === 'E_KB_NOT_FOUND', JSON.stringify(missing))
  check('unknown kbId ⇒ names the available knowledge bases', String(missing?.message ?? '').includes('Notes'), String(missing?.message ?? ''))
  check('unknown kbId ⇒ never reaches the sidecar', !String(missing?.message ?? '').includes(STUB))

  // malformed args are rejected before the KB gate.
  const badArgs = await retrieval('sess-a', { query: '' })
  check('bad args ⇒ invalid params', badArgs?.ok === false && String(badArgs.message).includes('参数无效'), JSON.stringify(badArgs))

  // a store with no knowledge base at all.
  await services.get('initStore')({ dataRoot: emptyRoot })
  await services.get('setDataRoot')({ root: emptyRoot })
  const noneOmitted = await retrieval('sess-b', { query: 'hello' })
  check('no KB at all ⇒ fail closed', noneOmitted?.ok === false && noneOmitted?.fatiaoCode === 'E_KB_NOT_FOUND', JSON.stringify(noneOmitted))
  check('no KB at all ⇒ 还没有任何知识库', String(noneOmitted?.message ?? '').includes('还没有任何知识库'), String(noneOmitted?.message ?? ''))
  check('no KB at all ⇒ never reaches the sidecar', !String(noneOmitted?.message ?? '').includes(STUB))
  const noneGiven = await retrieval('sess-b', { query: 'hello', kbIds: ['whatever'] })
  check('no KB at all + kbIds ⇒ the same failure', String(noneGiven?.message ?? '').includes('还没有任何知识库'), String(noneGiven?.message ?? ''))

  dispose()
} finally {
  mod.__setSidecarEnsureForTest(null)
  mod.__setKnowledgeFactoryForTest(null)
  rmSync(root, { recursive: true, force: true })
  rmSync(emptyRoot, { recursive: true, force: true })
}

console.log(failed === 0 ? 'askScope: all passed' : `askScope: ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)

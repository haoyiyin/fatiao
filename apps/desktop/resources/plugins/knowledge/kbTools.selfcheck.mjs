#!/usr/bin/env node
/**
 * knowledge kb tools + stateless ask selfcheck — run:
 *   node apps/desktop/resources/plugins/knowledge/kbTools.selfcheck.mjs
 *
 * Drives the REAL handlers registered by backend.js register(bridge) through a
 * stub bridge, so the contract the model and the host depend on is proven
 * without Electron, python or network:
 *
 *   kb      list / create / rename / delete / add-files / remove-file / files
 *           — KB name-or-id resolution (ids, exact names, unique substrings,
 *             ambiguity + not-found both list the available names), the import
 *             gate (unsupported ext / missing / >5MB / not a file), the
 *             non-blocking import (the file lands in the KB index with a status
 *             and is NOT registered twice) and the background note.
 *   ask     retrieve-only and STATELESS: the only gate is that the requested
 *           knowledge bases EXIST. Omitted/empty kbIds ⇒ search every knowledge
 *           base; a given id is honoured by id or by exact name; a KB that does
 *           not exist ⇒ {ok:false, fatiaoCode:'E_KB_NOT_FOUND'} naming the
 *           available knowledge bases; no knowledge base at all ⇒ the same code
 *           with '还没有任何知识库'. No session is required and NO scope service
 *           is registered any more (guards below fail if one comes back).
 *
 * The sidecar readiness gate is replaced through the module's documented test
 * seam (__setSidecarEnsureForTest) — a real bootstrap would be minutes of
 * network work. Everything else runs the production code path.
 */
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createMemoryFactory } from './kb-node/service/testDouble.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const mod = await import(pathToFileURL(join(HERE, 'backend.js')).href)
const SRC = readFileSync(join(HERE, 'backend.js'), 'utf8')

// The real kb-node runtime is a separate lane; inject an in-memory one so this
// gate drives the production tool/IPC code without loading a model.
mod.__setKnowledgeFactoryForTest(createMemoryFactory())

let passed = 0
let failed = 0
function check(label, cond, detail) {
  if (cond) {
    passed++
    console.log('PASS:', label)
  } else {
    failed++
    console.error('FAIL:', label, detail !== undefined ? `| ${JSON.stringify(detail)}` : '')
  }
}
function eq(label, actual, expected) {
  const a = JSON.stringify(actual)
  const e = JSON.stringify(expected)
  check(label, a === e, { expected: e, actual: a })
}
const delay = (ms) => new Promise((r) => setTimeout(r, ms))
async function until(fn, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await fn()) return true
    await delay(10)
  }
  return fn()
}

const root = mkdtempSync(join(tmpdir(), 'fatiao-kb-tools-'))
const rootEmpty = mkdtempSync(join(tmpdir(), 'fatiao-kb-empty-'))

// The pack's own capability gate scans <dataRoot>/agent/plugins/*/plugin.json.
function seedCapability(dataRoot) {
  mkdirSync(join(dataRoot, 'agent', 'plugins', 'knowledge'), { recursive: true })
  writeFileSync(
    join(dataRoot, 'agent', 'plugins', 'knowledge', 'plugin.json'),
    JSON.stringify({
      id: 'knowledge',
      name: 'k',
      version: '1.4.0',
      api: 2,
      bricks: ['tools'],
      capabilities: { knowledge: true, retrieval: true },
    }),
  )
}
seedCapability(root)
seedCapability(rootEmpty)

// ── stub bridge (host + sandbox surface the pack touches) ──
const tools = new Map()
const services = new Map()
const hostCalls = []
let retrieval = null
const bridge = {
  slug: 'knowledge',
  require: () => undefined,
  host: {
    call: async (name, args) => {
      hostCalls.push({ name, args })
      return null
    },
  },
  registerTool: (name, fn) => tools.set(name, fn),
  registerService: (name, fn) => services.set(name, fn),
  registerIpcChannel: () => {},
  registerRetrieval: (fn) => {
    retrieval = fn
  },
  onLifecycle: () => {},
  emitAgentEvent: () => {},
  askRaise: () => {},
  createChildSession: () => {},
}

const kbList = async () => services.get('kbList')({})
const kbOf = async (name) => (await kbList()).find((kb) => kb.name === name)
/** Put an already-ingested file into a KB through the store helpers. */
async function seedDoneFile(kbId, name) {
  const [file] = await services.get('kbAddFiles')({ kbId, files: [{ id: `f_${name}`, name, ext: 'md', size: 10 }] })
  await services.get('kbUpdateFile')({ kbId, fileId: file.id, patch: { status: 'done', chunks: 3 } })
  return file.id
}
async function tool(name, args, ctx) {
  return tools.get(name)(args, ctx)
}

try {
  const dispose = mod.register(bridge)
  check('register() returns a disposer', typeof dispose === 'function')
  check("kb tool registered as 'kb'", typeof tools.get('kb') === 'function')
  check('retrieval handler registered (the ask seat)', typeof retrieval === 'function')

  // ── statelessness guards: the whole mount/scope machinery is gone ────────
  check("no 'mount' tool is registered", tools.get('mount') === undefined)
  check("backend.js has no kbScope", !SRC.includes('kbScope'))
  check("backend.js has no KnowledgeScope symbol", !SRC.includes('KnowledgeScope'))
  check("backend.js never calls annotateMessage", !SRC.includes('annotateMessage'))
  for (const svc of ['setKnowledgeScope', 'clearKnowledgeScope', 'clearComposerScope', 'getKnowledgeScope']) {
    check(`service '${svc}' is NOT registered`, services.get(svc) === undefined)
  }
  const packTools = JSON.parse(readFileSync(join(HERE, 'tools.json'), 'utf8')).tools
  eq('tools.json declares only ask + kb', packTools.map((t) => t.name).sort(), ['ask', 'kb'])
  check("tools.json has no mount entry", !JSON.stringify(packTools).includes('plugin.knowledge.mount'))
  const askTool = packTools.find((t) => t.name === 'ask')
  eq('ask stays a retrieval tool (kind/seat unchanged)', askTool.kind, 'retrieval')
  check('ask is stateless: kbIds optional ⇒ search every knowledge base', String(askTool.description).includes('kbIds is optional'))
  check('ask points the model at kb action=list for the names', String(askTool.description).includes('action list'))
  check('ask never claims the KBs are attached to the session', !/attached to (the|this) session/i.test(String(askTool.description)))
  const appendix = JSON.parse(readFileSync(join(HERE, 'plugin.json'), 'utf8')).capabilities.promptAppendix.template
  check('promptAppendix no longer advertises a mount tool', !appendix.includes('plugin.knowledge.mount'))
  check('promptAppendix no longer mentions @', !appendix.includes('@'))
  check('promptAppendix says kbIds is optional', appendix.includes('kbIds is optional'))

  // ── R3: a scanned PDF has its own code + its own actionable sentence ───────
  // (Reading backend.js source keeps this gate electron-free; reverting the
  // mapping — or the locale keys — must turn it red.)
  check(
    'backend.js maps E_KB_PDF_NO_TEXT to the scan sentence',
    /code === 'E_KB_PDF_NO_TEXT'\) return '这份 PDF 是扫描件/.test(SRC),
  )
  const locales = JSON.parse(readFileSync(join(HERE, 'locales.json'), 'utf8'))
  check(
    'locales carry kb.err.E_KB_PDF_NO_TEXT in zh and en',
    ['zh', 'en'].every((l) => typeof locales[l]?.['kb.err.E_KB_PDF_NO_TEXT'] === 'string' && locales[l]['kb.err.E_KB_PDF_NO_TEXT'].length > 0),
    ['zh', 'en'].filter((l) => !locales[l]?.['kb.err.E_KB_PDF_NO_TEXT']),
  )
  check(
    'the scan sentence is not the generic parse-failure wording',
    locales.zh['kb.err.E_KB_PDF_NO_TEXT'] !== locales.zh['kb.err.E_KB_PARSE_FAILED'],
  )

  await services.get('initStore')({ dataRoot: root })
  await services.get('setDataRoot')({ root })

  const ctx = { sessionId: 's1', runId: 'r1', seat: 'main', cwd: root }

  // ── kb: list / create ────────────────────────────────────────────────────
  const empty = await tool('kb', { action: 'list' }, ctx)
  check('list on an empty store → ok', empty.ok === true, empty)
  eq('list on an empty store returns no KBs', empty.kbs, [])
  check('list on an empty store suggests create', String(empty.note ?? '').includes('create'))

  const noAction = await tool('kb', {}, ctx)
  check('missing action → actionable failure', noAction.ok === false && String(noAction.message).includes('action'))
  const badAction = await tool('kb', { action: 'nope' }, ctx)
  check('unknown action → actionable failure', badAction.ok === false && String(badAction.message).includes('list'))

  const noName = await tool('kb', { action: 'create' }, ctx)
  check('create without name → failure', noName.ok === false && String(noName.message).includes('name'))

  const created = await tool('kb', { action: 'create', name: 'Notes' }, ctx)
  check('create → ok with id + name', created.ok === true && !!created.kb?.id && created.kb.name === 'Notes', created)
  const notesId = created.kb.id

  const listed = await tool('kb', { action: 'list', 'include-files': true }, ctx)
  eq('list contains the created KB', listed.kbs.map((k) => k.name), ['Notes'])
  eq('list reports 0 files / not ingested yet', [listed.kbs[0].files, listed.kbs[0].ingested], [0, false])
  eq('include-files returns an empty file list', listed.kbs[0].fileList, [])

  const dup = await tool('kb', { action: 'create', name: 'Notes' }, ctx)
  check('duplicate create → failure naming the existing id', dup.ok === false && String(dup.message).includes(notesId))
  const spaced = await tool('kb', { action: 'create', name: '  Spaced\n Name ' }, ctx)
  eq('KB names are sanitized on write', spaced.kb?.name, 'Spaced Name')
  await tool('kb', { action: 'delete', kb: 'Spaced Name' }, ctx)

  // ── kb: add-files import gate (rejections, never an exception) ───────────
  writeFileSync(join(root, 'sample.md'), '# sample\n'.repeat(20), 'utf8')
  writeFileSync(join(root, 'bad.exe'), 'MZ', 'utf8')
  writeFileSync(join(root, 'big.md'), Buffer.alloc(5 * 1024 * 1024 + 1))
  mkdirSync(join(root, 'folder.md'), { recursive: true })

  const rejected = await tool(
    'kb',
    {
      action: 'add-files',
      kb: 'Notes',
      paths: ['bad.exe', 'missing.md', 'big.md', 'folder.md'].join('\n'),
    },
    ctx,
  )
  check('nothing accepted → {ok:false} with a message', rejected.ok === false && typeof rejected.message === 'string')
  check('unsupported extension reported', String(rejected.message).includes('不支持的文件格式'))
  check('missing path reported', String(rejected.message).includes('不存在'))
  check('missing path names the resolved absolute path (self-correcting)', String(rejected.message).includes(join(root, 'missing.md')))
  check('oversize reported (5MB cap)', String(rejected.message).includes('5MB'))
  check('non-file reported', String(rejected.message).includes('不是一个文件'))
  eq('rejections are also structured', rejected.rejected.length, 4)
  check('rejected batch registered nothing', (await kbOf('Notes')).files.length === 0)

  // ── kb: add-files happy path → index + status, non-blocking ──────────────
  // Seam: the readiness gate answers "sidecar unavailable" after 200ms, so the
  // import is observably PENDING first and then lands an error status in the
  // index — the same write path a real (slow) bootstrap takes. The same seam
  // keeps the ask paths below from ever booting python.
  mod.__setSidecarEnsureForTest(
    () => new Promise((r) => setTimeout(() => r({ ok: false, message: '知识库服务启动失败', fatiaoCode: 'E_KB_BOOTSTRAP_FAILED' }), 200)),
  )
  const inflight = tool(
    'kb',
    { action: 'add-files', kb: notesId, paths: 'sample.md\nbad.exe' },
    { ...ctx, cwd: root },
  )
  await delay(60)
  const midFiles = (await kbOf('Notes')).files
  eq('import registers the file in the KB index exactly once', midFiles.map((f) => f.name), ['sample.md'])
  eq('the file is pending while the import runs', midFiles[0].status, 'pending')

  const imported = await inflight
  check('add-files → ok with a per-file outcome', imported.ok === true && Array.isArray(imported.files), imported)
  eq('one accepted file reported', imported.files.length, 1)
  eq('accepted file carries its path + fileId', [imported.files[0].path, !!imported.files[0].fileId], ['sample.md', true])
  // D4: the import returns as soon as the file is registered — parsing, readiness
  // and embedding all run off the request path, so the row is still pending here.
  eq('the import returns before ingest finishes (non-blocking)', imported.files[0].status, 'pending')
  check('add-files tells the model the file is still ingesting', String(imported.note ?? '').includes('后台'), imported.note)
  eq('rejected path comes back as a warning', imported.warnings.length, 1)
  const settled = await until(async () => (await kbOf('Notes')).files[0]?.status === 'error')
  check('the background ingest settles the file row', settled)
  check('the failure reason reaches the KB index', String((await kbOf('Notes')).files[0].error).includes('知识库服务启动失败'), (await kbOf('Notes')).files[0])
  const sampleFileId = (await kbOf('Notes')).files[0].id
  eq('fileId reported to the model is the index id', imported.files[0].fileId, sampleFileId)

  // ── kb: files / remove-file / rename ────────────────────────────────────
  const filesAction = await tool('kb', { action: 'files', kb: 'Not' }, ctx)
  check('a unique name substring resolves the KB', filesAction.ok === true && filesAction.kb.name === 'Notes')
  eq('files lists id/name/status', filesAction.files.map((f) => [f.id, f.name, f.status]), [[sampleFileId, 'sample.md', 'error']])
  eq('files reports not ingested while nothing is done', filesAction.ingested, false)

  const unknownKb = await tool('kb', { action: 'files', kb: 'Nothing here' }, ctx)
  check('unknown KB → failure', unknownKb.ok === false)
  check('unknown KB failure lists the available names', String(unknownKb.message).includes('Notes'), unknownKb.message)

  const badFileId = await tool('kb', { action: 'remove-file', kb: 'Notes', 'file-id': 'nope' }, ctx)
  check('remove-file with an unknown file id → failure', badFileId.ok === false && String(badFileId.message).includes('files'))
  const removedFile = await tool('kb', { action: 'remove-file', kb: 'Notes', 'file-id': sampleFileId }, ctx)
  check('remove-file → ok + removed', removedFile.ok === true && removedFile.removed === true, removedFile)
  eq('remove-file emptied the KB', (await kbOf('Notes')).files.length, 0)

  const renamed = await tool('kb', { action: 'rename', kb: 'Not', name: 'Notes 2' }, ctx)
  check('rename → ok', renamed.ok === true && renamed.kb.name === 'Notes 2', renamed)
  eq('rename is visible in the store', (await kbOf('Notes 2'))?.id, notesId)
  const badRename = await tool('kb', { action: 'rename', kb: 'Notes 2', name: '' }, ctx)
  check('rename without a new name → failure', badRename.ok === false)

  // ── ask: argument gate (no session, no scope — args before the sidecar) ──
  const badArgs = await retrieval('s1', { query: '' })
  check('empty query → invalid params', badArgs.ok === false && String(badArgs.message).includes('参数无效'), badArgs)
  const badKbIds = await retrieval('s1', { query: 'hello', kbIds: 'Notes 2' })
  check('a non-array kbIds → invalid params', badKbIds.ok === false && String(badKbIds.message).includes('参数无效'), badKbIds)
  const noKbIdsAtAll = await retrieval(undefined, { query: 'hello' })
  check('ask works with NO session at all (scope is gone)', noKbIdsAtAll.ok === false && String(noKbIdsAtAll.message).includes('知识库服务启动失败'), noKbIdsAtAll)

  // ── ask: existence is the ONLY requirement ──────────────────────────────
  await seedDoneFile(notesId, 'seeded.md')
  check('store helper marks the KB ingested', (await services.get('kbIsIngested')({ kbId: notesId })) === true)

  const byId = await retrieval('s1', { query: 'hello', kbIds: [notesId] })
  check('an existing kbId passes the gate (reaches the sidecar)', byId.ok === false && String(byId.message).includes('知识库服务启动失败'), byId)
  check('an existing kbId never reports KB_NOT_FOUND', byId.fatiaoCode !== 'E_KB_NOT_FOUND', byId)

  const byName = await retrieval('s1', { query: 'hello', kbIds: ['Notes 2'] })
  check('an existing KB name is accepted too', byName.ok === false && String(byName.message).includes('知识库服务启动失败'), byName)

  const omitted = await retrieval('s1', { query: 'hello' })
  check('omitted kbIds searches every knowledge base (no KB_NOT_FOUND)', omitted.fatiaoCode !== 'E_KB_NOT_FOUND', omitted)
  const emptyList = await retrieval('s1', { query: 'hello', kbIds: [] })
  check('an empty kbIds list searches every knowledge base', emptyList.fatiaoCode !== 'E_KB_NOT_FOUND', emptyList)

  const missing = await retrieval('s1', { query: 'hello', kbIds: ['NoSuchBase'] })
  check('an unknown kbId → KB_NOT_FOUND', missing.ok === false && missing.fatiaoCode === 'E_KB_NOT_FOUND', missing)
  check('…the message says the KB does not exist', String(missing.message).includes('知识库不存在'), missing.message)
  check('…and lists the available names', String(missing.message).includes('Notes 2'), missing.message)
  const mixed = await retrieval('s1', { query: 'hello', kbIds: [notesId, 'NoSuchBase'] })
  check('one unknown entry in the list still fails the call', mixed.fatiaoCode === 'E_KB_NOT_FOUND', mixed)

  // ── ask with (almost) no knowledge base ─────────────────────────────────
  const second = await tool('kb', { action: 'create', name: 'Second' }, ctx)
  const secondId = second.kb.id
  const deleted = await tool('kb', { action: 'delete', kb: 'Second' }, ctx)
  check('delete → ok', deleted.ok === true && deleted.removed === true, deleted)
  const deletedAsk = await retrieval('s1', { query: 'hello', kbIds: [secondId] })
  check('a deleted KB is simply gone → KB_NOT_FOUND', deletedAsk.fatiaoCode === 'E_KB_NOT_FOUND', deletedAsk)
  check('…naming what is still available', String(deletedAsk.message).includes('Notes 2'), deletedAsk.message)
  eq('deleted KB is gone from list', (await tool('kb', { action: 'list' }, ctx)).kbs.map((k) => k.name), ['Notes 2'])
  const deleteAgain = await tool('kb', { action: 'delete', kb: 'Second' }, ctx)
  check('deleting an unknown KB → failure', deleteAgain.ok === false)

  // A store with no knowledge base at all.
  await services.get('initStore')({ dataRoot: rootEmpty })
  await services.get('setDataRoot')({ root: rootEmpty })
  const noneOmitted = await retrieval('s1', { query: 'hello' })
  check('no knowledge base at all → KB_NOT_FOUND', noneOmitted.ok === false && noneOmitted.fatiaoCode === 'E_KB_NOT_FOUND', noneOmitted)
  check('…with the plain "还没有任何知识库" wording', String(noneOmitted.message).includes('还没有任何知识库'), noneOmitted.message)
  const noneGiven = await retrieval('s1', { query: 'hello', kbIds: ['anything'] })
  check('no knowledge base at all + kbIds → the same failure', String(noneGiven.message).includes('还没有任何知识库'), noneGiven)

  dispose()
} finally {
  mod.__setSidecarEnsureForTest(null)
  mod.__setKnowledgeFactoryForTest(null)
  rmSync(root, { recursive: true, force: true })
  rmSync(rootEmpty, { recursive: true, force: true })
}

console.log(failed === 0 ? `kbTools: all passed (${passed})` : `kbTools: ${failed} failed, ${passed} passed`)
process.exit(failed === 0 ? 0 : 1)

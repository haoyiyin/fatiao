#!/usr/bin/env node
/**
 * knowledge kb/mount tools selfcheck — run:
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
 *   mount   attach / detach / list — requires a session, refuses a KB with no
 *           ingested file with the product wording, attaches additively (the
 *           composer @ pick is never dropped), detaches/clears only the chat
 *           part, and echoes the @KB chip through host.call('annotateMessage').
 *   scope   getKnowledgeScope returns EXACTLY [{id,name}] (sanitized), [] when
 *           unmounted/invalid/unknown session, drops stale ids (a deleted KB)
 *           from the answer AND from the retrieval jail, and merges composer +
 *           chat so an @-send cannot wipe a chat mount.
 *
 * The sidecar readiness gate is replaced through the module's documented test
 * seam (__setSidecarEnsureForTest) — a real bootstrap would be minutes of
 * network work. Everything else runs the production code path.
 */
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const mod = await import(pathToFileURL(join(HERE, 'backend.js')).href)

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

const KB_NOT_INGESTED = '知识库尚未入库文档，请先上传文件'
const root = mkdtempSync(join(tmpdir(), 'fatiao-kb-tools-'))

// The pack's own capability gate scans <dataRoot>/agent/plugins/*/plugin.json.
mkdirSync(join(root, 'agent', 'plugins', 'knowledge'), { recursive: true })
writeFileSync(
  join(root, 'agent', 'plugins', 'knowledge', 'plugin.json'),
  JSON.stringify({
    id: 'knowledge',
    name: 'k',
    version: '1.3.0',
    api: 2,
    bricks: ['tools'],
    capabilities: { knowledge: true, retrieval: true },
  }),
)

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

const kbList = () => services.get('kbList')({})
const kbOf = (name) => kbList().find((kb) => kb.name === name)
/** Put an already-ingested file into a KB through the store helpers. */
function seedDoneFile(kbId, name) {
  const [file] = services.get('kbAddFiles')({ kbId, files: [{ id: `f_${name}`, name, ext: 'md', size: 10 }] })
  services.get('kbUpdateFile')({ kbId, fileId: file.id, patch: { status: 'done', chunks: 3 } })
  return file.id
}
async function tool(name, args, ctx) {
  return tools.get(name)(args, ctx)
}
const scopeOf = (sessionId) => services.get('getKnowledgeScope')({ sessionId })

try {
  const dispose = mod.register(bridge)
  check('register() returns a disposer', typeof dispose === 'function')
  check("kb tool registered as 'kb'", typeof tools.get('kb') === 'function')
  check("mount tool registered as 'mount'", typeof tools.get('mount') === 'function')
  check("service 'getKnowledgeScope' registered", typeof services.get('getKnowledgeScope') === 'function')

  services.get('initStore')({ dataRoot: root })
  services.get('setDataRoot')({ root })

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
  check('rejected batch registered nothing', kbOf('Notes').files.length === 0)

  // ── kb: add-files happy path → index + status, non-blocking ──────────────
  // Seam: the readiness gate answers "sidecar unavailable" after 200ms, so the
  // import is observably PENDING first and then lands an error status in the
  // index — the same write path a real (slow) bootstrap takes.
  mod.__setSidecarEnsureForTest(
    () => new Promise((r) => setTimeout(() => r({ ok: false, message: '知识库服务启动失败', fatiaoCode: 'E_KB_BOOTSTRAP_FAILED' }), 200)),
  )
  const inflight = tool(
    'kb',
    { action: 'add-files', kb: notesId, paths: 'sample.md\nbad.exe' },
    { ...ctx, cwd: root },
  )
  await delay(60)
  const midFiles = kbOf('Notes').files
  eq('import registers the file in the KB index exactly once', midFiles.map((f) => f.name), ['sample.md'])
  eq('the file is pending while the import runs', midFiles[0].status, 'pending')

  const imported = await inflight
  check('add-files → ok with a per-file outcome', imported.ok === true && Array.isArray(imported.files), imported)
  eq('one accepted file reported', imported.files.length, 1)
  eq('accepted file carries its path + fileId', [imported.files[0].path, !!imported.files[0].fileId], ['sample.md', true])
  eq('accepted file reports the ingest failure', imported.files[0].status, 'error')
  check('the failure reason reaches the model', String(imported.files[0].error).includes('知识库服务启动失败'), imported.files[0])
  eq('rejected path comes back as a warning', imported.warnings.length, 1)
  eq('the KB index holds the final status', kbOf('Notes').files[0].status, 'error')
  const sampleFileId = kbOf('Notes').files[0].id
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
  eq('remove-file emptied the KB', kbOf('Notes').files.length, 0)

  const renamed = await tool('kb', { action: 'rename', kb: 'Not', name: 'Notes 2' }, ctx)
  check('rename → ok', renamed.ok === true && renamed.kb.name === 'Notes 2', renamed)
  eq('rename is visible in the store', kbOf('Notes 2')?.id, notesId)
  const badRename = await tool('kb', { action: 'rename', kb: 'Notes 2', name: '' }, ctx)
  check('rename without a new name → failure', badRename.ok === false)

  // ── mount: session requirement + attach gates ───────────────────────────
  const noSession = await tool('mount', { action: 'attach', kbs: 'Notes 2' }, undefined)
  check('attach without ctx → fail closed', noSession.ok === false && String(noSession.message).includes('会话'), noSession)
  const nullSession = await tool('mount', { action: 'list' }, { sessionId: null, seat: 'main' })
  check('list with a null sessionId → fail closed', nullSession.ok === false && String(nullSession.message).includes('会话'))

  const notIngested = await tool('mount', { action: 'attach', kbs: 'Notes 2' }, ctx)
  check('attach of a KB with no ingested file → refused', notIngested.ok === false)
  check('refusal uses the product wording', String(notIngested.message).startsWith(KB_NOT_INGESTED), notIngested.message)

  const unknownMount = await tool('mount', { action: 'attach', kbs: 'Nope' }, ctx)
  check('attach of an unknown KB → failure', unknownMount.ok === false)
  check('unknown KB failure lists the names', String(unknownMount.message).includes('Notes 2'), unknownMount.message)
  eq('unknown KB stays unmounted', await scopeOf('s1'), [])

  const noKbs = await tool('mount', { action: 'attach' }, ctx)
  check('attach without kbs → failure', noKbs.ok === false && String(noKbs.message).includes('kbs'))

  // ── mount: attach the ingested KB ───────────────────────────────────────
  const seeded = seedDoneFile(notesId, 'seeded.md')
  check('store helper marks the KB ingested', services.get('kbIsIngested')({ kbId: notesId }) === true)
  const attached = await tool('mount', { action: 'attach', kbs: 'notes 2' }, ctx)
  check('attach of an ingested KB (case-insensitive name) → ok', attached.ok === true, attached)
  eq('attach reports the added KB', attached.added, [{ id: notesId, name: 'Notes 2' }])
  eq('attach returns the attached list with names + source', attached.attached, [
    { id: notesId, name: 'Notes 2', source: 'chat' },
  ])

  const annotation = hostCalls.find((c) => c.name === 'annotateMessage')
  check('attach echoes the @KB chip through host.call', !!annotation, hostCalls)
  eq('annotation target/session/runId', [annotation.args.target, annotation.args.sessionId, annotation.args.runId], [
    'user',
    's1',
    'r1',
  ])
  eq('annotation renders the composer chip shape', annotation.args.annotation, {
    kind: 'kb',
    items: [{ id: notesId, label: 'Notes 2', prefix: '@' }],
  })

  // ── getKnowledgeScope contract ──────────────────────────────────────────
  const scope = await scopeOf('s1')
  check('getKnowledgeScope returns a bare array', Array.isArray(scope), scope)
  eq('getKnowledgeScope element shape is exactly {id,name}', Object.keys(scope[0]).sort(), ['id', 'name'])
  eq('getKnowledgeScope entry', scope, [{ id: notesId, name: 'Notes 2' }])
  eq('getKnowledgeScope for an unknown session → []', await scopeOf('nope'), [])
  eq('getKnowledgeScope without a session → []', await scopeOf(undefined), [])
  eq('getKnowledgeScope with a non-string session → []', await scopeOf(42), [])

  const mountList = await tool('mount', { action: 'list' }, ctx)
  eq('mount list shows the chat mount', mountList.attached, [{ id: notesId, name: 'Notes 2', source: 'chat' }])

  // ── retrieval jail sees the chat mount (no '未挂载' anymore) ──────────────
  const asked = await retrieval('s1', { query: 'hello' })
  check('ask with a chat-mounted KB passes the jail', asked.ok === false && !String(asked.message).includes('未挂载'), asked)
  check('ask reached the sidecar gate instead', String(asked.message).includes('知识库服务启动失败'), asked)

  // ── mount: detach / all ────────────────────────────────────────────────
  const detached = await tool('mount', { action: 'detach', kbs: 'Notes 2' }, ctx)
  check('detach → ok + removed', detached.ok === true && detached.removed.length === 1, detached)
  eq('detach emptied the scope', detached.attached, [])
  eq('getKnowledgeScope after detach → []', await scopeOf('s1'), [])

  await tool('mount', { action: 'attach', kbs: 'Notes 2' }, ctx)
  const detachAll = await tool('mount', { action: 'detach', all: true }, ctx)
  check('detach all=true → ok', detachAll.ok === true && detachAll.attached.length === 0, detachAll)
  eq('detach all cleared the scope', await scopeOf('s1'), [])

  const detachNothing = await tool('mount', { action: 'detach', kbs: 'Notes 2' }, ctx)
  check('detach of an unmounted KB → failure', detachNothing.ok === false, detachNothing)

  // ── split scope: composer (@) + chat must merge, never clobber ───────────
  const second = await tool('kb', { action: 'create', name: 'Second' }, ctx)
  const secondId = second.kb.id
  seedDoneFile(secondId, 'second.md')

  services.get('setKnowledgeScope')({ sessionId: 's2', kbIds: [notesId] })
  const attachSecond = await tool('mount', { action: 'attach', kbs: 'Second' }, { ...ctx, sessionId: 's2' })
  check('attach on a session that already has an @ pick → ok', attachSecond.ok === true, attachSecond)
  eq('composer + chat both attached', attachSecond.attached, [
    { id: notesId, name: 'Notes 2', source: 'composer' },
    { id: secondId, name: 'Second', source: 'chat' },
  ])
  eq('getKnowledgeScope merges composer first, then chat', await scopeOf('s2'), [
    { id: notesId, name: 'Notes 2' },
    { id: secondId, name: 'Second' },
  ])

  // The host REPLACES the composer part at every run start — the chat mount
  // must survive that.
  services.get('setKnowledgeScope')({ sessionId: 's2', kbIds: [notesId] })
  eq('an @-send does not drop the chat mount', await scopeOf('s2'), [
    { id: notesId, name: 'Notes 2' },
    { id: secondId, name: 'Second' },
  ])

  const detachSecond = await tool('mount', { action: 'detach', kbs: 'Second' }, { ...ctx, sessionId: 's2' })
  eq('detaching the chat mount leaves the composer pick', await scopeOf('s2'), [{ id: notesId, name: 'Notes 2' }])
  check('detach result keeps the composer entry', detachSecond.attached.length === 1, detachSecond)

  const detachComposer = await tool('mount', { action: 'detach', kbs: 'Notes 2' }, { ...ctx, sessionId: 's2' })
  check('detaching an @-mounted KB → ok but tells the model it is the user\'s @', detachComposer.ok === true, detachComposer)
  check('…and names the composer source in the message', String(detachComposer.note ?? '').includes('@'), detachComposer)
  eq('the @ pick stays attached', await scopeOf('s2'), [{ id: notesId, name: 'Notes 2' }])

  services.get('clearKnowledgeScope')({ sessionId: 's2' })
  eq('clearKnowledgeScope drops both parts', await scopeOf('s2'), [])
  const afterClear = await retrieval('s2', { query: 'hello' })
  check('cleared scope → ask fails closed again', afterClear.ok === false && String(afterClear.message).includes('未挂载'), afterClear)

  // ── run end: the host clears the COMPOSER part only ─────────────────────
  // The @ pick is per-send (the renderer re-sends its own list on the next
  // message), while a chat mount has to outlive the run that created it — so
  // agentIpc's run-end cleanup calls clearComposerScope, never
  // clearKnowledgeScope. Getting this wrong un-mounts a KB one turn later.
  check("service 'clearComposerScope' registered", typeof services.get('clearComposerScope') === 'function')
  services.get('setKnowledgeScope')({ sessionId: 's2', kbIds: [notesId] })
  await tool('mount', { action: 'attach', kbs: 'Second' }, { ...ctx, sessionId: 's2' })
  services.get('clearComposerScope')({ sessionId: 's2' })
  eq('run end drops the @ pick but keeps the chat mount', await scopeOf('s2'), [{ id: secondId, name: 'Second' }])
  const afterRunEnd = await retrieval('s2', { query: 'hello' })
  check('run end: the chat mount stays searchable (no 未挂载)', afterRunEnd.ok === false && !String(afterRunEnd.message).includes('未挂载'), afterRunEnd)
  const keepAttached = await tool('mount', { action: 'list' }, { ...ctx, sessionId: 's2' })
  eq('run end: mount list shows the chat source only', keepAttached.attached, [{ id: secondId, name: 'Second', source: 'chat' }])
  services.get('clearComposerScope')({ sessionId: 's2' })
  eq('a second run end is idempotent', await scopeOf('s2'), [{ id: secondId, name: 'Second' }])
  services.get('clearComposerScope')({ sessionId: 'nope' })
  check('clearComposerScope on an unknown session is a silent no-op', true)
  // With nothing left in the chat part the entry is dropped entirely, so the
  // Map cannot grow one dead entry per session forever.
  services.get('setKnowledgeScope')({ sessionId: 's4', kbIds: [notesId] })
  services.get('clearComposerScope')({ sessionId: 's4' })
  eq('run end with no chat mount drops the entry', await scopeOf('s4'), [])

  // ── stale ids: a deleted KB must disappear from prompt + jail ────────────
  await tool('mount', { action: 'attach', kbs: 'Second' }, { ...ctx, sessionId: 's3' })
  eq('s3 mounted Second', await scopeOf('s3'), [{ id: secondId, name: 'Second' }])
  const deleted = await tool('kb', { action: 'delete', kb: 'Second' }, ctx)
  check('delete → ok', deleted.ok === true && deleted.removed === true, deleted)
  eq('a deleted KB is dropped from getKnowledgeScope', await scopeOf('s3'), [])
  const stillMounted = await retrieval('s3', { query: 'hello' })
  check('a deleted KB is pruned from the retrieval jail', stillMounted.ok === false && String(stillMounted.message).includes('未挂载'), stillMounted)
  eq('deleted KB is gone from list', (await tool('kb', { action: 'list' }, ctx)).kbs.map((k) => k.name), ['Notes 2'])
  const deleteAgain = await tool('kb', { action: 'delete', kb: 'Second' }, ctx)
  check('deleting an unknown KB → failure', deleteAgain.ok === false)

  const mountUnknownAction = await tool('mount', { action: 'nope' }, ctx)
  check('mount unknown action → failure', mountUnknownAction.ok === false && String(mountUnknownAction.message).includes('attach'))

  dispose()
} finally {
  mod.__setSidecarEnsureForTest(null)
  rmSync(root, { recursive: true, force: true })
}

console.log(failed === 0 ? `kbTools: all passed (${passed})` : `kbTools: ${failed} failed, ${passed} passed`)
process.exit(failed === 0 ? 0 : 1)

#!/usr/bin/env node
/**
 * search/searchIndex selfcheck — run:
 *   node --import tsx apps/desktop/src/main/search/searchIndex.selfcheck.mjs
 *
 * WHY (behaviour gate): the host index is SQLite + FTS5 with our own bigram token
 * stream. This runs the REAL open/refresh/query path against a real temp DB and
 * proves, in order: CJK substring retrieval, latin retrieval, session-title hits,
 * artifact-body hits, kind filters, the incremental rule (unchanged mtime does
 * not re-read; changed mtime does; dropped file is removed), and that a query
 * full of FTS/sql punctuation is data, never syntax. Transcript discovery is
 * injected (no real session files needed); the DB and query layers are not.
 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

const search = await import('./index.ts')
const store = await import('../session/store.ts')

let passed = 0
let failed = 0
function check(label, cond, detail) {
  if (cond) {
    passed++
    console.log(`PASS: ${label}`)
  } else {
    failed++
    console.error(`FAIL: ${label}${detail === undefined ? '' : ` — ${detail}`}`)
  }
}

const dataRoot = mkdtempSync(join(tmpdir(), 'fatiao-search-idx-'))

function messageIds(result) {
  return result.items.filter((h) => h.kind === 'message').map((h) => h.messageId)
}
function artifactIds(result) {
  return result.items.filter((h) => h.kind === 'artifact').map((h) => h.artifactId)
}

let ok = false
async function main() {
  ok = search.openSearchIndex(dataRoot)
  check('[0] openSearchIndex returns true (sqlite loads)', ok === true)
  if (!ok) return
  store.setSessionsDataRoot(dataRoot)
  store.ensureSessionDir('sess-alpha', '季度报告 alpha')
  store.ensureSessionDir('sess-beta', 'monthly digest')

  const msgsA = [
    { id: 'm1', role: 'assistant', text: '我们完成了季度报告的整理', createdAt: 1 },
    { id: 'm2', role: 'user', text: 'Hello World from alpha', createdAt: 2 },
  ]
  const msgsB = [{ id: 'b1', role: 'assistant', text: '月度总结与计划', createdAt: 3 }]
  const files = {
    '/tmp/search-a.jsonl': msgsA,
    '/tmp/search-b.jsonl': msgsB,
  }
  const sources = [
    { filePath: '/tmp/search-a.jsonl', sessionDir: '/tmp/sa', sessionId: 'sess-alpha', mtimeMs: 1000, size: 10 },
    { filePath: '/tmp/search-b.jsonl', sessionDir: '/tmp/sb', sessionId: 'sess-beta', mtimeMs: 1000, size: 10 },
  ]
  let reads = 0
  const readMessages = async (f) => {
    reads++
    return files[f.filePath] ?? []
  }

  const artMetas = [
    { id: 'art1', sessionId: 'sess-alpha', format: 'document', title: '季度文档', updatedAt: 500 },
  ]
  let artLoads = 0
  const loadArtifactDoc = async (id) => {
    artLoads++
    if (id !== 'art1') return null
    return {
      id: 'art1',
      sessionId: 'sess-alpha',
      format: 'document',
      title: '季度文档',
      updatedAt: 500,
      content: { markdown: '合同条款与金额 100 万' },
    }
  }

  const r1 = await search.refreshSearchIndex({ sources, readMessages, artifactMetas: artMetas, loadArtifactDoc })
  check('[1] first refresh indexes both transcripts', r1.indexed.length === 2, JSON.stringify(r1))
  check('[1] first refresh indexed the artifact', r1.artifacts === 1, JSON.stringify(r1))
  {
    const st1 = search.searchStatus()
    check('[1] status reports file + message counts', st1.files === 2 && st1.messages >= 3, JSON.stringify(st1))
  }

  // ── CJK substring ──
  const qCjk = search.querySearchIndex({ query: '季度' })
  check('[2] CJK query finds the message', messageIds(qCjk).includes('m1'), JSON.stringify(messageIds(qCjk)))
  check('[2] CJK query finds the session title', qCjk.items.some((h) => h.kind === 'session' && h.sessionId === 'sess-alpha'))
  const qSub = search.querySearchIndex({ query: '季度报告', kinds: ['message'] })
  check('[2] CJK multi-char as substring', messageIds(qSub).includes('m1'))
  const qSingle = search.querySearchIndex({ query: '报', kinds: ['message'] })
  check('[2] single CJK char substring path hits', messageIds(qSingle).includes('m1'), JSON.stringify(messageIds(qSingle)))
  check('[2] CJK query does not hit unrelated session title', !qCjk.items.some((h) => h.sessionId === 'sess-beta'))

  // ── latin ──
  const qLatin = search.querySearchIndex({ query: 'world', kinds: ['message'] })
  check('[3] latin word finds the message', messageIds(qLatin).includes('m2'), JSON.stringify(messageIds(qLatin)))
  check('[3] latin word does not match unrelated text', !messageIds(qLatin).includes('b1'))

  // ── artifact body ──
  const qArt = search.querySearchIndex({ query: '合同', kinds: ['artifact'] })
  check('[4] artifact body is searchable', artifactIds(qArt).includes('art1'), JSON.stringify(artifactIds(qArt)))
  const qMsgOnly = search.querySearchIndex({ query: '合同', kinds: ['message'] })
  check('[4] kind filter excludes artifact from message search', !artifactIds(qMsgOnly).includes('art1'))
  const qArtOnly = search.querySearchIndex({ query: '季度', kinds: ['artifact'] })
  check('[4] kind filter includes artifact for its title', artifactIds(qArtOnly).includes('art1'))
  check('[4] artifact hit carries format + session', qArt.items[0].format === 'document' && qArt.items[0].sessionId === 'sess-alpha')

  // ── incremental ──
  const readsBefore = reads
  const artBefore = artLoads
  const r2 = await search.refreshSearchIndex({ sources, readMessages, artifactMetas: artMetas, loadArtifactDoc })
  check('[5] unchanged mtime means zero re-reads', reads === readsBefore, `reads ${readsBefore} -> ${reads}`)
  check('[5] unchanged updatedAt means zero artifact reloads', artLoads === artBefore, `loads ${artBefore} -> ${artLoads}`)
  check('[5] second refresh reports nothing indexed', r2.indexed.length === 0 && r2.artifacts === 0)

  const changed = [{ ...sources[0], mtimeMs: 2000 }, sources[1]]
  const r3 = await search.refreshSearchIndex({ sources: changed, readMessages, artifactMetas: artMetas, loadArtifactDoc })
  check('[6] changed mtime re-reads just that file', r3.indexed.length === 1 && r3.indexed[0] === '/tmp/search-a.jsonl')
  check('[6] re-indexed content still queryable', messageIds(search.querySearchIndex({ query: '季度', kinds: ['message'] })).includes('m1'))

  // ── delete ──
  const r4 = await search.refreshSearchIndex({ sources: [], readMessages, artifactMetas: [], loadArtifactDoc })
  check('[7] dropping sources reports both files dropped', r4.dropped.length === 2, JSON.stringify(r4.dropped))
  const qGone = search.querySearchIndex({ query: '季度', kinds: ['message'] })
  check('[7] dropped transcript is no longer searchable', messageIds(qGone).length === 0, JSON.stringify(qGone.items))
  const aGone = search.querySearchIndex({ query: '合同', kinds: ['artifact'] })
  check('[7] dropped artifact is no longer searchable', artifactIds(aGone).length === 0, JSON.stringify(aGone.items))

  // ── injection is data, not syntax ──
  let threw = false
  try {
    search.querySearchIndex({ query: '报告" OR "1' })
    search.querySearchIndex({ query: '100% OR _' })
    search.querySearchIndex({ query: 'NEAR(a b) AND .' })
    search.querySearchIndex({ query: '\u2019; DROP TABLE messages;--' })
  } catch (err) {
    threw = true
    console.error('  injection query threw:', err && err.message)
  }
  check('[8] FTS/sql punctuation in a query never throws', threw === false)
  check('[8] table still alive after injection attempts', search.searchStatus().ok === true)

  // ── limit / truncated ──
  const rLimit = search.querySearchIndex({ query: 'e', kinds: ['message'], limit: 1 })
  check('[9] limit is honored', rLimit.items.length <= 1)

  const st = search.searchStatus()
  check('[10] status is empty after a full drop', st.files === 0 && st.messages === 0 && st.artifacts === 0, JSON.stringify(st))

  // ── coverage beyond the old 50-transcript cap (#233) ──
  const manyFiles = {}
  const manySources = []
  for (let i = 0; i < 60; i++) {
    const p = `/tmp/many-${i}.jsonl`
    manyFiles[p] = [{ id: `x${i}`, role: 'assistant', text: `批量记录 ${i}`, createdAt: i }]
    manySources.push({ filePath: p, sessionDir: `/tmp/many-${i}`, sessionId: `many-${i}`, mtimeMs: 1000, size: 10 })
  }
  const readMany = async (f) => manyFiles[f.filePath] ?? []
  const rMany = await search.refreshSearchIndex({ sources: manySources, readMessages: readMany, artifactMetas: [], loadArtifactDoc })
  check('[11] indexes all 60 transcripts (no 50 cap)', rMany.indexed.length === 60, JSON.stringify(rMany))
  const qMany = search.querySearchIndex({ query: '批量', kinds: ['message'] })
  check('[11] a session beyond 50 is searchable', qMany.items.some((h) => h.sessionId === 'many-55'), JSON.stringify(qMany.items.map((h) => h.sessionId)))

  // ── cross-kind fairness (#234) ──
  // Starvation reproduced BEFORE the fix: 40 matching session titles + 1 matching
  // message + 1 matching artifact at `limit: 30` returned `{session: 30}` and no
  // message/artifact hit at all — the aggregate was a plain prefix of the session
  // pool. This block pins both directions of the contract.
  for (let i = 0; i < 40; i++) store.ensureSessionDir(`fair-${i}`, `fairword note ${i}`)
  const fairFiles = { '/tmp/fair-a.jsonl': [{ id: 'fm1', role: 'assistant', text: 'fairword in a message body', createdAt: 1 }] }
  const fairSources = [
    { filePath: '/tmp/fair-a.jsonl', sessionDir: '/tmp/fair-a', sessionId: 'fair-0', mtimeMs: 1, size: 1 },
  ]
  const fairMetas = [{ id: 'fair-art', sessionId: 'fair-0', format: 'document', title: 'fairword doc', updatedAt: 1 }]
  await search.refreshSearchIndex({
    sources: fairSources,
    readMessages: async (f) => fairFiles[f.filePath] ?? [],
    artifactMetas: fairMetas,
    loadArtifactDoc: async (id) =>
      id === 'fair-art'
        ? { id: 'fair-art', sessionId: 'fair-0', format: 'document', title: 'fairword doc', updatedAt: 1, content: { markdown: 'fairword body' } }
        : null,
  })
  const countKinds = (res) =>
    res.items.reduce((acc, h) => ((acc[h.kind] = (acc[h.kind] ?? 0) + 1), acc), {})

  // The exact shape that used to starve: default-ish limit, more sessions than slots.
  const qStarve = search.querySearchIndex({ query: 'fairword', limit: 30 })
  const starveCounts = countKinds(qStarve)
  check('[12] a matching message survives session-title pressure', (starveCounts.message ?? 0) > 0, JSON.stringify(starveCounts))
  check('[12] a matching artifact survives session-title pressure', (starveCounts.artifact ?? 0) > 0, JSON.stringify(starveCounts))
  check('[12] session hits are still returned', (starveCounts.session ?? 0) > 0, JSON.stringify(starveCounts))
  check('[12] aggregate still respects the limit', qStarve.items.length <= 30, String(qStarve.items.length))
  check('[12] omission is reported', qStarve.truncated === true)

  // A limit large enough to hold everything returns every kind and is not truncated.
  const qAll = search.querySearchIndex({ query: 'fairword', limit: 100 })
  const allCounts = countKinds(qAll)
  check(
    '[12] wide limit returns all three kinds',
    (allCounts.session ?? 0) === 40 && (allCounts.message ?? 0) === 1 && (allCounts.artifact ?? 0) === 1,
    JSON.stringify(allCounts),
  )
  check('[12] wide limit is not truncated', qAll.truncated === false)

  // Nothing omitted ⇒ truncated must stay false even when the aggregate fills the limit exactly.
  const exact = search.querySearchIndex({ query: 'fairword', kinds: ['message', 'artifact'], limit: 2 })
  check(
    '[12] exact-fit limit is not truncated',
    exact.items.length === 2 && exact.truncated === false,
    `${exact.items.length} ${exact.truncated}`,
  )
  // One slot short ⇒ the same query must report the omission.
  const short = search.querySearchIndex({ query: 'fairword', kinds: ['message', 'artifact'], limit: 1 })
  check('[12] short limit reports truncation', short.truncated === true, JSON.stringify(short))
  check('[12] short limit still yields a hit', short.items.length === 1)

  // ── delete-by-session purge (transcript rows + artifacts) ──
  const dropFiles = {
    '/tmp/drop.jsonl': [{ id: 'drop-msg', role: 'assistant', text: 'zebradropmessage unique body', createdAt: 10 }],
    '/tmp/keep.jsonl': [{ id: 'keep-msg', role: 'assistant', text: 'zebrakeepmessage unique body', createdAt: 11 }],
  }
  const dropSources = [
    { filePath: '/tmp/drop.jsonl', sessionDir: '/tmp/drop', sessionId: 'sess-drop', mtimeMs: 1000, size: 10 },
    { filePath: '/tmp/keep.jsonl', sessionDir: '/tmp/keep', sessionId: 'sess-keep', mtimeMs: 1000, size: 10 },
  ]
  const dropMetas = [
    { id: 'drop-art', sessionId: 'sess-drop', format: 'document', title: 'zebradropartifact', updatedAt: 10 },
    { id: 'keep-art', sessionId: 'sess-keep', format: 'document', title: 'zebrakeepartifact', updatedAt: 10 },
  ]
  const dropDocs = {
    'drop-art': {
      id: 'drop-art',
      sessionId: 'sess-drop',
      format: 'document',
      title: 'zebradropartifact',
      updatedAt: 10,
      content: { markdown: 'drop artifact body' },
    },
    'keep-art': {
      id: 'keep-art',
      sessionId: 'sess-keep',
      format: 'document',
      title: 'zebrakeepartifact',
      updatedAt: 10,
      content: { markdown: 'keep artifact body' },
    },
  }
  await search.refreshSearchIndex({
    sources: dropSources,
    readMessages: async (f) => dropFiles[f.filePath] ?? [],
    artifactMetas: dropMetas,
    loadArtifactDoc: async (id) => dropDocs[id] ?? null,
  })
  check(
    '[13] both sessions are searchable before purge (messages)',
    messageIds(search.querySearchIndex({ query: 'zebradropmessage', kinds: ['message'] })).includes('drop-msg') &&
      messageIds(search.querySearchIndex({ query: 'zebrakeepmessage', kinds: ['message'] })).includes('keep-msg'),
  )
  check(
    '[13] both sessions are searchable before purge (artifacts)',
    artifactIds(search.querySearchIndex({ query: 'zebradropartifact', kinds: ['artifact'] })).includes('drop-art') &&
      artifactIds(search.querySearchIndex({ query: 'zebrakeepartifact', kinds: ['artifact'] })).includes('keep-art'),
  )
  const purgeBefore = search.searchStatus()
  const droppedFiles = search.removeSessionsFromIndex(['sess-drop'])
  check('[13] removeSessionsFromIndex reports dropped transcript file(s)', droppedFiles >= 1, String(droppedFiles))
  const dropMsgAfter = search.querySearchIndex({ query: 'zebradropmessage', kinds: ['message'] })
  const dropArtAfter = search.querySearchIndex({ query: 'zebradropartifact', kinds: ['artifact'] })
  check('[13] dropped session messages are gone from FTS', dropMsgAfter.items.length === 0, JSON.stringify(dropMsgAfter.items))
  check('[13] dropped session artifacts are gone from FTS', dropArtAfter.items.length === 0, JSON.stringify(dropArtAfter.items))
  const purgeAfter = search.searchStatus()
  check(
    '[13] searchStatus counts decreased for the dropped session',
    purgeAfter.files === purgeBefore.files - 1 &&
      purgeAfter.messages < purgeBefore.messages &&
      purgeAfter.artifacts === purgeBefore.artifacts - 1,
    JSON.stringify({ before: purgeBefore, after: purgeAfter }),
  )
  check(
    '[13] kept session messages and artifacts remain searchable',
    messageIds(search.querySearchIndex({ query: 'zebrakeepmessage', kinds: ['message'] })).includes('keep-msg') &&
      artifactIds(search.querySearchIndex({ query: 'zebrakeepartifact', kinds: ['artifact'] })).includes('keep-art'),
  )
  const sessionIpcSrc = readFileSync(new URL('../sessionIpc.ts', import.meta.url), 'utf8')
  const deleteDirStart = sessionIpcSrc.indexOf("ipcMain.handle('session:deleteDir'")
  const deleteDirEnd = sessionIpcSrc.indexOf('ipcMain.handle(', deleteDirStart + 1)
  const deleteDirBlock = sessionIpcSrc.slice(deleteDirStart, deleteDirEnd === -1 ? undefined : deleteDirEnd)
  check(
    '[13] session:deleteDir purges the search index for the deleted session',
    deleteDirStart !== -1 && deleteDirBlock.includes('removeSessionsFromIndex'),
  )
}

try {
  await main()
} catch (err) {
  failed++
  console.error('FAIL: uncaught', err)
} finally {
  search.closeSearchIndex()
  rmSync(dataRoot, { recursive: true, force: true })
}

console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)

#!/usr/bin/env node
/**
 * session store selfcheck — history hygiene (title / empty sessions / delete)
 * Run: node --import tsx apps/desktop/src/main/session/store.selfcheck.mjs
 * Covers: title stamped on first send, attach-only stays untitled, title backfill,
 * never-sent sessions hidden from the index list, prune (folder+entry+tombstone),
 * delete-by-relativeDir fallback (folder really removed), delete is final.
 */
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, readdirSync, utimesSync } from 'node:fs'
import { join, sep } from 'node:path'
import { tmpdir } from 'node:os'
import { installTsHooks } from '../../../scripts/selfcheckHarness.mjs'

const SHARED_INDEX = new URL('../../../../packages/shared/src/index.ts', import.meta.url).href
installTsHooks()

const {
  setSessionsDataRoot,
  ensureSessionDir,
  resolveSessionCwd,
  resolveSessionSandboxRoots,
  deleteSessionDir,
  listIndexEntries,
  pruneEmptySessions,
  pruneStagingDirs,
  pruneOrphanSessionDirs,
  scheduleSessionDirCleanup,
  sessionTitleFrom,
  setSessionTitle,
  getSessionModelOverride,
  setSessionModelOverride,
  ensureSessionStagingUploadsDir,
  sessionStagingRootAbs,
  deleteSessionStaging,
  dropStagedUpload,
  pruneStagedUploads,
} = await import('./store.ts')

let failed = 0
function check(name, cond, extra) {
  if (cond) console.log(`PASS  ${name}`)
  else { failed++; console.log(`FAIL  ${name}${extra !== undefined ? ` — ${extra}` : ''}`) }
}

const dataRoot = mkdtempSync(join(tmpdir(), 'fatiao-store-'))
const sessionsDir = join(dataRoot, 'sessions')
const readIndex = () => JSON.parse(readFileSync(join(sessionsDir, 'index.json'), 'utf8'))
const writeIndex = (idx) => writeFileSync(join(sessionsDir, 'index.json'), JSON.stringify(idx, null, 2), 'utf8')
const entryOf = (id) => readIndex().items.find((it) => it.sessionId === id) || null
const folderExists = (rel) => existsSync(join(sessionsDir, ...String(rel).split(/[\\/]/)))
const backdate = (id, ms) => {
  const idx = readIndex()
  const it = idx.items.find((x) => x.sessionId === id)
  if (it) it.createdAt = Date.now() - ms
  writeIndex(idx)
}
const stampTranscript = (rel, text) => {
  const ps = join(sessionsDir, ...String(rel).split(/[\\/]/), 'transcripts')
  mkdirSync(ps, { recursive: true })
  writeFileSync(
    join(ps, '2026-01-01T00-00-00-000Z_x.jsonl'),
    JSON.stringify({ type: 'message', timestamp: '2026-01-01T00:00:00.000Z', message: { id: 'a', role: 'user', content: text } }) + '\n',
    'utf8',
  )
}

try {
  setSessionsDataRoot(dataRoot)

  // ── 1. title stamped on first send ──
  const sent = 'sess-sent-1'
  const r1 = ensureSessionDir(sent, '  帮我做一个  介绍PPT  ')
  const e1 = entryOf(sent)
  check('first send stamps title (whitespace collapsed)', e1 && e1.title === '帮我做一个 介绍PPT', JSON.stringify(e1))
  check('first send stamps firstMessageAt', typeof e1?.firstMessageAt === 'number' && e1.firstMessageAt > 0)
  check('folder created for sent session', folderExists(r1.relativeDir))

  // ── 2. attach-only never gets a title ──
  const attach = 'sess-attach-1'
  const r2 = ensureSessionDir(attach, '')
  check('attach-only has no title', !entryOf(attach)?.title, JSON.stringify(entryOf(attach)))
  const blank = 'sess-blank-1'
  ensureSessionDir(blank, '   ')
  check('blank firstMessage has no title', !entryOf(blank)?.title)

  // ── 3. backfill: attach-first, then the real send ──
  const late = 'sess-late-1'
  ensureSessionDir(late, '')
  check('backfill: no title before the send', !entryOf(late)?.title)
  ensureSessionDir(late, '第二条才发消息')
  check('backfill: title after the send', entryOf(late)?.title === '第二条才发消息', JSON.stringify(entryOf(late)))
  const before = entryOf(late)?.firstMessageAt
  ensureSessionDir(late, '改标题不应该生效')
  check('title is write-once (no overwrite)', entryOf(late)?.title === '第二条才发消息', JSON.stringify(entryOf(late)))
  check('firstMessageAt is write-once', entryOf(late)?.firstMessageAt === before)
  check('relativeDir stays the same on re-ensure', r2.relativeDir === entryOf(attach)?.relativeDir)

  // ── 4. listIndexEntries hides never-sent sessions ──
  const visible = listIndexEntries().map((it) => it.sessionId)
  check('list shows the sent session', visible.includes(sent))
  check('list hides attach-only session', !visible.includes(attach))
  check('list hides blank session', !visible.includes(blank))

  // ── 5. prune: never-sent + old → folder gone, entry gone, tombstoned ──
  backdate(attach, 30 * 60 * 1000)
  backdate(blank, 30 * 60 * 1000)
  const relAttach = entryOf(attach).relativeDir
  const relBlank = entryOf(blank).relativeDir
  const pruned = pruneEmptySessions()
  check('prune reports the never-sent sessions', pruned.pruned.includes(attach) && pruned.pruned.includes(blank), JSON.stringify(pruned))
  check('prune removed the attach folder from disk', !folderExists(relAttach))
  check('prune removed the blank folder from disk', !folderExists(relBlank))
  check('prune dropped the index entries', !entryOf(attach) && !entryOf(blank))
  check('prune tombstoned them', readIndex().deleted.includes(attach) && readIndex().deleted.includes(blank))
  check('prune kept the sent session', Boolean(entryOf(sent)))
  check('prune kept the backfilled session', Boolean(entryOf(late)))

  // ── 5b. prune spares young sessions (a first run may still be starting) ──
  const young = 'sess-young-1'
  ensureSessionDir(young, '')
  const pruned2 = pruneEmptySessions()
  check('prune spares a fresh never-sent session', !pruned2.pruned.includes(young) && folderExists(entryOf(young).relativeDir))

  // ── 5c. prune spares sessions that have content (uploads) ──
  const withUpload = 'sess-upload-1'
  const rU = ensureSessionDir(withUpload, '')
  writeFileSync(join(rU.absolutePath, 'draft.txt'), 'x', 'utf8')
  backdate(withUpload, 30 * 60 * 1000)
  const pruned3 = pruneEmptySessions()
  check('prune spares a folder with user content', !pruned3.pruned.includes(withUpload) && folderExists(entryOf(withUpload).relativeDir))

  // ── 5d. prune spares sessions whose transcript holds the first message ──
  const withTx = 'sess-tx-1'
  const rT = ensureSessionDir(withTx, '')
  stampTranscript(rT.relativeDir, '这是第一条')
  backdate(withTx, 30 * 60 * 1000)
  const pruned4 = pruneEmptySessions()
  check('prune spares a session with a transcript', !pruned4.pruned.includes(withTx))
  const listAfter = listIndexEntries().find((it) => it.sessionId === withTx)
  check('list backfills the title from the transcript', listAfter?.title === '这是第一条', JSON.stringify(listAfter))
  check('index persisted the backfilled title', entryOf(withTx)?.title === '这是第一条')

  // ── 5e. project-bound sessions keep their storage under dataRoot ──
  const projectPath = join(dataRoot, 'projects', 'alpha')
  const otherPath = join(dataRoot, 'projects', 'beta')
  const projectId = 'sess-project-1'
  const projectSession = ensureSessionDir(projectId, 'hello', projectPath)
  const projectEntry = entryOf(projectId)
  check('project session folder lives under sessions/', projectSession.absolutePath.startsWith(sessionsDir + sep) && existsSync(projectSession.absolutePath))
  check('project session folder is grouped by project', /^[^/]+\/[^/]+$/.test(projectEntry?.relativeDir ?? ''), projectEntry?.relativeDir)
  check('project binding is recorded on the entry', projectEntry?.projectPath === projectPath)
  check('project cwd resolves to selected folder', resolveSessionCwd(projectId, dataRoot) === projectPath)
  check('project folder is not the storage dir', projectSession.absolutePath !== projectPath)
  // The picked folder must stay clean: no transcripts / ui-events / uploads land in it.
  const injected = readdirSync(projectPath).filter((n) => n !== '.DS_Store')
  check('project folder stays untouched by session materialization', injected.length === 0, JSON.stringify(injected))
  ensureSessionDir(projectId, 'hello', otherPath)
  check('project binding is first-write-wins', entryOf(projectId)?.projectPath === projectPath && resolveSessionCwd(projectId, dataRoot) === projectPath)
  writeFileSync(join(projectPath, 'sentinel.txt'), 'keep', 'utf8')
  const sessionDirBeforeDelete = projectSession.absolutePath
  const deletedProject = deleteSessionDir(projectId)
  check('project delete removes the session folder, not the project', deletedProject.removed === true && !existsSync(sessionDirBeforeDelete) && readFileSync(join(projectPath, 'sentinel.txt'), 'utf8') === 'keep')
  check('project delete drops index entry', !entryOf(projectId))
  check('project delete leaves the project folder intact', existsSync(projectPath) && existsSync(join(projectPath, 'sentinel.txt')))

  const relativeProjectId = 'sess-project-relative'
  let relativeProjectRejected = false
  try { ensureSessionDir(relativeProjectId, 'hello', 'relative/project') } catch { relativeProjectRejected = true }
  check('relative projectPath is rejected without index entry', relativeProjectRejected && !entryOf(relativeProjectId))
  const escapingProjectId = 'sess-project-escape'
  let escapingProjectRejected = false
  try { ensureSessionDir(escapingProjectId, 'hello', `${dataRoot}/../outside-project`) } catch { escapingProjectRejected = true }
  check('escaping .. projectPath is rejected without index entry', escapingProjectRejected && !entryOf(escapingProjectId))

  const ordinaryProjectId = 'sess-project-normal-control'
  const ordinaryProject = ensureSessionDir(ordinaryProjectId, 'hello')
  check('normal session remains under sessions without projectPath', !entryOf(ordinaryProjectId)?.projectPath && ordinaryProject.absolutePath.startsWith(sessionsDir))
  check('normal session cwd remains its session folder', resolveSessionCwd(ordinaryProjectId, dataRoot) === ordinaryProject.absolutePath)

  // ── 5e-1. project binding survives a background read creating the entry first ──
  // The todo pack reads its state for a brand-new session via
  // hostCall('ensureSessionDir') (no projectPath) while the send is still in
  // flight; the later call carrying the user's pick must promote that never-used
  // entry instead of dropping the project (the "产出到 sessions/ 而不是项目目录" bug).
  const raceyProjectPath = join(dataRoot, 'projects', 'gamma')
  const raceyId = 'sess-project-race'
  const raceyFirst = ensureSessionDir(raceyId)
  const raceyEntryAfterRead = entryOf(raceyId)
  check('background read materializes a plain entry', Boolean(raceyEntryAfterRead) && !raceyEntryAfterRead.projectPath)
  const raceyBound = ensureSessionDir(raceyId, 'hello', raceyProjectPath)
  check('project promotes an entry created by a background read', entryOf(raceyId)?.projectPath === raceyProjectPath && raceyBound.absolutePath === raceyFirst.absolutePath)
  check('promoted entry keeps its sessions folder', raceyBound.absolutePath.startsWith(sessionsDir + sep) && existsSync(raceyBound.absolutePath))
  check('promoted entry cwd is the project folder', resolveSessionCwd(raceyId, dataRoot) === raceyProjectPath)
  ensureSessionDir(raceyId, 'again', otherPath)
  check('sent session never rebinds the project', entryOf(raceyId)?.projectPath === raceyProjectPath)

  const usedProjectId = 'sess-project-used'
  const usedEntry = ensureSessionDir(usedProjectId)
  mkdirSync(join(usedEntry.absolutePath, 'transcripts'), { recursive: true })
  writeFileSync(join(usedEntry.absolutePath, 'transcripts', 'x.jsonl'), '{}\n', 'utf8')
  ensureSessionDir(usedProjectId, 'hello', raceyProjectPath)
  check('session with a transcript never rebinds the project', !entryOf(usedProjectId)?.projectPath)

  // ── 5e-2. legacy project entries (absolute relativeDir) keep working ──
  // The first project-folder build stored everything inside the project and put
  // the absolute path into relativeDir. Those entries must still resolve, and
  // prune must never reach into the user's folder.
  const legacyProjectPath = join(dataRoot, 'projects', 'legacy')
  mkdirSync(join(legacyProjectPath, 'transcripts'), { recursive: true })
  writeFileSync(join(legacyProjectPath, 'transcripts', 'x.jsonl'), '{}\n', 'utf8')
  const legacyId = 'sess-project-legacy'
  const legacyIndex = readIndex()
  legacyIndex.items.push({
    sessionId: legacyId,
    relativeDir: legacyProjectPath,
    projectPath: legacyProjectPath,
    createdDate: '20260927',
    folderName: 'legacy',
    createdAt: Date.now() - 30 * 60 * 1000,
  })
  writeFileSync(join(sessionsDir, 'index.json'), JSON.stringify(legacyIndex, null, 2))
  check('legacy project entry still resolves its cwd', resolveSessionCwd(legacyId, dataRoot) === legacyProjectPath)
  pruneEmptySessions()
  check('prune never reaches into a legacy project folder', existsSync(join(legacyProjectPath, 'transcripts', 'x.jsonl')) && Boolean(entryOf(legacyId)))

  // ── 5e-3. a pre-rename transcript dir (pi-sessions) is still read ──
  // New name preferred, old name as fallback: the session must still be listed
  // and still get its title derived from the legacy transcript.
  const legacyTrId = 'sess-legacy-transcript'
  const legacyTrEntry = ensureSessionDir(legacyTrId)
  const legacyTrDir = join(legacyTrEntry.absolutePath, 'pi-sessions')
  mkdirSync(legacyTrDir, { recursive: true })
  writeFileSync(
    join(legacyTrDir, '2026-01-01T00-00-00-000Z_y.jsonl'),
    JSON.stringify({
      type: 'message',
      timestamp: '2026-01-01T00:00:00.000Z',
      message: { id: 'b', role: 'user', content: 'legacy transcript title' },
    }) + '\n',
    'utf8',
  )
  const legacyListed = listIndexEntries().find((it) => it.sessionId === legacyTrId)
  check(
    'a legacy pi-sessions transcript is still listed and titled',
    legacyListed?.title === 'legacy transcript title',
  )
  check(
    'legacy transcript dir is left exactly where it was (read never migrates)',
    existsSync(join(legacyTrDir, '2026-01-01T00-00-00-000Z_y.jsonl')) &&
      !existsSync(join(legacyTrEntry.absolutePath, 'transcripts')),
  )

  // ── 6. delete by relativeDir fallback (index no longer knows the id) ──
  const orphanDir = '20260101/120000'
  mkdirSync(join(sessionsDir, '20260101', '120000', 'transcripts'), { recursive: true })
  const ghostId = 'sess-ghost-1'
  const delNoRel = deleteSessionDir(ghostId)
  check('delete without relativeDir removes nothing (mutation guard)', delNoRel.removed === false && folderExists(orphanDir))
  const delRel = deleteSessionDir(ghostId, orphanDir)
  check('delete with relativeDir removes the folder', delRel.removed === true && !folderExists(orphanDir))
  check('delete with relativeDir tombstones the id', readIndex().deleted.includes(ghostId))

  // ── 6b. jail: a poisoned relativeDir must not delete anything outside ──
  const outside = join(dataRoot, 'outside-should-survive')
  mkdirSync(outside, { recursive: true })
  const delBad = deleteSessionDir('sess-bad-1', '../../outside-should-survive')
  check('jail rejects ../ relativeDir', delBad.removed === false && existsSync(outside))
  rmSync(outside, { recursive: true, force: true })

  // ── 7. delete is final: tombstoned id never comes back ──
  const rFinal = ensureSessionDir(ghostId, '复活试试')
  check('tombstoned id is recreated with a fresh id', rFinal.recreated === true && rFinal.sessionId !== ghostId)
  check('fresh session got the title', entryOf(rFinal.sessionId)?.title === '复活试试')

  // ── 8. transcript-less folder that the index knows: delete removes it ──
  const known = 'sess-known-1'
  ensureSessionDir(known, '')
  const relKnown = entryOf(known).relativeDir
  const delKnown = deleteSessionDir(known)
  check('delete removes the indexed folder', delKnown.removed === true && !folderExists(relKnown))
  check('delete drops the index entry', !entryOf(known))

  // ── 9. sessionTitleFrom trims + caps ──
  check('title caps at 60 chars', sessionTitleFrom('x'.repeat(120))?.length === 60)
  check('title collapses newlines', sessionTitleFrom('第一行\n第二行') === '第一行 第二行')
  check('empty text yields undefined', sessionTitleFrom('  \n ') === undefined)

  // ── 9b. setSessionTitle rewrites an EXISTING entry only ──
  const retitled = 'sess-retitle-1'
  ensureSessionDir(retitled)
  const rt1 = setSessionTitle(retitled, '  微信 agent   微信  ')
  check('setSessionTitle reports changed', rt1.changed === true && rt1.title === '微信 agent 微信', JSON.stringify(rt1))
  check('setSessionTitle persists the title', entryOf(retitled)?.title === '微信 agent 微信', JSON.stringify(entryOf(retitled)))
  const rt2 = setSessionTitle(retitled, '工作助理 · 飞书')
  check('setSessionTitle overwrites and reports previous', rt2.changed === true && rt2.title === '工作助理 · 飞书' && rt2.previous === '微信 agent 微信', JSON.stringify(rt2))
  const rt3 = setSessionTitle(retitled, '工作助理 · 飞书')
  check('setSessionTitle is idempotent on the same title', rt3.changed === false && rt3.title === '工作助理 · 飞书' && rt3.previous === '工作助理 · 飞书', JSON.stringify(rt3))
  check('setSessionTitle truncates at 60 chars', setSessionTitle(retitled, 'y'.repeat(120)).title.length === 60)
  let setTitleRejectedEmpty = false
  try { setSessionTitle(retitled, '   ') } catch (err) { setTitleRejectedEmpty = err instanceof Error && err.message === 'Invalid session title' }
  check('setSessionTitle rejects an empty title', setTitleRejectedEmpty)
  check('rejected empty title left the entry unchanged', entryOf(retitled)?.title === 'y'.repeat(60))

  // ── 9c. setSessionTitle never creates or resurrects an entry ──
  const neverMade = 'sess-retitle-missing'
  let setTitleMissingThrew = false
  try { setSessionTitle(neverMade, 'x') } catch (err) { setTitleMissingThrew = err instanceof Error && err.message === 'session not found' }
  check('setSessionTitle refuses a missing entry', setTitleMissingThrew)
  check('setSessionTitle does not create a missing entry', entryOf(neverMade) === null, JSON.stringify(entryOf(neverMade)))
  const tombId = 'sess-retitle-gone'
  ensureSessionDir(tombId, '准备删除')
  deleteSessionDir(tombId)
  let setTitleTombThrew = false
  try { setSessionTitle(tombId, '复活') } catch (err) { setTitleTombThrew = err instanceof Error && err.message === 'session not found' }
  check('setSessionTitle refuses a tombstoned id', setTitleTombThrew)
  check('setSessionTitle never resurrects a tombstone', entryOf(tombId) === null)

  // ── 9d. session modelOverride persistence ──
  {
    const moSession = 'sess-model-override-1'
    ensureSessionDir(moSession, '模型持久化')
    check('getSessionModelOverride returns null when absent', getSessionModelOverride(moSession) === null)
    const set1 = setSessionModelOverride(moSession, { providerId: ' prov ', modelId: ' model ' })
    check(
      'setSessionModelOverride normalizes and persists a pair',
      set1.changed === true && set1.modelOverride?.providerId === 'prov' && set1.modelOverride?.modelId === 'model',
      JSON.stringify(set1),
    )
    check(
      'persisted modelOverride lives on the index row',
      entryOf(moSession)?.modelOverride?.providerId === 'prov' && entryOf(moSession)?.modelOverride?.modelId === 'model',
      JSON.stringify(entryOf(moSession)?.modelOverride),
    )
    check(
      'getSessionModelOverride reads the persisted pair',
      JSON.stringify(getSessionModelOverride(moSession)) === JSON.stringify({ providerId: 'prov', modelId: 'model' }),
    )
    const same = setSessionModelOverride(moSession, { providerId: 'prov', modelId: 'model' })
    check('same modelOverride is idempotent', same.changed === false && same.modelOverride?.modelId === 'model', JSON.stringify(same))
    const set2 = setSessionModelOverride(moSession, { providerId: 'p2', modelId: 'm2' })
    check('a changed pair updates and reports changed', set2.changed === true && entryOf(moSession)?.modelOverride?.providerId === 'p2')
    const cleared = setSessionModelOverride(moSession, null)
    check('null clears modelOverride', cleared.changed === true && cleared.modelOverride === null)
    check('clearing deletes the field (never writes null)', entryOf(moSession) && !('modelOverride' in entryOf(moSession)), JSON.stringify(entryOf(moSession)))
    check('clearing again is a no-op', setSessionModelOverride(moSession, null).changed === false)
    setSessionModelOverride(moSession, { providerId: 'p3', modelId: 'm3' })
    const blankClear = setSessionModelOverride(moSession, { providerId: '   ', modelId: 'm3' })
    check('blank providerId normalizes to null and clears', blankClear.changed === true && !('modelOverride' in entryOf(moSession)))

    const moMissing = 'sess-model-override-missing'
    const missingRes = setSessionModelOverride(moMissing, { providerId: 'p', modelId: 'm' })
    check('unknown non-main session is refused', missingRes.changed === false && missingRes.modelOverride === null, JSON.stringify(missingRes))
    check('unknown non-main session creates no entry or folder', entryOf(moMissing) === null && !existsSync(join(sessionsDir, moMissing)))

    const mainRes = setSessionModelOverride('main', { providerId: 'mp', modelId: 'mm' })
    check(
      'main chat auto-initializes its entry and stores modelOverride',
      mainRes.changed === true && entryOf('main')?.modelOverride?.modelId === 'mm' && existsSync(join(sessionsDir, 'main')),
      JSON.stringify(mainRes),
    )
    const mainBotRes = setSessionModelOverride('main_botA', { providerId: 'bp', modelId: 'bm' })
    check(
      'custom main chat carries its bot id when auto-initialized',
      mainBotRes.changed === true && entryOf('main_botA')?.botId === 'botA' && entryOf('main_botA')?.modelOverride?.providerId === 'bp',
      JSON.stringify(entryOf('main_botA')),
    )

    const moTomb = 'sess-model-override-gone'
    ensureSessionDir(moTomb, '准备删除')
    deleteSessionDir(moTomb)
    const tombSet = setSessionModelOverride(moTomb, { providerId: 'p', modelId: 'm' })
    check('tombstoned session refuses modelOverride and never revives', tombSet.changed === false && tombSet.modelOverride === null && entryOf(moTomb) === null, JSON.stringify(tombSet))
    check('tombstoned session still reads null', getSessionModelOverride(moTomb) === null)
    check('tombstoned session stays tombstoned', readIndex().deleted.includes(moTomb))

    check('getSessionModelOverride safely returns null for an invalid id', getSessionModelOverride('../bad') === null)
    let moInvalidThrew = false
    try { setSessionModelOverride('../bad', { providerId: 'p', modelId: 'm' }) } catch { moInvalidThrew = true }
    check('setSessionModelOverride validates the session id', moInvalidThrew)
  }

  // ── 10. attach-before-send staging ──
  const draft = 'sess-draft-1'
  const stagedDir = ensureSessionStagingUploadsDir(draft)
  writeFileSync(join(stagedDir, 'deck.pptx'), 'bytes', 'utf8')
  check('staging leaves no session folder', !entryOf(draft), JSON.stringify(entryOf(draft)))
  check('staging hides the draft from history', !listIndexEntries().some((it) => it.sessionId === draft))
  check('staged file sits under .staging', existsSync(join(sessionStagingRootAbs(draft), 'uploads', 'deck.pptx')))

  const sentDraft = ensureSessionDir(draft, '用这个 PPT 继续')
  check('first send creates the folder', folderExists(sentDraft.relativeDir))
  check('first send moves the staged file (same relative path)', existsSync(join(sentDraft.absolutePath, 'uploads', 'deck.pptx')))
  check('staging dir is gone after the move', !existsSync(sessionStagingRootAbs(draft)))
  check('first send stamps the title', entryOf(draft)?.title === '用这个 PPT 继续')

  // name collision on move → renamed, never overwritten
  const draft2 = 'sess-draft-2'
  const sent2 = ensureSessionDir(draft2, '第一条')
  mkdirSync(join(sent2.absolutePath, 'uploads'), { recursive: true })
  writeFileSync(join(sent2.absolutePath, 'uploads', 'a.txt'), 'in-session', 'utf8')
  const staged2 = ensureSessionStagingUploadsDir(draft2)
  writeFileSync(join(staged2, 'a.txt'), 'staged', 'utf8')
  ensureSessionDir(draft2)
  check('move never overwrites an existing upload', readFileSync(join(ensureSessionDir(draft2).absolutePath, 'uploads', 'a.txt'), 'utf8') === 'in-session')
  check('collision produced a suffixed copy', existsSync(join(ensureSessionDir(draft2).absolutePath, 'uploads', 'a_1.txt')))

  // ── 11. staging hygiene ──
  const abandoned = 'sess-draft-3'
  const abDir = ensureSessionStagingUploadsDir(abandoned)
  writeFileSync(join(abDir, 'x.txt'), 'x', 'utf8')
  check('young abandoned staging survives boot prune', pruneStagingDirs().length === 0 && existsSync(sessionStagingRootAbs(abandoned)))
  const old = Date.now() + 60 * 60 * 1000 // simulate an hour later
  const prunedStg = pruneStagingDirs(old)
  check('old abandoned staging is pruned', prunedStg.includes(abandoned) && !existsSync(sessionStagingRootAbs(abandoned)))

  const delDraft = 'sess-draft-4'
  writeFileSync(join(ensureSessionStagingUploadsDir(delDraft), 'y.txt'), 'y', 'utf8')
  deleteSessionStaging(delDraft)
  check('delete drops the staging dir', !existsSync(sessionStagingRootAbs(delDraft)))

  // ── 11b. removing a chip drops its staged copy (the +1 filename bug) ──
  const chipDraft = 'sess-draft-5'
  const chipDir = ensureSessionStagingUploadsDir(chipDraft)
  writeFileSync(join(chipDir, 'shot.png'), 'png', 'utf8')
  check(
    'staged copy is droppable while the draft is unsent',
    dropStagedUpload(chipDraft, 'uploads/shot.png').removed === true && !existsSync(join(chipDir, 'shot.png')),
  )
  writeFileSync(join(chipDir, 'shot.png'), 'png', 'utf8')
  check('re-attach after a drop is not suffixed', readdirSync(chipDir).join(',') === 'shot.png')
  check('dropping a missing staged file is a no-op', dropStagedUpload(chipDraft, 'uploads/nope.png').removed === false)
  check(
    'traversal / nested / bare relPath is refused',
    dropStagedUpload(chipDraft, 'uploads/../settings.json').removed === false &&
      dropStagedUpload(chipDraft, '../x').removed === false &&
      dropStagedUpload(chipDraft, 'shot.png').removed === false &&
      existsSync(join(chipDir, 'shot.png')),
  )
  // The composer's session is created as soon as it opens (session:create →
  // ensureSessionDir), so an index entry must NOT block the drop — that refusal
  // is exactly what made the +1 persist in the shipped build.
  const draftCase = 'sess-draft-6'
  const draftStaged = ensureSessionStagingUploadsDir(draftCase)
  writeFileSync(join(draftStaged, 'shot2.png'), 'p', 'utf8')
  ensureSessionDir(draftCase, 'unsent attach')
  check(
    'draft drop works although the session already has a folder',
    dropStagedUpload(draftCase, 'uploads/shot2.png').removed === true && !existsSync(join(draftStaged, 'shot2.png')),
  )

  // Same flow after the upload landed in the session folder (attach inside an
  // existing chat): the chip is still in the composer, so it is unsent too.
  const sentCase = 'sess-draft-7'
  const sentDirAbs = ensureSessionDir(sentCase, 'sent').absolutePath
  mkdirSync(join(sentDirAbs, 'uploads'), { recursive: true })
  writeFileSync(join(sentDirAbs, 'uploads', 'a.png'), 'a', 'utf8')
  writeFileSync(join(sentDirAbs, 'uploads', 'b.png'), 'b', 'utf8')
  check(
    'session-folder copy of a removed chip is deleted',
    dropStagedUpload(sentCase, 'uploads/a.png').removed === true && !existsSync(join(sentDirAbs, 'uploads', 'a.png')),
  )
  check('sibling uploads are untouched', existsSync(join(sentDirAbs, 'uploads', 'b.png')))

  // The twin: an unsent attach keeps a copy in staging AND lands one in the
  // session folder. Stopping at the first hit left the other behind, so the
  // picker alternated name.ext / name_1.ext forever.
  const twinCase = 'sess-draft-9'
  const twinDirAbs = ensureSessionDir(twinCase, 'twin').absolutePath
  // after ensureSessionDir: it drops an empty staging root (moveStagedUploads heal)
  const twinStaged = ensureSessionStagingUploadsDir(twinCase)
  mkdirSync(join(twinDirAbs, 'uploads'), { recursive: true })
  writeFileSync(join(twinStaged, 'twin.png'), 's', 'utf8')
  writeFileSync(join(twinDirAbs, 'uploads', 'twin.png'), 's', 'utf8')
  check(
    'both copies (staging + session) are dropped',
    dropStagedUpload(twinCase, 'uploads/twin.png').removed === true &&
      !existsSync(join(twinStaged, 'twin.png')) &&
      !existsSync(join(twinDirAbs, 'uploads', 'twin.png')),
  )

  // Sweep before the picker opens: it renames on collision, so a copy left by a
  // removal whose change event never fired made names alternate name / name_1.
  const sweepCase = 'sess-draft-10'
  const sweepDir = ensureSessionStagingUploadsDir(sweepCase)
  writeFileSync(join(sweepDir, 'keep.png'), 'k', 'utf8')
  writeFileSync(join(sweepDir, 'stale.png'), 's', 'utf8')
  const sweep = pruneStagedUploads(sweepCase, ['uploads/keep.png'])
  check(
    'sweep removes only unreferenced staged copies',
    sweep.removed.join(',') === 'uploads/stale.png' &&
      existsSync(join(sweepDir, 'keep.png')) &&
      !existsSync(join(sweepDir, 'stale.png')),
  )

  const moveCase = 'sess-draft-8'
  writeFileSync(join(ensureSessionStagingUploadsDir(moveCase), 'keep.txt'), 'k', 'utf8')
  const moveDir = ensureSessionDir(moveCase, 'sent').absolutePath
  check('staged file moved into the session folder', existsSync(join(moveDir, 'uploads', 'keep.txt')))
  // (The one boundary main cannot see — send() clearing the box — is locked in
  // composerDraftRestore.selfcheck: the renderer must not call the drop then.)

  // ── 11b. sandbox roots: default sessions share ONE root; projects keep theirs ──
  {
    const srId = 'sess-sandbox-default'
    ensureSessionDir(srId, '共享沙箱')
    const roots = resolveSessionSandboxRoots(srId, dataRoot)
    check('default session sandbox root is the shared sessions dir', roots.length === 1 && roots[0] === sessionsDir, JSON.stringify(roots))
    const prId = 'sess-sandbox-project'
    const prPath = join(dataRoot, 'projects', 'sandbox-proj')
    ensureSessionDir(prId, '项目沙箱', prPath)
    const proots = resolveSessionSandboxRoots(prId, dataRoot)
    check('project sandbox roots = the project folder first (+ store dir)', proots[0] === prPath && proots.length >= 2 && proots[1].startsWith(sessionsDir + sep), JSON.stringify(proots))
    const lg = resolveSessionSandboxRoots('sess-sandbox-legacy-none', dataRoot)
    check('legacy no-entry session: shared sessions dir + its workspace cwd', lg.includes(sessionsDir) && lg.includes(join(dataRoot, 'workspace')), JSON.stringify(lg))

    // Wiring guard (source-level): the worker's jail roots must come from the
    // shared-root resolver, and the Windows Low-IL pass must label the sessions
    // ROOT (non-recursive) so later session folders inherit it.
    const workerHostSrc = readFileSync(new URL('../agent/sandbox/workerHost.ts', import.meta.url), 'utf8')
    check(
      'workerHost jail roots ride resolveSessionSandboxRoots',
      workerHostSrc.includes('...resolveSessionSandboxRoots(sessionId, dr)') &&
        !workerHostSrc.includes('sessionCwd,\n        sessionStoreDir,'),
    )
    check(
      'windows low-IL labels the sessions root non-recursively',
      /applyLowIntegrityLabel\(dr, join\(dr, 'sessions'\), \{ recursive: false \}\)/.test(workerHostSrc),
    )
  }

// ── 12. orphan folder hygiene (folder on disk, index does not know it) ──
  const past = new Date(Date.now() - 60 * 60 * 1000)
  const age = (p) => utimesSync(p, past, past)

  // (a) empty legacy shell → pruned
  mkdirSync(join(sessionsDir, '20260102', '101010', 'transcripts'), { recursive: true })
  age(join(sessionsDir, '20260102'))
  // (b) young orphan → kept (may be a session being created right now)
  mkdirSync(join(sessionsDir, '20260103', 'transcripts'), { recursive: true })
  // (c) orphan with real content → kept
  mkdirSync(join(sessionsDir, '20260104', 'uploads'), { recursive: true })
  writeFileSync(join(sessionsDir, '20260104', 'uploads', 'keep.txt'), 'x', 'utf8')
  age(join(sessionsDir, '20260104'))
  // (d) legacy parent whose child is indexed → kept
  mkdirSync(join(sessionsDir, '20260105', '120000', 'transcripts'), { recursive: true })
  const idxNow = readIndex()
  idxNow.items.push({ sessionId: 'sess-nested-1', relativeDir: '20260105/120000', createdDate: '20260105', folderName: '120000', createdAt: Date.now(), title: '嵌套会话' })
  writeIndex(idxNow)
  age(join(sessionsDir, '20260105'))

  const orphanPruned = pruneOrphanSessionDirs()
  check('orphan empty shell is pruned', orphanPruned.includes('20260102') && !existsSync(join(sessionsDir, '20260102')))
  check('young orphan survives', existsSync(join(sessionsDir, '20260103')))
  check('orphan with user content survives', existsSync(join(sessionsDir, '20260104', 'uploads', 'keep.txt')))
  check('indexed nested session keeps its parent', existsSync(join(sessionsDir, '20260105', '120000')))
  check('indexed nested session is still listed', listIndexEntries().some((it) => it.sessionId === 'sess-nested-1'))

  // ── 13. delete really removes the folder (no empty shell left behind) ──
  const goneId = 'sess-gone-1'
  const gone = ensureSessionDir(goneId, '删除测试')
  mkdirSync(join(gone.absolutePath, 'uploads'), { recursive: true })
  writeFileSync(join(gone.absolutePath, 'uploads', 'x.txt'), 'x', 'utf8')
  const dGone = deleteSessionDir(goneId)
  check('delete reports removed', dGone.removed === true, JSON.stringify(dGone))
  check('delete reports no folder left behind', dGone.dirLeftBehind !== true, JSON.stringify(dGone))
  check('delete removed the folder itself', !folderExists(gone.relativeDir))

  // ── 15. background cleanup for a folder that survived the fast path ──
  {
    const lateId = 'sess-late-del-1'
    const late = ensureSessionDir(lateId, '后台清理')
    scheduleSessionDirCleanup(lateId, late.relativeDir, [5, 20])
    await new Promise((r) => setTimeout(r, 60))
    check('scheduled cleanup eventually removes the folder', !folderExists(late.relativeDir), late.relativeDir)
  }

  // ── 14. source guard: the delete IPC must release the resident pi session
  // BEFORE removing the folder (an open transcript handle left empty folders).
  {
    const src = readFileSync(new URL('../sessionIpc.ts', import.meta.url), 'utf8')
    const from = src.indexOf("ipcMain.handle('session:deleteDir'")
    const rest = src.slice(from + 20)
    const body = rest.slice(0, rest.indexOf('ipcMain.handle('))
    const iDispose = body.indexOf('disposeResidentSession')
    const iDelete = body.indexOf('deleteSessionDir(')
    check(
      'delete IPC releases the resident session before the folder remove',
      iDispose > -1 && iDelete > -1 && iDispose < iDelete,
      `dispose@${iDispose} delete@${iDelete}`,
    )
    check('delete IPC schedules a background retry when the folder survives', body.includes('scheduleSessionDirCleanup'))
  }
} finally {
  try { rmSync(dataRoot, { recursive: true, force: true }) } catch { /* ignore */ }
}

console.log(failed === 0 ? '\nOK — session store hygiene' : `\n${failed} FAILED`)
process.exit(failed === 0 ? 0 : 1)

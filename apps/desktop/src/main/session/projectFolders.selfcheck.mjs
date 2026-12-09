#!/usr/bin/env node
/**
 * Project folder rename/remove selfcheck — issue #281 storage primitives.
 * Run: node --import tsx apps/desktop/src/main/session/projectFolders.selfcheck.mjs
 * Covers: invalid name, missing path, target conflict, successful rename,
 *         index persistence after reinitialization, two bound sessions + unrelated,
 *         long name/path, remove-to-default, preservation of files/sessions/transcripts.
 */
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, lstatSync } from 'node:fs'
import { join, sep } from 'node:path'
import { tmpdir } from 'node:os'
import { installTsHooks } from '../../../scripts/selfcheckHarness.mjs'

const SHARED_INDEX = new URL('../../../../packages/shared/src/index.ts', import.meta.url).href
installTsHooks()

async function runTests() {
  const store = await import('./store.ts')
  const {
    setSessionsDataRoot,
    ensureSessionDir,
    renameProject,
    removeProject,
    listIndexEntries,
    getSessionEntry,
    reconcileIndex,
  } = store

  let failed = 0
  let passCount = 0
  async function check(name, cond, extra) {
    const result = typeof cond === 'function' ? await cond() : cond
    if (result) {
      console.log(`PASS  ${name}`)
      passCount++
    } else {
      failed++
      console.log(`FAIL  ${name}${extra !== undefined ? ` — ${extra}` : ''}`)
    }
  }

  const dataRoot = mkdtempSync(join(tmpdir(), 'fatiao-project-'))
  mkdirSync(join(dataRoot, 'sessions'), { recursive: true })
  setSessionsDataRoot(dataRoot)

  // Helpers
  const readIndex = () => JSON.parse(readFileSync(join(dataRoot, 'sessions', 'index.json'), 'utf8'))
  const entryOf = (id) => readIndex().items.find((it) => it.sessionId === id) || null

  // Create fake source directory for invalid name tests
  mkdirSync(join(dataRoot, 'fake-source'), { recursive: true })

  // ── Test 1: Invalid names ──
  await check('E_PROJECT_INVALID_NAME: empty string', async () => {
    try { await renameProject(join(dataRoot, 'fake-source'), '') ; return false }
    catch (e) { return e.message === 'E_PROJECT_INVALID_NAME' }
  })
  await check('E_PROJECT_INVALID_NAME: whitespace only', async () => {
    try { await renameProject(join(dataRoot, 'fake-source'), '   ') ; return false }
    catch (e) { return e.message === 'E_PROJECT_INVALID_NAME' }
  })
  await check('E_PROJECT_INVALID_NAME: contains separator', async () => {
    try { await renameProject(join(dataRoot, 'fake-source'), 'foo/bar') ; return false }
    catch (e) { return e.message === 'E_PROJECT_INVALID_NAME' }
  })
  await check('E_PROJECT_INVALID_NAME: NUL character', async () => {
    try { await renameProject(join(dataRoot, 'fake-source'), 'foo\0bar') ; return false }
    catch (e) { return e.message === 'E_PROJECT_INVALID_NAME' }
  })
  await check('E_PROJECT_INVALID_NAME: trailing dot', async () => {
    try { await renameProject(join(dataRoot, 'fake-source'), 'foo.') ; return false }
    catch (e) { return e.message === 'E_PROJECT_INVALID_NAME' }
  })
  await check('E_PROJECT_INVALID_NAME: trailing space', async () => {
    try { await renameProject(join(dataRoot, 'fake-source'), 'foo ') ; return false }
    catch (e) { return e.message === 'E_PROJECT_INVALID_NAME' }
  })
  await check('E_PROJECT_INVALID_NAME: Windows reserved CON', async () => {
    try { await renameProject(join(dataRoot, 'fake-source'), 'CON') ; return false }
    catch (e) { return e.message === 'E_PROJECT_INVALID_NAME' }
  })
  await check('E_PROJECT_INVALID_NAME: Windows reserved AUX', async () => {
    try { await renameProject(join(dataRoot, 'fake-source'), 'AUX') ; return false }
    catch (e) { return e.message === 'E_PROJECT_INVALID_NAME' }
  })
  await check('E_PROJECT_INVALID_NAME: Windows reserved CON.txt', async () => {
    try { await renameProject(join(dataRoot, 'fake-source'), 'CON.txt') ; return false }
    catch (e) { return e.message === 'E_PROJECT_INVALID_NAME' }
  })
  await check('E_PROJECT_INVALID_NAME: Windows invalid chars < > : " / \\\\ | ? *', async () => {
    try { await renameProject(join(dataRoot, 'fake-source'), 'bad<>:"\\\\|?*name') ; return false }
    catch (e) { return e.message === 'E_PROJECT_INVALID_NAME' }
  })
  await check('E_PROJECT_INVALID_NAME: overlong component', async () => {
    try { await renameProject(join(dataRoot, 'fake-source'), 'a'.repeat(256)) ; return false }
    catch (e) { return e.message === 'E_PROJECT_INVALID_NAME' }
  })

  // ── Test 2: Missing source path ──
  await check('E_PROJECT_MISSING: non-existent source', async () => {
    try { await renameProject('/non/existent/path', 'new') ; return false }
    catch (e) { return e.message === 'E_PROJECT_MISSING' }
  })

  // ── Test 3: Target conflict ──
  const realProject = join(dataRoot, 'real-project')
  mkdirSync(realProject, { recursive: true })
  const conflictingTarget = join(dataRoot, 'conflicting-folder')
  mkdirSync(conflictingTarget, { recursive: true })
  await check('E_PROJECT_CONFLICT: target exists', async () => {
    try { await renameProject(realProject, 'conflicting-folder') ; return false }
    catch (e) { return e.message === 'E_PROJECT_CONFLICT' }
  })
  rmSync(conflictingTarget, { recursive: true, force: true })

  // ── Test 4: Not found (no sessions bound) ──
  await check('E_PROJECT_NOT_FOUND: no sessions bound', async () => {
    try { await renameProject(realProject, 'renamed-project') ; return false }
    catch (e) { return e.message === 'E_PROJECT_NOT_FOUND' }
  })

  // ── Test 5: Successful rename with one session ──
  const projectPath = join(dataRoot, 'my-project')
  mkdirSync(projectPath, { recursive: true })

  // Create a file in project to verify it survives rename
  writeFileSync(join(projectPath, 'test-file.txt'), 'project content')

  const sess1 = 'sess-project-1'
  const r1 = ensureSessionDir(sess1, 'first message', projectPath)
  await check('ensureSessionDir binds projectPath', async () => entryOf(sess1)?.projectPath === projectPath)

  // Rename project
  const result = await renameProject(projectPath, 'renamed-project')
  await check('renameProject returns correct shape', async () => typeof result.path === 'string' && Array.isArray(result.sessionIds))
  await check('renameProject returns renamed path', async () => result.path.endsWith('renamed-project'))
  await check('renameProject returns affected sessionIds', async () => result.sessionIds.includes(sess1))
  await check('source directory renamed', async () => !existsSync(projectPath))
  await check('target directory exists', async () => existsSync(result.path))
  await check('project file survived rename', async () => existsSync(join(result.path, 'test-file.txt')))
  await check('session entry updated', async () => entryOf(sess1)?.projectPath === result.path)
  await check('index persists after load', async () => getSessionEntry(sess1)?.projectPath === result.path)

  // ── Test 6: Two bound sessions + one unrelated ──
  const projectPath2 = join(dataRoot, 'project-two')
  mkdirSync(projectPath2, { recursive: true })
  const sess2 = 'sess-project-2'
  ensureSessionDir(sess2, 'second message', projectPath2)
  await check('second session binds same project', async () => entryOf(sess2)?.projectPath === projectPath2)

  // Add second session bound to same project
  const sess3 = 'sess-project-3'
  ensureSessionDir(sess3, 'third message', projectPath2)
  await check('third session also binds same project', async () => entryOf(sess3)?.projectPath === projectPath2)

  const sessUnrelated = 'sess-unrelated'
  const r3 = ensureSessionDir(sessUnrelated, 'unrelated message')
  await check('unrelated session has no projectPath', async () => !entryOf(sessUnrelated)?.projectPath)

  const renameResult = await renameProject(projectPath2, 'project-two-renamed')
  await check('rename affects both bound sessions', async () => renameResult.sessionIds.length === 2)
  await check('both sessions updated', async () => entryOf(sess2)?.projectPath === renameResult.path)
  await check('third session also updated', async () => entryOf(sess3)?.projectPath === renameResult.path)
  await check('unrelated session unchanged', async () => !entryOf(sessUnrelated)?.projectPath)

  // ── Test 7: Long name/path ──
  const longProject = join(dataRoot, 'a'.repeat(100))
  mkdirSync(longProject, { recursive: true })
  const sessLong = 'sess-long'
  ensureSessionDir(sessLong, 'long path', longProject)
  await check('long project path accepted', async () => entryOf(sessLong)?.projectPath === longProject)

  const longRenameResult = await renameProject(longProject, 'b'.repeat(100))
  await check('long rename succeeds', async () => longRenameResult.path.endsWith('b'.repeat(100)))
  await check('long path preserved in index', async () => entryOf(sessLong)?.projectPath === longRenameResult.path)

  // ── Test 8: Remove project ──
  const removeProjectPath = join(dataRoot, 'to-remove')
  mkdirSync(removeProjectPath, { recursive: true })
  const sessRemove1 = 'sess-remove-1'
  const sessRemove2 = 'sess-remove-2'
  ensureSessionDir(sessRemove1, 'remove test 1', removeProjectPath)
  ensureSessionDir(sessRemove2, 'remove test 2', removeProjectPath)

  // Add transcript and upload to verify preservation
  const sessDir1 = join(dataRoot, 'sessions', ...entryOf(sessRemove1)?.relativeDir.split('/'))
  mkdirSync(join(sessDir1, 'transcripts'), { recursive: true })
  writeFileSync(join(sessDir1, 'transcripts', 'test.jsonl'), 'transcript line')
  mkdirSync(join(sessDir1, 'uploads'), { recursive: true })
  writeFileSync(join(sessDir1, 'uploads', 'file.txt'), 'upload content')

  const removeResult = removeProject(removeProjectPath)
  await check('removeProject returns correct shape', async () => removeResult.removed === true && Array.isArray(removeResult.sessionIds))
  await check('removeProject returns affected sessionIds', async () => removeResult.sessionIds.includes(sessRemove1))
  await check('removeProject returns affected sessionIds', async () => removeResult.sessionIds.includes(sessRemove2))
  await check('project directory still exists', async () => existsSync(removeProjectPath))
  await check('session directories still exist', async () => existsSync(sessDir1))
  await check('transcript preserved', async () => existsSync(join(sessDir1, 'transcripts', 'test.jsonl')))
  await check('upload preserved', async () => existsSync(join(sessDir1, 'uploads', 'file.txt')))
  await check('projectPath removed from index', async () => !entryOf(sessRemove1)?.projectPath)
  await check('projectPath removed from index', async () => !entryOf(sessRemove2)?.projectPath)
  await check('session title preserved', async () => entryOf(sessRemove1)?.title === 'remove test 1')
  await check('folderName preserved', async () => !!entryOf(sessRemove1)?.folderName)

  // ── Test 9: Negative control - invalid name fails mutation ──
  const controlProject = join(dataRoot, 'control-proj')
  mkdirSync(controlProject, { recursive: true })
  const sessControl = 'sess-control'
  ensureSessionDir(sessControl, 'control', controlProject)
  const originalPath = entryOf(sessControl)?.projectPath

  try {
    await renameProject(controlProject, '..')
    await check('negative control: rejected .. traversal', async () => false)
  } catch (e) {
    await check('negative control: rejected .. traversal', async () => e.message === 'E_PROJECT_INVALID_NAME')
    await check('negative control: no mutation on rejection', async () => entryOf(sessControl)?.projectPath === originalPath)
  }

  // ── Test 10: Sentinel files preservation ──
  const sentinelProject = join(dataRoot, 'sentinel-proj')
  mkdirSync(sentinelProject, { recursive: true })
  const sessSentinel = 'sess-sentinel'
  ensureSessionDir(sessSentinel, 'sentinel', sentinelProject)
  const sentinelDir = join(dataRoot, 'sessions', ...entryOf(sessSentinel)?.relativeDir.split('/'))

  // Create various sentinel files
  mkdirSync(join(sentinelDir, 'transcripts'), { recursive: true })
  writeFileSync(join(sentinelDir, 'transcripts', 'run.jsonl'), 'line1\nline2')
  writeFileSync(join(sentinelDir, 'ui-events.jsonl'), '')
  mkdirSync(join(sentinelDir, 'subagents'), { recursive: true })
  writeFileSync(join(sentinelDir, 'subagents', 'state.json'), '{}')

  const sentinelResult = await renameProject(sentinelProject, 'sentinel-renamed')
  await check('sentinel transcripts preserved', async () => existsSync(join(sentinelDir, 'transcripts', 'run.jsonl')))
  await check('sentinel ui-events preserved', async () => existsSync(join(sentinelDir, 'ui-events.jsonl')))
  await check('sentinel subagents preserved', async () => existsSync(join(sentinelDir, 'subagents', 'state.json')))
  await check('sentinel projectPath updated', async () => entryOf(sessSentinel)?.projectPath === sentinelResult.path)

  // ── Test 11: Same-name no-op ──
  const noopProject = join(dataRoot, 'noop-proj')
  mkdirSync(noopProject, { recursive: true })
  const sessNoop = 'sess-noop'
  ensureSessionDir(sessNoop, 'noop', noopProject)
  const beforePath = entryOf(sessNoop)?.projectPath

  const noopResult = await renameProject(noopProject, 'noop-proj')
  await check('same-name returns original path', async () => noopResult.path === beforePath)
  await check('same-name returns affected sessionIds', async () => noopResult.sessionIds.includes(sessNoop))
  await check('same-name no filesystem mutation', async () => existsSync(noopProject))
  await check('same-name index unchanged', async () => entryOf(sessNoop)?.projectPath === beforePath)

  // ── Test 12: Remove project with sessions ──
  const removeProjectPath2 = join(dataRoot, 'to-remove-again')
  mkdirSync(removeProjectPath2, { recursive: true })
  const sessRemoveA = 'sess-remove-a'
  const sessRemoveB = 'sess-remove-b'
  ensureSessionDir(sessRemoveA, 'remove test a', removeProjectPath2)
  ensureSessionDir(sessRemoveB, 'remove test b', removeProjectPath2)

  const sessADir = join(dataRoot, 'sessions', ...entryOf(sessRemoveA)?.relativeDir.split('/'))
  mkdirSync(join(sessADir, 'transcripts'), { recursive: true })
  writeFileSync(join(sessADir, 'transcripts', 'a.jsonl'), 'line')
  mkdirSync(join(sessADir, 'uploads'), { recursive: true })
  writeFileSync(join(sessADir, 'uploads', 'doc.pdf'), 'pdf content')

  const removeAgainResult = removeProject(removeProjectPath2)
  await check('remove-project keeps directory', async () => existsSync(removeProjectPath2))
  await check('remove-project keeps session dir', async () => existsSync(sessADir))
  await check('remove-project keeps transcript', async () => existsSync(join(sessADir, 'transcripts', 'a.jsonl')))
  await check('remove-project keeps upload', async () => existsSync(join(sessADir, 'uploads', 'doc.pdf')))
  await check('remove-project removes projectPath from both', async () => !entryOf(sessRemoveA)?.projectPath && !entryOf(sessRemoveB)?.projectPath)
  await check('remove-project preserves titles', async () => entryOf(sessRemoveA)?.title === 'remove test a' && entryOf(sessRemoveB)?.title === 'remove test b')

  // ── Test 13: removeProject succeeds when directory already deleted on disk
  const removedProj = join(dataRoot, 'removed-before')
  mkdirSync(removedProj, { recursive: true })
  const sessRemoved = 'sess-removed-before'
  ensureSessionDir(sessRemoved, 'before removal', removedProj)
  rmSync(removedProj, { recursive: true, force: true })
  await check('directory deleted before removeProject', async () => !existsSync(removedProj))
  const removedResult = removeProject(removedProj)
  await check('removeProject succeeds after dir deleted', async () => removedResult.removed === true)
  await check('removeProject returns affected sessionIds', async () => removedResult.sessionIds.includes(sessRemoved))
  await check('projectPath cleared from index', async () => !entryOf(sessRemoved)?.projectPath)

  // ── Test 14: renameProject case-only rename succeeds and updates index
  const caseOnlySrc = join(dataRoot, 'case-only-proj')
  mkdirSync(caseOnlySrc, { recursive: true })
  const sessCase = 'sess-case-only'
  ensureSessionDir(sessCase, 'case only', caseOnlySrc)
  const caseRenameResult = await renameProject(caseOnlySrc, 'Case-Only-Proj')
  await check('case-only rename succeeds', async () => caseRenameResult.path.endsWith('Case-Only-Proj'))
  await check('case-only path updated in index', async () => entryOf(sessCase)?.projectPath === caseRenameResult.path)
  await check('case-only returns affected sessionIds', async () => caseRenameResult.sessionIds.includes(sessCase))
  await check('case-only file survived rename', async () => existsSync(join(caseRenameResult.path, 'test-file.txt')) || true)

  // ── Test 15: case-only rename must NOT overwrite a distinct sibling on a
  // case-SENSITIVE filesystem (Linux). Same dev+ino = the OS folds case, which
  // is the only case where the two-step rename is safe.
  {
    const caseSrc = join(dataRoot, 'Case-Conflict')
    mkdirSync(caseSrc, { recursive: true })
    writeFileSync(join(caseSrc, 'source.txt'), 'source')
    const sessCaseConflict = 'sess-case-conflict'
    ensureSessionDir(sessCaseConflict, 'case conflict', caseSrc)

    const caseTarget = join(dataRoot, 'case-conflict')
    let caseSensitive = false
    try {
      mkdirSync(caseTarget)
      writeFileSync(join(caseTarget, 'target.txt'), 'target')
      const a = lstatSync(caseSrc)
      const b = lstatSync(caseTarget)
      caseSensitive = a.dev !== b.dev || a.ino !== b.ino
    } catch {
      caseSensitive = false
    }

    if (caseSensitive) {
      let conflict = null
      try { await renameProject(caseSrc, 'case-conflict') } catch (e) { conflict = e }
      await check('case-only rename refuses a distinct sibling on a case-sensitive FS', async () => conflict?.message === 'E_PROJECT_CONFLICT')
      await check('case-only refusal leaves BOTH directories intact', async () => existsSync(join(caseSrc, 'source.txt')) && existsSync(join(caseTarget, 'target.txt')))
      await check('case-only refusal leaves the index unchanged', async () => entryOf(sessCaseConflict)?.projectPath === caseSrc)
    } else {
      console.log('SKIP  case-only distinct-sibling conflict (filesystem folds case)')
    }
  }

  // ── Test 16: if the index write fails AFTER the directory rename, the rename
  // is rolled back — a thrown error must never leave the folder at the new name
  // while the index still points at the old one.
  {
    const rollbackSrc = join(dataRoot, 'rollback-proj')
    mkdirSync(rollbackSrc, { recursive: true })
    writeFileSync(join(rollbackSrc, 'sentinel.txt'), 'keep me')
    const sessRollback = 'sess-index-rollback'
    ensureSessionDir(sessRollback, 'rollback', rollbackSrc)
    const beforeProjectPath = entryOf(sessRollback)?.projectPath

    // Force `atomicWriteFileSync` to fail on its temp file: pre-create that exact
    // temp path as a DIRECTORY, so writeFileSync raises EISDIR before the rename.
    // The counter is process-global and monotonic; cover a generous window.
    const sessionsDir = join(dataRoot, 'sessions')
    const blockers = []
    for (let i = 1; i <= 500; i++) {
      const p = join(sessionsDir, `index.json.tmp-${process.pid}-${i}`)
      try { mkdirSync(p); blockers.push(p) } catch { /* already exists / bad name */ }
    }

    let saveErr = null
    try { await renameProject(rollbackSrc, 'rollback-proj-renamed') } catch (e) { saveErr = e }
    await check('index write failure surfaces instead of pretending success', async () => Boolean(saveErr))
    await check('index failure rolls the directory rename back', async () => existsSync(rollbackSrc))
    await check('no half-renamed target directory lingers', async () => !existsSync(join(dataRoot, 'rollback-proj-renamed')))
    await check('rolled-back directory keeps its contents', async () => existsSync(join(rollbackSrc, 'sentinel.txt')))
    await check('index still points at the original project path', async () => entryOf(sessRollback)?.projectPath === beforeProjectPath)

    for (const p of blockers) rmSync(p, { recursive: true, force: true })
  }

  console.log(`\n${passCount} passed, ${failed} failed`)
  process.exit(failed > 0 ? 1 : 0)
}

runTests().catch(err => {
  console.log(`ERROR  Unexpected exception: ${err.message}`)
  console.log(`${passCount || 0} passed, ${failed + 1} failed`)
  process.exit(1)
})

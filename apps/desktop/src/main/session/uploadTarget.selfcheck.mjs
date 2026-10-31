#!/usr/bin/env node
/**
 * Self-check for `resolveUploadsTarget` — the #21 concurrent-attach race.
 * Run: node --import tsx apps/desktop/src/main/session/uploadTarget.selfcheck.mjs
 *
 * The bug: `session:uploadFiles` resolved the destination BEFORE opening the modal
 * picker. Two attach clicks in flight both targeted `.staging/<id>/uploads/`; the
 * first upload's materialisation (ensureSessionDir → moveStagedUploads) deletes
 * that whole tree, so the second copyFileSync hit a missing parent and surfaced
 * 「文件上传失败」 while the file did end up attached (real machine: 18/20 runs).
 *
 * Checks: the draft target, the stale-target ENOENT (the bug, reproduced here at
 * the filesystem level), the post-picker target landing in the real folder, and a
 * source-order guard that the resolution stays after the picker.
 */
import { registerHooks } from 'node:module'
import { randomUUID } from 'node:crypto'
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

const SHARED_INDEX = new URL('../../../../packages/shared/src/index.ts', import.meta.url).href
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === '@fatiao/shared') return { url: SHARED_INDEX, shortCircuit: true }
    const parent = context.parentURL || ''
    const fromSource = /\.ts$/.test(parent) && !/node_modules/.test(parent)
    if (fromSource && (specifier.startsWith('./') || specifier.startsWith('../')) && !/\.(ts|mjs|cjs|js|json)$/.test(specifier)) {
      return nextResolve(specifier + '.ts', context)
    }
    return nextResolve(specifier, context)
  },
})

const { setSessionsDataRoot, ensureSessionDir, moveStagedUploads, sessionStagingRootAbs, getSessionEntry, resolveSessionCwd, getSessionsDataRoot } = await import('./store.ts')
const { resolveUploadsTarget } = await import('./uploadTarget.ts')

let failed = 0
function check(name, cond, extra) {
  if (cond) console.log(`PASS  ${name}`)
  else {
    failed++
    console.log(`FAIL  ${name}${extra !== undefined ? ` — ${extra}` : ''}`)
  }
}

const dataRoot = mkdtempSync(join(tmpdir(), 'fatiao-uploadtarget-'))
setSessionsDataRoot(dataRoot)

try {
  const src = join(dataRoot, 'src-file.html')
  writeFileSync(src, '<p>attachment</p>', 'utf8')

  // ── 1. an unsent draft stages into `.staging/<id>/uploads` ──
  const draft = randomUUID()
  const stagingRoot = sessionStagingRootAbs(draft)
  const t1 = resolveUploadsTarget(draft)
  check('draft target is the staging tree', t1.cwdForUploads === stagingRoot, `${t1.cwdForUploads} vs ${stagingRoot}`)
  check('draft uploads dir is created', existsSync(t1.uploadsDir))
  check('draft has no index entry yet', getSessionEntry(draft) === null)

  // ── 2. the race: the OTHER attach materialises the session while a copy is pending ──
  const stale = resolveUploadsTarget(draft) // what the old code captured before the modal
  const real = ensureSessionDir(draft, 'hi')
  // #192: the session's upload target is its AGENT CWD under
  // library/files/<sessionId>/uploads — the sessions/ storage folder keeps only
  // transcripts, and deleteSessionAssets no longer recreates it.
  const realCwd = resolveSessionCwd(draft, getSessionsDataRoot())
  const realUploads = join(realCwd, 'uploads')
  moveStagedUploads(draft, realCwd)
  check('materialisation deleted `.staging/<id>`', !existsSync(stagingRoot))
  check('session upload target now exists', existsSync(realUploads))

  let enoent = null
  try {
    copyFileSync(src, join(stale.uploadsDir, 'late.html'))
  } catch (e) {
    enoent = e
  }
  check(
    '#21: a pre-picker target is gone → copyFileSync ENOENT (the reported bug)',
    enoent !== null && enoent.code === 'ENOENT',
    enoent ? `code=${enoent.code}` : 'copy unexpectedly succeeded',
  )

  // ── 3. the fix: resolving after the picker survives the same materialisation ──
  const fresh = resolveUploadsTarget(draft)
  check('post-picker target is the real session upload target', fresh.uploadsDir === realUploads, fresh.uploadsDir)
  copyFileSync(src, join(fresh.uploadsDir, 'late.html'))
  check('the concurrent attach now lands in the real folder', existsSync(join(realUploads, 'late.html')))

  // ── 4. idempotent for an already-materialised session ──
  const again = resolveUploadsTarget(draft)
  check('repeat resolution stays in the real folder', again.uploadsDir === realUploads && again.cwdForUploads === realCwd)

  // ── 5. source-order guard: the resolution must stay AFTER the picker ──
  const ipc = readFileSync(new URL('../sessionIpc.ts', import.meta.url), 'utf8')
  const start = ipc.indexOf("session:uploadFiles")
  const end = ipc.indexOf("ipcMain.handle('session:dropStagedUpload'")
  const handler = start >= 0 && end > start ? ipc.slice(start, end) : ''
  check('upload handler found in sessionIpc.ts', handler.length > 0)
  const at = handler.indexOf('resolveUploadsTarget(')
  const picker = handler.indexOf('showOpenDialog')
  check('the destination is resolved after the picker returns', picker >= 0 && at > picker, `picker=${picker} resolve=${at}`)
  check('nothing creates the uploads dir before the picker', !handler.slice(0, picker).includes('mkdirSync'))

  // ── 6. signing out: the staging helpers still behave (no regression in store) ──
  const other = randomUUID()
  const t2 = resolveUploadsTarget(other)
  check('a second draft gets its own staging tree', t2.cwdForUploads === sessionStagingRootAbs(other) && t2.cwdForUploads !== t1.cwdForUploads)
} finally {
  rmSync(dataRoot, { recursive: true, force: true })
}

console.log(failed === 0 ? 'ALL PASS' : `${failed} FAILED`)
process.exit(failed === 0 ? 0 : 1)

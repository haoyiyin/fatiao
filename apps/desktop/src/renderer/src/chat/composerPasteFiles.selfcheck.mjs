#!/usr/bin/env node
/**
 * QA-1029b lane D — pasting an image into the composer must attach it.
 * Run: node apps/desktop/src/renderer/src/chat/composerPasteFiles.selfcheck.mjs
 *
 * The bug this guards: `handlePaste` used to `preventDefault()` unconditionally and
 * then read only `text/plain`, so a clipboard image died silently (defaultPrevented
 * true, no chip, no toast). Paste now hands files to the SAME `attachFiles` path the
 * drop handler uses.
 *
 * Plain node, no jsdom: one pure function (`pastedFileList`) plus source shape.
 * `File` exists in node 20+; the source assertions read the .tsx as text.
 */
import { readFileSync } from 'node:fs'
import assert from 'node:assert/strict'
import { pastedFileList } from './composerPasteFiles.ts'

let checks = 0
let failed = 0
function check(name, fn) {
  checks++
  try {
    fn()
    console.log(`PASS  ${name}`)
  } catch (e) {
    failed++
    console.error(`FAIL  ${name}: ${e.message}`)
  }
}

const T = Date.UTC(2026, 9, 30, 4, 5, 6) // fixed clock: no dependence on where the gate runs
const read = (rel) => readFileSync(new URL(rel, import.meta.url), 'utf8')
const chipSrc = read('./KbChipInput.tsx')
const composerSrc = read('./ChatComposer.tsx')

/** Body of a top-level `const NAME = useCallback(...)` up to the next top-level const. */
function block(src, marker) {
  const start = src.indexOf(marker)
  assert.notEqual(start, -1, `${marker} not found`)
  const rest = src.slice(start + marker.length)
  const next = rest.search(/\n {2}const [a-zA-Z]/)
  return next === -1 ? rest : rest.slice(0, next)
}

// ── pastedFileList: 6 cases ────────────────────────────────────────────────────
check('pastedFileList: empty clipboard file list is a no-op', () => {
  assert.deepEqual(pastedFileList([], T), [])
  assert.deepEqual(pastedFileList({ length: 0 }, T), [])
})

check('pastedFileList: one named image is kept verbatim', () => {
  const f = new File([new Uint8Array([1, 2, 3])], 'screen.png', { type: 'image/png' })
  const out = pastedFileList([f], T)
  assert.equal(out.length, 1)
  assert.equal(out[0].name, 'screen.png')
  assert.equal(out[0].type, 'image/png')
})

check('pastedFileList: a copied non-image FILE is attachable (not a no-op)', () => {
  // Copying a file in Explorer/Finder and pasting yields `Files`, not a bitmap. The
  // image-only filter dropped these silently — the paste looked dead.
  const txt = new File(['hello'], 'notes.txt', { type: 'text/plain' })
  const pdf = new File(['x'], 'paper.pdf', { type: 'application/pdf' })
  const docx = new File(['x'], '报告.docx', {
    type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  })
  const out = pastedFileList([txt, pdf, docx], T)
  assert.equal(out.length, 3)
  assert.deepEqual(out.map((f) => f.name), ['notes.txt', 'paper.pdf', '报告.docx'])
})

check('pastedFileList: a nameless file of unknown type is left out', () => {
  // Ingest would have to invent an extension; guessing on a binary is worse than
  // dropping it. Anonymous images are unaffected (they get pasted-<HHMMSS>.png).
  const namelessUnknown = new File([new Uint8Array([1])], '', { type: '' })
  assert.deepEqual(pastedFileList([namelessUnknown], T), [])
})

check('pastedFileList: an unnamed image gets pasted-<HHMMSS>.png', () => {
  const anonymous = new File([new Uint8Array([9])], '', { type: 'image/png' })
  const out = pastedFileList([anonymous], T)
  assert.equal(out.length, 1)
  assert.match(out[0].name, /^pasted-\d{6}\.png$/)
  assert.equal(out[0].type, 'image/png', 'mime survives the rename')
  assert.equal(out[0].size, 1, 'bytes survive the rename')
})

check('pastedFileList: two unnamed images in one paste get distinct names', () => {
  const a = new File([new Uint8Array([1])], '', { type: 'image/png' })
  const b = new File([new Uint8Array([2])], '', { type: 'image/png' })
  const out = pastedFileList([a, b], T)
  assert.equal(out.length, 2)
  assert.notEqual(out[0].name, out[1].name, 'same-second pastes must not collide on one name')
})

check('pastedFileList: a named CJK image keeps its name byte-for-byte', () => {
  const cjk = new File([new Uint8Array([7])], '截图 2026-10-30 12.00.00.png', { type: 'image/png' })
  const out = pastedFileList([cjk], T)
  assert.equal(out.length, 1)
  assert.equal(out[0].name, '截图 2026-10-30 12.00.00.png')
})

// ── KbChipInput.handlePaste ───────────────────────────────────────────────────
check('handlePaste hands files to onPasteFiles and preventDefaults only when it acts', () => {
  const body = block(chipSrc, 'const handlePaste = useCallback')
  assert.ok(body.length > 0, 'handlePaste body found')
  const pd = body.indexOf('e.preventDefault()')
  assert.notEqual(pd, -1, 'the text branch still owns the event')
  // the CALL, not the guard condition — mutating the call away must red here
  const call = body.indexOf('onPasteFilesRef.current(Array.from(files))')
  const text = body.indexOf("getData('text/plain')")
  const guard = body.indexOf('if (onPasteFilesRef.current')
  assert.notEqual(call, -1, 'handlePaste CALLS the onPasteFiles prop with the clipboard files')
  assert.notEqual(text, -1, 'the text branch survived')
  assert.notEqual(guard, -1, 'the file branch is guarded on the prop')
  assert.ok(call < text, 'files are handled BEFORE the text/plain branch')
  assert.ok(guard < pd, 'no preventDefault before the file decision (that was the bug)')
  assert.ok(
    !/^\s*e\.preventDefault\(\)\s*\n\s*const text/.test(body),
    'the unconditional leading preventDefault() must not come back',
  )
  assert.match(chipSrc, /onPasteFiles\?: \(files: File\[\]\) => void/, 'the prop is optional and File[]-typed')
})

// ── ChatComposer: one upload path, two call sites ────────────────────────────
check('ChatComposer: ONE attachFiles helper, reached from drop and paste', () => {
  const defs = composerSrc.match(/const attachFiles = useCallback/g) ?? []
  assert.equal(defs.length, 1, 'exactly one attachFiles helper')
  const helper = block(composerSrc, 'const attachFiles = useCallback')
  assert.match(helper, /withAttachLock\(sid,/, 'keeps the attach lock')
  assert.match(helper, /collectDroppedFiles\(\{ files: incoming \}, remaining\)/, 'keeps the ATTACHMENT_MAX cap')
  assert.match(helper, /sessionIngestFiles\(\{ sessionId: sid, files \}\)/, 'keeps the single ingest IPC')
  assert.match(helper, /insertAttachment\(attachment\)/, 'still hangs the chips')

  const drop = block(composerSrc, 'const handleDrop = useCallback')
  const paste = block(composerSrc, 'const handlePasteFiles = useCallback')
  assert.match(drop, /attachFiles\(e\.dataTransfer\.files\)/, 'handleDrop goes through attachFiles')
  assert.match(paste, /attachFiles\(pasted\)/, 'paste goes through attachFiles')
  assert.match(paste, /pastedFileList\(files\)/, 'paste filters/sanitises via the pure helper')
  assert.ok(
    !/sessionIngestFiles/.test(drop) && !/sessionIngestFiles/.test(paste),
    'neither call site kept its own copy of the ingest logic',
  )
  assert.match(composerSrc, /onPasteFiles=\{handlePasteFiles\}/, 'ChatComposer passes the prop')
})

if (failed) {
  console.error(`\ncomposerPasteFiles.selfcheck: ${failed}/${checks} FAILED`)
  process.exit(1)
}
console.log(`\ncomposerPasteFiles.selfcheck: all ${checks} passed`)

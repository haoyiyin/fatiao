import assert from 'node:assert/strict'
import { mergeDraftAndFiles } from './mergeDraftAndFiles.mjs'

let fails = 0
function check(name, fn) {
  try { fn(); console.log('PASS ' + name) } catch (e) { fails++; console.log('FAIL ' + name + ': ' + e.message) }
}

check('1 after save-mark: uploading draft with no file -> single draft keyed pickId', () => {
  const r = mergeDraftAndFiles([{ pickId: 'p1', name: 'a.pdf', size: 10, phase: 'uploading' }], [])
  assert.equal(r.length, 1)
  assert.equal(r[0].kind, 'draft')
  assert.equal(r[0].key, 'p1')
})

check('2 pending file appears same name+size -> same-row morph file keyed pickId', () => {
  const r = mergeDraftAndFiles([{ pickId: 'p1', name: 'a.pdf', size: 10, phase: 'uploading' }], [{ id: 'f1', name: 'a.pdf', size: 10, status: 'pending' }])
  assert.equal(r.length, 1)
  assert.equal(r[0].kind, 'file')
  assert.equal(r[0].key, 'p1')
  assert.equal(r[0].file.id, 'f1')
})

check('3 after consumed drop (no drafts) -> single file keyed fileId', () => {
  const r = mergeDraftAndFiles([], [{ id: 'f1', name: 'a.pdf', size: 10, status: 'done' }])
  assert.equal(r.length, 1)
  assert.equal(r[0].kind, 'file')
  assert.equal(r[0].key, 'f1')
})

check('4 two drafts + unrelated file -> no cross-claim', () => {
  const r = mergeDraftAndFiles(
    [{ pickId: 'p1', name: 'a.pdf', size: 10 }, { pickId: 'p2', name: 'b.pdf', size: 20 }],
    [{ id: 'f9', name: 'c.pdf', size: 99, status: 'done' }]
  )
  assert.equal(r.length, 3)
  assert.equal(r[0].kind, 'draft'); assert.equal(r[0].key, 'p1')
  assert.equal(r[1].kind, 'draft'); assert.equal(r[1].key, 'p2')
  assert.equal(r[2].kind, 'file'); assert.equal(r[2].key, 'f9')
})

check('5 failure no file -> draft stays', () => {
  const r = mergeDraftAndFiles([{ pickId: 'p1', name: 'a.pdf', size: 10 }], [])
  assert.equal(r.length, 1)
  assert.equal(r[0].kind, 'draft')
  assert.equal(r[0].key, 'p1')
})

check('6 failure but pending file landed (phase cleared) -> claim via pending status', () => {
  const r = mergeDraftAndFiles([{ pickId: 'p1', name: 'a.pdf', size: 10 }], [{ id: 'f1', name: 'a.pdf', size: 10, status: 'pending' }])
  assert.equal(r.length, 1)
  assert.equal(r[0].kind, 'file')
  assert.equal(r[0].key, 'p1')
})

check('7 two same-name same-size drafts uploading + two matching files -> first unmatched wins (ponytail ceiling)', () => {
  const r = mergeDraftAndFiles(
    [{ pickId: 'p1', name: 'a.pdf', size: 10, phase: 'uploading' }, { pickId: 'p2', name: 'a.pdf', size: 10, phase: 'uploading' }],
    [{ id: 'f1', name: 'a.pdf', size: 10, status: 'pending' }, { id: 'f2', name: 'a.pdf', size: 10, status: 'pending' }]
  )
  assert.equal(r.length, 2)
  assert.equal(r[0].kind, 'file'); assert.equal(r[0].key, 'p1'); assert.equal(r[0].file.id, 'f1')
  assert.equal(r[1].kind, 'file'); assert.equal(r[1].key, 'p2'); assert.equal(r[1].file.id, 'f2')
})

if (fails) { console.error(fails + ' failed'); process.exit(1) }
console.log('all PASS')

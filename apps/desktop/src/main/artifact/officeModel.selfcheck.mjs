/**
 * Run: cd /c/Users/example/fatiao && node C:/Users/example/fatiao-preview-fix/apps/desktop/src/main/artifact/officeModel.selfcheck.mjs
 */
import { createRequire } from 'module'
const require = createRequire(import.meta.url)
const { createJiti } = require('jiti')
import { dirname } from 'path'
import { fileURLToPath } from 'url'

const here = dirname(fileURLToPath(import.meta.url))
const jiti = createJiti(here)

const { DocModelSchema, SheetModelSchema, DeckModelSchema, pickFg } = await jiti.import('./officeModel.ts')
const { ArtifactContentSchema } = await jiti.import('./schema.ts')

function assert(cond, label) {
  if (!cond) { console.error('FAIL:', label); process.exit(1) }
  console.log('PASS:', label)
}
function assertThrows(fn, label) {
  try { fn(); console.error('FAIL:', label + ' (should throw)'); process.exit(1) } catch { console.log('PASS:', label) }
}

// 1. sample models parse
const docSample = {
  version: 1,
  blocks: [
    { kind: 'paragraph', runs: [{ text: 'hello', bold: true }] },
    { kind: 'heading', level: 2, runs: [{ text: 'title' }] },
    { kind: 'listItem', ordered: false, level: 0, runs: [{ text: 'item' }] },
    { kind: 'table', rows: [[[{ text: 'a' }], [{ text: 'b' }]]] },
  ],
}
assert(DocModelSchema.safeParse(docSample).success, 'DocModel sample parse')

const sheetSample = {
  version: 1,
  sheets: [
    {
      name: 'Sheet1',
      cells: [
        { ref: 'A1', row: 0, col: 0, value: { t: 's', v: 'hi' } },
        { ref: 'B1', row: 0, col: 1, value: { t: 'n', v: 42 } },
        { ref: 'C1', row: 0, col: 2, value: { t: 'b', v: true } },
        { ref: 'D1', row: 0, col: 3, value: { t: 'e' } },
      ],
      maxRow: 0,
      maxCol: 3,
    },
  ],
}
assert(SheetModelSchema.safeParse(sheetSample).success, 'SheetModel sample parse')

const deckSample = {
  version: 1,
  width: 1280,
  height: 720,
  slides: [
    { bg: '#FFFFFF', fg: '#111', blocks: [{ x: 5, y: 5, w: 90, h: 20, lines: ['hello'], color: '#000', size: 18 }] },
  ],
}
assert(DeckModelSchema.safeParse(deckSample).success, 'DeckModel sample parse')

// 2. old content still parses
const oldCases = [
  { format: 'html', html: 'x' },
  { format: 'spreadsheet', columns: ['a'], rows: [['1']] },
  { format: 'document', markdown: '# x' },
  { format: 'file', path: 'a.pptx' },
  { format: 'office', path: 'a.docx', sub: 'docx' },
]
for (const c of oldCases) {
  assert(ArtifactContentSchema.safeParse(c).success, `old content still parses: ${c.format}`)
}
// new formats also parse
assert(ArtifactContentSchema.safeParse({ format: 'doc', doc: docSample }).success, 'new doc parses')
assert(ArtifactContentSchema.safeParse({ format: 'sheet', sheet: sheetSample }).success, 'new sheet parses')
assert(ArtifactContentSchema.safeParse({ format: 'deck', deck: deckSample }).success, 'new deck parses')

// 3. slides should be rejected
assert(!ArtifactContentSchema.safeParse({ format: 'slides', markdown: 'x' }).success, 'slides rejected')

// 4. pickFg
assert(pickFg('FFFFFF') === '#111', 'pickFg white -> #111')
assert(pickFg('0F172A') === '#fff', 'pickFg dark -> #fff')
assert(pickFg('#F8FAFC') === '#111', 'pickFg #F8FAFC -> #111')
assert(pickFg('garbage') === '#111', 'pickFg garbage -> #111')
assert(pickFg('#FFFFFF') === '#111', 'pickFg #FFFFFF -> #111')
assert(pickFg('000000') === '#fff', 'pickFg black -> #fff')

// renderer bridge smoke: toEditorContent / toDiskContent roundtrip
const { toEditorContent, toDiskContent } = await jiti.import('../../renderer/src/output/artifactContent.ts')
{
  const disk = { format: 'doc', doc: docSample }
  const ed = toEditorContent(disk)
  assert(ed.type === 'doc', 'toEditorContent doc type')
  const back = toDiskContent(ed)
  assert(back.format === 'doc', 'toDiskContent doc format')
}
{
  const disk = { format: 'sheet', sheet: sheetSample }
  const ed = toEditorContent(disk)
  assert(ed.type === 'sheet', 'toEditorContent sheet type')
  const back = toDiskContent(ed)
  assert(back.format === 'sheet', 'toDiskContent sheet format')
}
{
  const disk = { format: 'deck', deck: deckSample }
  const ed = toEditorContent(disk)
  assert(ed.type === 'deck', 'toEditorContent deck type')
  const back = toDiskContent(ed)
  assert(back.format === 'deck', 'toDiskContent deck format')
}

console.log('officeModel.selfcheck: all passed')

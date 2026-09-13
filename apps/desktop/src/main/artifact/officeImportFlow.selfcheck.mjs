import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, existsSync, readFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createJiti } from 'jiti'
const here = dirname(fileURLToPath(import.meta.url))
const jiti = createJiti(here)

const dataRoot = mkdtempSync(join(tmpdir(), 'fatiao-a2-'))
const sessionId = 'sess-'+Date.now()
process.env.FATIAO_DATA_ROOT = dataRoot
const { setArtifactDataRoot } = await jiti.import('./store.ts')
const { setSessionsDataRoot, ensureSessionDir } = await jiti.import('../session/store.ts')
setArtifactDataRoot(dataRoot)
setSessionsDataRoot(dataRoot)
const { ensureSessionDir: esd } = await jiti.import('../session/store.ts')
const sess = esd(sessionId)
const sessionCwd = sess.absolutePath

// helper: minimal docx fixture via docxOoxml
const { docToDocx } = await jiti.import('./docxOoxml.ts')
const buf = await docToDocx({ version:1, blocks:[{kind:'heading',level:1,runs:[{text:'Hello'}]}, {kind:'paragraph',runs:[{text:'world'}]}]})
const docxPath = join(sessionCwd, 'a.docx')
writeFileSync(docxPath, buf)

const { importSessionCwdFile } = await jiti.import('./tools.ts')
const { loadArtifact } = await jiti.import('./store.ts')

// happy path: docx → md native, source deleted
const meta = await importSessionCwdFile({ absPath: docxPath, sessionCwd, sessionId })
assert.ok(meta, 'meta exists')
assert.equal(existsSync(docxPath), false, 'source deleted after convert')
const doc = await loadArtifact(meta.id)
assert.equal(doc.content.format, 'document', 'converted to document')
assert.ok(doc.content.markdown.includes('Hello'), 'markdown content')

// failure path: malformed docx must keep source
const badPath = join(sessionCwd, 'bad.docx')
writeFileSync(badPath, Buffer.from('not a zip'))
const meta2 = await importSessionCwdFile({ absPath: badPath, sessionCwd, sessionId })
assert.ok(meta2, 'bad file still gets card via file fallback')
assert.equal(existsSync(badPath), true, 'bad source kept')

// jail: outside session file must be ignored
const outside = join(tmpdir(), 'outside-'+Date.now()+'.docx')
writeFileSync(outside, buf)
const meta3 = await importSessionCwdFile({ absPath: outside, sessionCwd, sessionId })
assert.equal(meta3, null, 'outside jail rejected')
assert.equal(existsSync(outside), true, 'outside not deleted')

// legacy hydrate: create doc/sheet/deck cards and verify ipc hydrate
const { saveArtifact } = await jiti.import('./store.ts')
const { genArtifactId: gen } = await jiti.import('./store.ts')
import { randomUUID } from 'node:crypto'
const deckCard = { id: gen(), sessionId, format:'deck', title:'old', status:'draft', createdAt:Date.now(), updatedAt:Date.now(), content:{ format:'deck', deck:{ version:2, width:1280, height:720, slides:[{bg:'#fff', fg:'#111', blocks:[{x:5,y:5,w:90,h:10,lines:['hi'],kind:'text'}]}]}}}
await saveArtifact(deckCard)
let got = await loadArtifact(deckCard.id)
assert.equal(got.content.format,'deck','deck legacy present')
// simulate hydrate transform (ipc path reuses renderDeck)
const { renderDeck } = await jiti.import('./renderDeck.ts')
const html = renderDeck(got.content.deck)
assert.ok(html.length>0,'deck→html')

console.log('officeImportFlow.selfcheck PASS')

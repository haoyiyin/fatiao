/**
 * Run: node apps/desktop/src/main/artifact/importSessionCwdFile.selfcheck.mjs
 * Node only. Temp dataRoot + session index. No electron.
 */
import { createRequire } from 'module'
import { mkdtempSync, writeFileSync, mkdirSync, rmSync } from 'fs'
import { join, dirname } from 'path'
import { fileURLToPath } from 'url'
import { tmpdir } from 'os'
import { createJiti } from 'jiti'

const require = createRequire(import.meta.url)
const here = dirname(fileURLToPath(import.meta.url))
const jiti = createJiti(here)

function assert(cond, label) {
  if (!cond) {
    console.error('FAIL:', label)
    process.exit(1)
  }
  console.log('PASS:', label)
}

const { setArtifactDataRoot } = await jiti.import('./store.ts')
const { setSessionsDataRoot } = await jiti.import('../session/store.ts')
const { importSessionCwdFile } = await jiti.import('./tools.ts')

const root = mkdtempSync(join(tmpdir(), 'fatiao-autocard-'))
process.env.FATIAO_DATA_ROOT = root
setArtifactDataRoot(root)
setSessionsDataRoot(root)

const sessionId = 'sess_autocard_1'
const cwd = join(root, 'sessions', '20260824', '120000')
mkdirSync(cwd, { recursive: true })
mkdirSync(join(root, 'sessions'), { recursive: true })
writeFileSync(
  join(root, 'sessions', 'index.json'),
  JSON.stringify({
    version: 1,
    items: [
      {
        sessionId,
        relativeDir: '20260824/120000',
        createdDate: '20260824',
        folderName: '120000',
        createdAt: Date.now(),
      },
    ],
  }),
)

function write(name, body) {
  const abs = join(cwd, name)
  writeFileSync(abs, body)
  return abs
}

async function card(name) {
  return importSessionCwdFile({
    absPath: join(cwd, name),
    sessionCwd: cwd,
    sessionId,
  })
}

try {
  write('note.md', '# hi\n')
  write('blob.zip', 'PK\x03\x04tiny')
  write('blob.bin', 'bin-bytes')
  write('LICENSE', 'MIT')
  write('.hidden.txt', 'secret')
  write('~$foo.xlsx', 'x')
  write('empty.bin', '')
  mkdirSync(join(cwd, 'subdir'))
  write('notes.txt', 'hello txt')
  write('data.json', '{"a":1}')
  write('app.js', 'console.log(1)\n')
  write('bad.json', '{')
  write('table.csv', 'Name,Age\nAda,3\n')
  write('wide.csv', Array.from({ length: 65 }, (_, i) => `c${i}`).join(',') + '\n1\n')
  write('tall.csv', 'h\n' + Array.from({ length: 2001 }, () => 'x').join('\n') + '\n')

  const md = await card('note.md')
  assert(md && md.format === 'document', `md → document (got ${md && md.format})`)
  assert(md && md.title === 'note.md', `md title keeps ext (got ${md && md.title})`)

  const zip = await card('blob.zip')
  assert(zip && zip.format === 'file', `zip → file (got ${zip && zip.format})`)

  const bin = await card('blob.bin')
  assert(bin && bin.format === 'file', `bin → file (got ${bin && bin.format})`)

  const noext = await card('LICENSE')
  assert(noext && noext.format === 'file', `LICENSE → file (got ${noext && noext.format})`)
  assert(noext && noext.title === 'LICENSE', `LICENSE keeps bare name (got ${noext && noext.title})`)

  assert((await card('.hidden.txt')) == null, 'dotfile → null')
  assert((await card('~$foo.xlsx')) == null, '~$ lock → null')
  assert((await card('empty.bin')) == null, 'empty → null')
  assert((await card('subdir')) == null, 'dir → null')

  const txt = await card('notes.txt')
  assert(txt && txt.format === 'document', `txt → document (got ${txt && txt.format})`)
  assert(txt && txt.title === 'notes.txt', `txt title keeps ext (got ${txt && txt.title})`)
  const json = await card('data.json')
  assert(json && json.format === 'document', `json → document (got ${json && json.format})`)
  assert(json && json.title === 'data.json', `json title keeps ext (got ${json && json.title})`)
  const badJson = await card('bad.json')
  assert(badJson && badJson.format === 'document', `invalid json → document (got ${badJson && badJson.format})`)
  const js = await card('app.js')
  assert(js && js.format === 'document', `js → document (got ${js && js.format})`)
  assert(js && js.title === 'app.js', `js title keeps ext (got ${js && js.title})`)
  const csv = await card('table.csv')
  assert(csv && csv.format === 'spreadsheet', `csv → spreadsheet (got ${csv && csv.format})`)
  const wide = await card('wide.csv')
  assert(wide && wide.format === 'file', `65-col csv → file (got ${wide && wide.format})`)
  const tall = await card('tall.csv')
  assert(tall && tall.format === 'file', `2001-row csv → file (got ${tall && tall.format})`)

  // ── Issue #108: SVG image preview + preferFile:true delivery ──
  {
    const SVG_SRC =
      '<svg xmlns="http://www.w3.org/2000/svg" width="12" height="12"><rect width="12" height="12" fill="#f00"/></svg>'
    write('vector.svg', SVG_SRC)
    const svgDefault = await card('vector.svg')
    assert(svgDefault && svgDefault.format === 'image', `svg default → image (got ${svgDefault && svgDefault.format})`)
    const svgFile = await importSessionCwdFile({
      absPath: join(cwd, 'vector.svg'),
      sessionCwd: cwd,
      sessionId,
      preferFile: true,
    })
    assert(svgFile && svgFile.format === 'file', `svg preferFile:true → file (got ${svgFile && svgFile.format})`)
    assert(svgDefault && svgFile && svgFile.id !== svgDefault.id, 'svg preferFile yields distinct card hash (image vs file)')
    const svgBack = await card('vector.svg')
    assert(svgBack && svgBack.format === 'image', `svg toggle back → image (got ${svgBack && svgBack.format})`)

    write('page.html', '<h1>hi</h1>')
    const htmlDefault = await card('page.html')
    assert(htmlDefault && htmlDefault.format === 'html', `html default → html (got ${htmlDefault && htmlDefault.format})`)
    const htmlFile = await importSessionCwdFile({
      absPath: join(cwd, 'page.html'),
      sessionCwd: cwd,
      sessionId,
      preferFile: true,
    })
    assert(htmlFile && htmlFile.format === 'file', `html preferFile:true → file (got ${htmlFile && htmlFile.format})`)
    const mdFile = await importSessionCwdFile({
      absPath: join(cwd, 'note.md'),
      sessionCwd: cwd,
      sessionId,
      preferFile: true,
    })
    assert(mdFile && mdFile.format === 'file', `md preferFile:true → file (got ${mdFile && mdFile.format})`)
  }

  // ── Slides project entry: title = project folder name; thumbnail degrades without electron ──
  {
    mkdirSync(join(cwd, 'wangba-deck', 'slides', 'inv'), { recursive: true })
    writeFileSync(join(cwd, 'wangba-deck', 'open-slide.config.ts'), 'export default {}\n')
    writeFileSync(
      join(cwd, 'wangba-deck', 'slides', 'inv', 'index.tsx'),
      'export default function Slide() { return null }\n',
    )
    const proj = await card('wangba-deck/slides/inv/index.tsx')
    assert(proj && proj.format === 'file', `slides entry → file card (got ${proj && proj.format})`)
    assert(proj && proj.title === 'wangba-deck', `slides entry title = project name (got ${proj && proj.title})`)
    const { loadArtifact: loadArtProj } = await jiti.import('./store.ts')
    const projDoc = await loadArtProj(proj.id)
    assert(
      projDoc && projDoc.content.format === 'file' && projDoc.content.thumbDataUrl === undefined,
      'slides thumbnail degrades (no electron) — card still built, no thumbDataUrl',
    )
    // A non-project .tsx keeps its basename.
    write('Component.tsx', 'export const x = 1\n')
    const plainTsx = await card('Component.tsx')
    assert(plainTsx && plainTsx.title === 'Component.tsx', `non-project tsx keeps basename (got ${plainTsx && plainTsx.title})`)
    assert(
      plainTsx && plainTsx.format === 'file' && plainTsx.title !== 'wangba-deck',
      'non-project tsx is not titled by any project',
    )
  }

  // ── Same-path dedup: fingerprint based (path + content hash) ──
  {
    const { mkdtempSync: mk2, readFileSync: rfs2, existsSync: ex2 } = await import('fs')
    const { join: j2 } = await import('path')
    // Use a fresh session+file so earlier cards don't interfere
    const sid2 = 'sess_dedup_1'
    const cwd2 = j2(root, 'sessions', '20260824', '130000')
    mkdirSync(cwd2, { recursive: true })
    // register session in index for validateFileContent etc.
    writeFileSync(
      join(root, 'sessions', 'index.json'),
      JSON.stringify({
        version: 1,
        items: [
          { sessionId, relativeDir: '20260824/120000', createdDate: '20260824', folderName: '120000', createdAt: Date.now() },
          { sessionId: sid2, relativeDir: '20260824/130000', createdDate: '20260824', folderName: '130000', createdAt: Date.now() },
        ],
      }),
    )
    // use dynamic import to pick up the mocked store functions (need loadArtifact/list)
    const { loadArtifact: loadArt, listArtifactMeta: listMeta } = await jiti.import('./store.ts')
    // also need to test stableStringify indirectly via two imports with reordered keys:
    // For file-format content keys are fixed (path/name/size), so we test fingerprint stability via same file re-import.
    writeFileSync(j2(cwd2, 'report.md'), '# v1\n')
    const m1 = await importSessionCwdFile({ absPath: j2(cwd2, 'report.md'), sessionCwd: cwd2, sessionId: sid2 })
    assert(m1, 'dedup: first import yields card')
    const id1 = m1.id
    const doc1Path = j2(root, 'library', `${id1}.json`)
    assert(ex2(doc1Path), 'dedup: first doc json exists')
    // same content second import → reuse, only 1 card for this session+path
    const m1b = await importSessionCwdFile({ absPath: j2(cwd2, 'report.md'), sessionCwd: cwd2, sessionId: sid2 })
    assert(m1b && m1b.id === id1, `same content re-import reuses id (got ${m1b && m1b.id} vs ${id1})`)
    const list1 = listMeta({ sessionId: sid2 })
    assert(list1.length === 1, `same content: only 1 card (got ${list1.length})`)
    // fingerprint stability: importing again without touching file still reuses
    const m1c = await importSessionCwdFile({ absPath: j2(cwd2, 'report.md'), sessionCwd: cwd2, sessionId: sid2 })
    assert(m1c && m1c.id === id1, 'fingerprint stable: third same-content import still reuses')
    const doc1RawBeforeChange = rfs2(doc1Path, 'utf8')
    const doc1ContentBefore = JSON.parse(doc1RawBeforeChange).content?.markdown ?? ''
    // changed content → new card, old json preserved (content not overwritten; timestamp may have moved on reuse)
    writeFileSync(j2(cwd2, 'report.md'), '# v2 - changed\n')
    const m2 = await importSessionCwdFile({ absPath: j2(cwd2, 'report.md'), sessionCwd: cwd2, sessionId: sid2 })
    assert(m2 && m2.id !== id1, `changed content yields new id (got ${m2 && m2.id} vs old ${id1})`)
    const id2 = m2.id
    const list2 = listMeta({ sessionId: sid2 })
    assert(list2.length === 2, `changed content: 2 cards coexist (got ${list2.length})`)
    const bothPaths = list2.map((x) => x.id)
    assert(bothPaths.includes(id1) && bothPaths.includes(id2), 'both old and new ids in index')
    // old json still on disk and not overwritten (still v1)
    assert(ex2(doc1Path), 'old card json still exists after second import')
    const doc1RawAfter = rfs2(doc1Path, 'utf8')
    const doc1ContentAfter = JSON.parse(doc1RawAfter).content?.markdown ?? ''
    assert(doc1ContentAfter === doc1ContentBefore && doc1ContentAfter.includes('v1'), 'old card content untouched after new card')
    const doc2Path = j2(root, 'library', `${id2}.json`)
    assert(ex2(doc2Path), 'new card json exists')
    const d1 = await loadArt(id1)
    const d2 = await loadArt(id2)
    assert(d1 && d2 && d1.sourcePath === d2.sourcePath, `sourcePath same but coexist (got ${d1 && d1.sourcePath} vs ${d2 && d2.sourcePath})`)
    assert(d1 && (d1.content.markdown || '').includes('v1'), 'old card still has v1 content')
    assert(d2 && (d2.content.markdown || '').includes('v2'), 'new card has v2 content')
    // real-world pptx: copy actual pptx into tmp cwd, import twice with content change
    const realPptxSrc = 'C:/Users/example/AppData/Roaming/Fatiao/sessions/20260909102014/Fatiao_自我介绍.pptx'
    if (ex2(realPptxSrc)) {
      const { copyFileSync: cpy } = await import('fs')
      const sid3 = 'sess_pptx_1'
      const cwd3 = j2(root, 'sessions', '20260909', '102014')
      mkdirSync(cwd3, { recursive: true })
      writeFileSync(
        join(root, 'sessions', 'index.json'),
        JSON.stringify({
          version: 1,
          items: [
            { sessionId, relativeDir: '20260824/120000', createdDate: '20260824', folderName: '120000', createdAt: Date.now() },
            { sessionId: sid2, relativeDir: '20260824/130000', createdDate: '20260824', folderName: '130000', createdAt: Date.now() },
            { sessionId: sid3, relativeDir: '20260909/102014', createdDate: '20260909', folderName: '102014', createdAt: Date.now() },
          ],
        }),
      )
      cpy(realPptxSrc, j2(cwd3, 'Fatiao_自我介绍.pptx'))
      const p1 = await importSessionCwdFile({ absPath: j2(cwd3, 'Fatiao_自我介绍.pptx'), sessionCwd: cwd3, sessionId: sid3 })
      assert(p1, 'pptx first import yields card')
      const pptxId1 = p1.id
      // second import same file → reuse
      const p1b = await importSessionCwdFile({ absPath: j2(cwd3, 'Fatiao_自我介绍.pptx'), sessionCwd: cwd3, sessionId: sid3 })
      assert(p1b && p1b.id === pptxId1, 'pptx same content reuses id')
      // overwrite file to simulate "重做" (append a byte to change content hash)
      const { readFileSync: rfsB, writeFileSync: wfsB } = await import('fs')
      const orig = rfsB(j2(cwd3, 'Fatiao_自我介绍.pptx'))
      // Copy back original to tmp file, then restore after by overwriting with a different size via trunc+rewrite using a copy of a different office file or just appending
      // Simplest: write a different file content length by appending then truncating would be flaky for pptx; instead copy the same file and flip a byte in the zip comment area is complex.
      // For the dedup logic the content fingerprint includes previewHtml (office ingest) + file metadata, so changing size is enough to change content's file size field.
      // We append 1KB of zeros to pptx — size field in content changes → hash changes. Then revert would still be caught. This simulates rewrite with different output.
      const modified = Buffer.concat([orig, Buffer.alloc(1024, 0)])
      wfsB(j2(cwd3, 'Fatiao_自我介绍.pptx'), modified)
      const p2 = await importSessionCwdFile({ absPath: j2(cwd3, 'Fatiao_自我介绍.pptx'), sessionCwd: cwd3, sessionId: sid3 })
      assert(p2 && p2.id !== pptxId1, `pptx rewritten yields new id (got ${p2 && p2.id} vs ${pptxId1})`)
      const pptxList = listMeta({ sessionId: sid3 })
      assert(pptxList.length === 2, `pptx rewritten: 2 cards (got ${pptxList.length})`)
    } else {
      console.log('SKIP: real pptx not found at', realPptxSrc)
    }
    // ── previewRef spill dedup: real spill file (docx >512KB html) exercises both directions ──
    {
      const { createHash: ch2 } = await import('crypto')
      // light hash-properties check: previewRef stripped (pointer not content) + previewHash distinguishes
      function hashForTest(c) {
        const o = c
        const stable = (v) => {
          if (v === null || typeof v !== 'object') return JSON.stringify(v) ?? 'null'
          if (Array.isArray(v)) return '[' + v.map((e) => stable(e)).join(',') + ']'
          const keys = Object.keys(v).filter((k) => v[k] !== undefined).sort()
          return '{' + keys.map((k) => JSON.stringify(k) + ':' + stable(v[k])).join(',') + '}'
        }
        if (typeof o['previewRef'] === 'string') {
          const { previewRef: _d, ...rest } = o
          return ch2('sha1').update(stable(rest)).digest('hex')
        }
        return ch2('sha1').update(stable(c)).digest('hex')
      }
      const c1 = { format: 'file', path: 'x.pptx', name: 'x.pptx', size: 1024, previewRef: 'artifacts/idA.preview.html', previewHash: 'a'.repeat(40) }
      const c2 = { format: 'file', path: 'x.pptx', name: 'x.pptx', size: 1024, previewRef: 'artifacts/idB.preview.html', previewHash: 'a'.repeat(40) }
      assert(hashForTest(c1) === hashForTest(c2), 'previewRef stripped: same previewHash different ids → same hash')
      const c3 = { format: 'file', path: 'x.pptx', name: 'x.pptx', size: 1024, previewRef: 'artifacts/idA.preview.html', previewHash: 'a'.repeat(40) }
      const c4 = { format: 'file', path: 'x.pptx', name: 'x.pptx', size: 1024, previewRef: 'artifacts/idA.preview.html', previewHash: 'b'.repeat(40) }
      assert(hashForTest(c3) !== hashForTest(c4), 'previewHash distinguishes: different content → different hash')
      // zod schema does not strip previewHash
      const { ArtifactContentSchema: ACS } = await jiti.import('./schema.ts')
      const parsed = ACS.parse({ format: 'file', path: 'x.pptx', previewRef: 'artifacts/x.preview.html', previewHash: 'c'.repeat(40) })
      assert(parsed.previewHash === 'c'.repeat(40), 'schema keeps previewHash (not stripped)')
      assert(ACS.parse({ format: 'file', path: 'x.pptx', previewHash: 'd'.repeat(40) }).previewHash === 'd'.repeat(40), 'schema keeps previewHash without previewRef')
      // also verify real file double-import still reuses (no spill, but fingerprint stable)
      const { writeFileSync: wfsS, existsSync: exS, readFileSync: rfsS } = await import('fs')
      const sidSpill = 'sess_spill_1'
      const cwdSpill = j2(root, 'sessions', '20260824', '140000')
      mkdirSync(cwdSpill, { recursive: true })
      writeFileSync(join(root, 'sessions', 'index.json'), JSON.stringify({
        version: 1,
        items: [
          { sessionId, relativeDir: '20260824/120000', createdDate: '20260824', folderName: '120000', createdAt: Date.now() },
          { sessionId: sid2, relativeDir: '20260824/130000', createdDate: '20260824', folderName: '130000', createdAt: Date.now() },
          { sessionId: sidSpill, relativeDir: '20260824/140000', createdDate: '20260824', folderName: '140000', createdAt: Date.now() },
        ],
      }))
      wfsS(j2(cwdSpill, 'stable.bin'), 'same-bytes')
      const r1 = await importSessionCwdFile({ absPath: j2(cwdSpill, 'stable.bin'), sessionCwd: cwdSpill, sessionId: sidSpill })
      const r2 = await importSessionCwdFile({ absPath: j2(cwdSpill, 'stable.bin'), sessionCwd: cwdSpill, sessionId: sidSpill })
      assert(r1 && r2 && r1.id === r2.id, `stable.bin double import reuses (got ${r2 && r2.id} vs ${r1 && r1.id})`)
      assert(listMeta({ sessionId: sidSpill }).length === 1, 'spill session still 1 card after reuse')
      // ── Real spill: docx whose preview html >512KB exercises buildFileCardWithPreview spill branch ──
      const sidSpillBig = 'sess_spill_big'
      const cwdSpillBig = j2(root, 'sessions', '20260824', '141000')
      mkdirSync(cwdSpillBig, { recursive: true })
      writeFileSync(join(root, 'sessions', 'index.json'), JSON.stringify({
        version: 1,
        items: [
          { sessionId, relativeDir: '20260824/120000', createdDate: '20260824', folderName: '120000', createdAt: Date.now() },
          { sessionId: sid2, relativeDir: '20260824/130000', createdDate: '20260824', folderName: '130000', createdAt: Date.now() },
          { sessionId: sidSpill, relativeDir: '20260824/140000', createdDate: '20260824', folderName: '140000', createdAt: Date.now() },
          { sessionId: sidSpillBig, relativeDir: '20260824/141000', createdDate: '20260824', folderName: '141000', createdAt: Date.now() },
        ],
      }))
      const spillFile = j2(cwdSpillBig, 'big.docx')
      async function writeBigDocx(filePath, seed) {
        const JSZipCtor = (await import('jszip')).default
        const zip = new JSZipCtor()
        zip.file('[Content_Types].xml', '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>')
        zip.file('_rels/.rels', '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>')
        let body = ''
        for (let i = 0; i < 2500; i++) body += `<w:p><w:r><w:t>Para ${seed}-${i} ` + 'X'.repeat(180) + `</w:t></w:r></w:p>`
        zip.file('word/document.xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${body}</w:body></w:document>`)
        const buf = await zip.generateAsync({ type: 'nodebuffer' })
        writeFileSync(filePath, buf)
      }
      await writeBigDocx(spillFile, 'A')
      const s1 = await importSessionCwdFile({ absPath: spillFile, sessionCwd: cwdSpillBig, sessionId: sidSpillBig })
      assert(s1, 'spill: first import yields card')
      const d1 = await loadArt(s1.id)
      const c1s = d1.content
      // A3: .docx now converts to document markdown via convertToMd; old spill path (file+previewRef) only when conversion fails.
      // Adapt selfcheck: handle both outcomes.
      if (c1s.format === 'document') {
        // converted path: .docx → document (importRouting). 2026-10-01: the source is KEPT (no
        // delete-on-import) and a copy is preserved under artifacts/, so a re-import reuses instead of
        // hitting a missing file.
        assert(typeof c1s.markdown === 'string' && c1s.markdown.length > 0, 'spill: docx converted to document markdown')
        assert(c1s.markdown.includes('Para A-0'), 'spill: markdown contains A marker')
        assert(exS(spillFile), 'spill: docx source file KEPT after convert (no delete-on-import)')
        assert(typeof d1.originalRef === 'string' && exS(j2(root, d1.originalRef)), `spill: preserved original copy exists (${d1.originalRef})`)
        assert(rfsS(j2(root, d1.originalRef)).equals(rfsS(spillFile)), 'spill: preserved copy bytes equal the source')
        // source still there → same content re-import reuses the SAME card
        const s1b = await importSessionCwdFile({ absPath: spillFile, sessionCwd: cwdSpillBig, sessionId: sidSpillBig })
        assert(s1b && s1b.id === s1.id, `spill: source kept → re-import reuses the card (got ${s1b && s1b.id} vs ${s1.id})`)
        assert(listMeta({ sessionId: sidSpillBig }).length === 1, `spill: still 1 card after same-content re-import (got ${listMeta({ sessionId: sidSpillBig }).length})`)
        await writeBigDocx(spillFile, 'B')
        const s2 = await importSessionCwdFile({ absPath: spillFile, sessionCwd: cwdSpillBig, sessionId: sidSpillBig })
        assert(s2 && s2.id !== s1.id, `spill: changed content yields new id (got ${s2 && s2.id} vs ${s1.id})`)
        assert(listMeta({ sessionId: sidSpillBig }).length === 2, `spill: changed content now 2 cards (got ${listMeta({ sessionId: sidSpillBig }).length})`)
        const d2 = await loadArt(s2.id)
        assert(d2.content.markdown.includes('Para B-0'), 'spill: second markdown contains B marker')
        const d1AfterDoc = await loadArt(s1.id)
        assert(d1AfterDoc.content.markdown.includes('Para A-0'), 'spill: old doc markdown still A')
        assert(exS(spillFile), 'spill: B docx kept after convert')
        await writeBigDocx(spillFile, 'B')
        const s2b = await importSessionCwdFile({ absPath: spillFile, sessionCwd: cwdSpillBig, sessionId: sidSpillBig })
        // same B content re-import: hash==existing B → reuse B's id
        assert(s2b && s2b.id === s2.id, 'spill reuse B keeps same id (after re-write)')
      } else {
        assert(c1s.format === 'file' && typeof c1s.previewRef === 'string' && !c1s.previewHtml, `spill: first card uses spill (previewRef only, got previewRef=${String(c1s.previewRef)} previewHtml=${String(c1s.previewHtml)?.slice(0,20)})`)
        assert(typeof c1s.previewHash === 'string' && c1s.previewHash.length === 40, `spill: first card has previewHash 40 chars (got ${String(c1s.previewHash)})`)
        const spillPath1 = j2(root, c1s.previewRef)
        assert(exS(spillPath1), 'spill: preview file exists on disk')
        const htmlLen1 = rfsS(spillPath1, 'utf8').length
        assert(htmlLen1 > 512 * 1024, `spill: preview file >512KB (got ${htmlLen1})`)
        const s1b = await importSessionCwdFile({ absPath: spillFile, sessionCwd: cwdSpillBig, sessionId: sidSpillBig })
        assert(s1b && s1b.id === s1.id, `spill: same content re-import reuses id (got ${s1b && s1b.id} vs ${s1.id})`)
        assert(listMeta({ sessionId: sidSpillBig }).length === 1, `spill: same content still 1 card (got ${listMeta({ sessionId: sidSpillBig }).length})`)
        await writeBigDocx(spillFile, 'B')
        const s2 = await importSessionCwdFile({ absPath: spillFile, sessionCwd: cwdSpillBig, sessionId: sidSpillBig })
        assert(s2 && s2.id !== s1.id, `spill: changed content yields new id (got ${s2 && s2.id} vs ${s1.id})`)
        assert(listMeta({ sessionId: sidSpillBig }).length === 2, `spill: changed content now 2 cards (got ${listMeta({ sessionId: sidSpillBig }).length})`)
        const d2 = await loadArt(s2.id)
        const c2s = d2.content
        assert(c2s.format === 'file' && typeof c2s.previewRef === 'string' && c2s.previewHash !== c1s.previewHash, 'spill: second card previewHash differs from first')
        assert(exS(j2(root, c2s.previewRef)), 'spill: second preview file exists')
        assert(exS(spillPath1), 'spill: old card preview file still exists after new card (copy not move)')
        const d1After = await loadArt(s1.id)
        assert(d1After && d1After.content.previewRef === c1s.previewRef, 'spill: old card JSON previewRef unchanged')
        assert(exS(j2(root, d1After.content.previewRef)), 'spill: old card JSON previewRef file still readable')
        const oldHtml = rfsS(spillPath1, 'utf8')
        assert(oldHtml.length > 512 * 1024, `spill: old preview still >512KB (got ${oldHtml.length})`)
        const newHtml = rfsS(j2(root, c2s.previewRef), 'utf8')
        assert(oldHtml.includes('Para A-0'), 'spill: core - old preview still contains AAA marker (Para A-0)')
        assert(!oldHtml.includes('Para B-0'), 'spill: core - old preview does NOT contain BBB marker')
        assert(newHtml.includes('Para B-0'), 'spill: new preview contains BBB marker')
        assert(!newHtml.includes('Para A-0') || newHtml.includes('Para B-0'), 'spill: new preview does not equal old')
        const artsPath = j2(cwdSpillBig, '.artifacts')
        const { readdirSync: rds } = await import('fs')
        const previews = rds(artsPath).filter((n) => n.endsWith('.preview.html'))
        assert(previews.length === 2, `spill: no orphan preview files (expected 2, got ${previews.length}: ${previews.join(',')})`)
        const s2b = await importSessionCwdFile({ absPath: spillFile, sessionCwd: cwdSpillBig, sessionId: sidSpillBig })
        assert(s2b && s2b.id === s2.id, 'spill reuse B keeps same id')
        const previews2 = rds(artsPath).filter((n) => n.endsWith('.preview.html'))
        assert(previews2.length === 2, `spill reuse: still 2 previews (got ${previews2.length})`)
      }
    }
  }

  console.log('importSessionCwdFile.selfcheck: all passed')
} finally {
  rmSync(root, { recursive: true, force: true })
}

void require

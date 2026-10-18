/**
 * Run: node --import tsx apps/desktop/src/main/artifact/convertToMd.selfcheck.mjs
 *       or: node apps/desktop/src/main/artifact/convertToMd.selfcheck.mjs (jiti fallback)
 */
import { createRequire } from 'module'
const require = createRequire(import.meta.url)
const { createJiti } = require('jiti')
import { dirname, join } from 'path'
import { fileURLToPath } from 'url'
import { mkdtempSync, writeFileSync, existsSync } from 'fs'
import { spawnSync } from 'child_process'
import { tmpdir } from 'os'

const here = dirname(fileURLToPath(import.meta.url))
const jiti = createJiti(here)
const { convertDocxToMarkdown } = await jiti.import('./convertToMd.ts')
const { docToDocx } = await jiti.import('./docxOoxml.ts')
const { default: JSZip } = await import('jszip')

function assert(cond, label) { if (!cond) { console.error('FAIL:', label); process.exit(1) } console.log('PASS:', label) }
function tmpDocx(model, extraFiles) {
  return (async () => {
    let buf = await docToDocx(model)
    if (extraFiles) {
      const zip = await JSZip.loadAsync(buf)
      for (const [p, c] of Object.entries(extraFiles)) zip.file(p, c)
      buf = await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' })
    }
    const dir = mkdtempSync(join(tmpdir(), 'fatiao-md-'))
    const f = join(dir, 't.docx')
    writeFileSync(f, buf)
    return f
  })()
}
async function docxWithImages() {
  // Build a docx with 2 images: one small png, one 5MB fake (to test skip)
  const tinyPng = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==', 'base64')
  const bigBuf = Buffer.alloc(5 * 1024 * 1024, 0xFF)
  const zip = await JSZip.loadAsync(await docToDocx({ version: 1, blocks: [{ kind: 'paragraph', runs: [{ text: 'hi' }] }] }))
  // inject media
  zip.file('word/media/image1.png', tinyPng)
  zip.file('word/media/image2.png', bigBuf)
  // add rels
  const relsText = `<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/numbering" Target="numbering.xml"/><Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/image1.png"/><Relationship Id="rId4" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/image2.png"/></Relationships>`
  zip.file('word/_rels/document.xml.rels', relsText)
  // patch document.xml to include two drawings
  const docXml = await zip.file('word/document.xml').async('string')
  const patched = docXml.replace('</w:body>', `<w:p><w:r><w:drawing><wp:inline xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing"><a:graphic xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:pic xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:blipFill><a:blip r:embed="rId3" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"/></pic:blipFill></pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r></w:p><w:p><w:r><w:drawing><wp:inline xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing"><a:graphic xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:pic xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:blipFill><a:blip r:embed="rId4" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"/></pic:blipFill></pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r></w:p></w:body>`)
  zip.file('word/document.xml', patched)
  // ensure Content_Types for png
  const ct = await zip.file('[Content_Types].xml').async('string')
  if (!ct.includes('Extension="png"')) zip.file('[Content_Types].xml', ct.replace('</Types>', '<Default Extension="png" ContentType="image/png"/></Types>'))
  const buf = await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' })
  const dir = mkdtempSync(join(tmpdir(), 'fatiao-md-img-'))
  const f = join(dir, 'img.docx')
  writeFileSync(f, buf)
  return f
}

async function docxWithListStyles() {
  // w:pStyle ListBullet/ListNumber (no numPr) + one w:numPr paragraph with decimal numbering.xml
  const p = (style, numPr, text) => `<w:p><w:pPr>${style ? `<w:pStyle w:val="${style}"/>` : ''}${numPr ? '<w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr>' : ''}</w:pPr><w:r><w:t>${text}</w:t></w:r></w:p>`
  const bodyInner = [
    p('ListParagraph', false, 'plain indented para'),
    p('ListBullet', false, 'bullet one'),
    p('ListBullet', false, 'bullet two'),
    // no empty paragraph here: bullet -> ordered must flush on the ordered-change branch
    p('ListNumber', false, 'style one'),
    p('ListNumber', false, 'style two'),
    '<w:p></w:p>',
    p('', true, 'numPr item'),
  ].join('')
  const zip = await JSZip.loadAsync(await docToDocx({ version: 1, blocks: [] }))
  const docXml = await zip.file('word/document.xml').async('string')
  zip.file('word/document.xml', docXml.replace(/<w:body>[\s\S]*<\/w:body>/, `<w:body>${bodyInner}</w:body>`))
  zip.file('word/numbering.xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:numbering xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:abstractNum w:abstractNumId="0"><w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="decimal"/><w:lvlText w:val="%1."/></w:lvl></w:abstractNum><w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num></w:numbering>`)
  const buf = await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' })
  const dir = mkdtempSync(join(tmpdir(), 'fatiao-md-lists-'))
  const f = join(dir, 'lists.docx')
  writeFileSync(f, buf)
  return f
}

async function docxWithNestedLevels() {
  // one numId, ilvl 0=decimal / 1=bullet / 2=lowerLetter; paragraphs jump across levels
  const p = (ilvl, text) => `<w:p><w:pPr><w:numPr><w:ilvl w:val="${ilvl}"/><w:numId w:val="1"/></w:numPr></w:pPr><w:r><w:t>${text}</w:t></w:r></w:p>`
  const bodyInner = [
    p(0, 'top one'),
    p(1, 'sub bullet'),
    p(1, 'sub bullet two'),
    p(0, 'top two'),
    p(2, 'deep c'),
  ].join('')
  const zip = await JSZip.loadAsync(await docToDocx({ version: 1, blocks: [] }))
  const docXml = await zip.file('word/document.xml').async('string')
  zip.file('word/document.xml', docXml.replace(/<w:body>[\s\S]*<\/w:body>/, `<w:body>${bodyInner}</w:body>`))
  zip.file('word/numbering.xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:numbering xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:abstractNum w:abstractNumId="0"><w:lvl w:ilvl="0"><w:numFmt w:val="decimal"/></w:lvl><w:lvl w:ilvl="1"><w:numFmt w:val="bullet"/></w:lvl><w:lvl w:ilvl="2"><w:numFmt w:val="lowerLetter"/></w:lvl></w:abstractNum><w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num></w:numbering>`)
  const buf = await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' })
  const dir = mkdtempSync(join(tmpdir(), 'fatiao-md-nested-'))
  const f = join(dir, 'nested.docx')
  writeFileSync(f, buf)
  return f
}

// numbering-definition fixture: caller supplies document body + numbering.xml (+ optional styles.xml);
// numberingXml: null removes the part (corrupt document with no numbering definition)
async function numberingDocx({ bodyXml, numberingXml, stylesXml }) {
  if (numberingXml) assertXmlValid(numberingXml, 'fixture numbering.xml valid against wml.xsd')
  if (stylesXml) assertXmlValid(stylesXml, 'fixture styles.xml valid against wml.xsd')
  const zip = await JSZip.loadAsync(await docToDocx({ version: 1, blocks: [] }))
  zip.file('word/document.xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${bodyXml}</w:body></w:document>`)
  if (numberingXml) zip.file('word/numbering.xml', numberingXml)
  else zip.remove('word/numbering.xml')
  if (stylesXml) zip.file('word/styles.xml', stylesXml)
  const buf = await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' })
  const dir = mkdtempSync(join(tmpdir(), 'fatiao-md-num-'))
  const f = join(dir, 'num.docx')
  writeFileSync(f, buf)
  return f
}
const numP = (numId, ilvl, text) => `<w:p><w:pPr><w:numPr><w:ilvl w:val="${ilvl}"/><w:numId w:val="${numId}"/></w:numPr></w:pPr><w:r><w:t>${text}</w:t></w:r></w:p>`
const W_NUM = (inner) => `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:numbering xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">${inner}</w:numbering>`
const W_STYLES = (inner) => `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">${inner}</w:styles>`

// Fixture validity gate: the numbering/styles XML must validate against the repo's ISO-IEC29500-4
// schema, otherwise a same-named element in the wrong parent (the numStyleLink mistake) is untestable.
// Skipped when xmllint or the schema checkout is absent.
const WML_XSD = join(here, '../../../scripts/office-schemas/ISO-IEC29500-4_2016/wml.xsd')
let xsdUnavailable = false
function assertXmlValid(xml, label) {
  if (process.env.SKIP_FIXTURE_XSD) return
  if (!existsSync(WML_XSD) || spawnSync('xmllint', ['--version']).error) {
    if (!xsdUnavailable) { console.log('SKIP xsd: xmllint/schema unavailable, fixture XML not validated'); xsdUnavailable = true }
    return
  }
  const dir = mkdtempSync(join(tmpdir(), 'fatiao-md-xsd-'))
  const f = join(dir, 'part.xml')
  writeFileSync(f, xml)
  const r = spawnSync('xmllint', ['--noout', '--schema', WML_XSD, f], { encoding: 'utf8' })
  if (r.status !== 0) { console.error('FAIL:', label, '\n' + ((r.stderr || r.stdout) ?? '').trim()); process.exit(1) }
  console.log('PASS:', label)
}

// 1. headings
{
  const f = await tmpDocx({ version: 1, blocks: [
    { kind: 'heading', level: 1, runs: [{ text: 'Title' }] },
    { kind: 'heading', level: 2, runs: [{ text: 'Sub' }] },
    { kind: 'heading', level: 3, runs: [{ text: 'SubSub' }] },
  ]})
  const r = await convertDocxToMarkdown(f)
  assert(r.ok, '1 md ok')
  assert(r.content.includes('# Title'), '1 h1')
  assert(r.content.includes('## Sub'), '1 h2')
  assert(r.content.includes('### SubSub'), '1 h3')
  assert(Array.isArray(r.droppedSheets) && r.droppedSheets.length===0, '1 droppedSheets []')
}

// 2. bold/italic/strike/inline code/list
{
  const f = await tmpDocx({ version: 1, blocks: [
    { kind: 'paragraph', runs: [{ text: 'a ' }, { text: 'bold', bold: true }, { text: ' ' }, { text: 'italic', italic: true }] },
    { kind: 'listItem', ordered: false, level: 0, runs: [{ text: 'item' }] },
    { kind: 'paragraph', runs: [{ text: 'codeish' }] },
  ]})
  const r = await convertDocxToMarkdown(f)
  assert(r.content.includes('**bold**'), '2 bold')
  assert(r.content.includes('*italic*'), '2 italic')
  assert(r.content.includes('- item') || r.content.includes('* item'), '2 list')
}

// 3. table
{
  const f = await tmpDocx({ version: 1, blocks: [
    { kind: 'table', rows: [[{runs:[{ text: 'H1' }],blocks:[]},{runs:[{ text: 'H2' }],blocks:[]}], [{runs:[{ text: 'a' }],blocks:[]},{runs:[{ text: 'b, \"x\"' }],blocks:[]}]] },
  ]})
  const r = await convertDocxToMarkdown(f)
  assert(r.content.includes('| H1 | H2 |'), '3 table header')
  assert(r.content.includes('| a |'), '3 table row')
}

// 4. malformed never throw -> ok false
{
  const r = await convertDocxToMarkdown('C:/no/such/file.docx')
  assert(r.ok===false, '4 malformed ok false not throw')
  assert(r.content==='', '4 empty content')
  assert(r.reason, '4 reason')
  const r2 = await convertDocxToMarkdown('C:/Users/example/fatiao/apps/desktop/src/main/artifact/parseDoc.ts')
  assert(r2.ok===false, '4 non-zip file not throw')
}

// 5. image limits (single >4MB skipped, total <=24MB)
{
  const f = await docxWithImages()
  const r = await convertDocxToMarkdown(f)
  assert(r.ok, '5 img ok')
  assert(r.imagesInlined===1, '5 one inlined (tiny)')
  assert(r.imagesSkipped===1, '5 one skipped (5MB)')
  assert(r.content.includes('data:image/png;base64'), '5 base64 present')
  assert(r.warnings.some(w=>w.includes('4MB')), '5 warning 4MB')
}

// 6. mutation: remove docToDocx writer break -> still parses but no throw (empty -> headings absent)
{
  const f = await tmpDocx({ version: 1, blocks: [{ kind: 'heading', level: 1, runs: [{ text: 'MUT' }] }] })
  const r1 = await convertDocxToMarkdown(f)
  assert(r1.content.includes('# MUT'), '6 baseline heading')
  // mutate: file with empty body
  const zip2 = await JSZip.loadAsync(await docToDocx({ version: 1, blocks: [] }))
  zip2.file('word/document.xml', `<?xml version="1.0"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p></w:p></w:body></w:document>`)
  const buf2 = await zip2.generateAsync({ type: 'nodebuffer' })
  const dir2 = mkdtempSync(join(tmpdir(), 'fatiao-md-mut-'))
  const f2 = join(dir2, 'mut.docx')
  writeFileSync(f2, buf2)
  const r2 = await convertDocxToMarkdown(f2)
  assert(r2.ok && !r2.content.includes('# MUT'), '6 mutated heading absent')
  assert(r2.droppedCount===0 || typeof r2.droppedCount==='number', '6 mutated droppedCount shape ok')
}
// 7. style-based lists (w:pStyle ListBullet/ListNumber) + numPr decimal ordering
{
  const f = await docxWithListStyles()
  const r = await convertDocxToMarkdown(f)
  assert(r.ok, '7 list styles ok')
  assert(r.content.includes('- bullet one\n- bullet two'), '7 ListBullet -> "- " group')
  assert(r.content.includes('- bullet two\n\n1. style one'), '7 bullet -> ordered flushes into separate group (no empty separator)')
  assert(r.content.includes('1. style one\n2. style two'), '7 ListNumber -> "1. "/"2. " group')
  assert(r.content.includes('1. numPr item'), '7 numPr decimal -> ordered marker')
  assert(!r.content.includes('- style one'), '7 ordered group not rendered as unordered')
  assert(!r.content.includes('3. numPr item'), '7 ordered/unordered groups separate')
  assert(r.content.includes('plain indented para') && !r.content.includes('- plain indented para'), '7 ListParagraph without numPr stays plain text')
}
// 8. nested numPr levels: ilvl>0 must resolve its own numFmt (lvl1 bullet is not level-0 decimal)
// NOTE (QA14 A5): this block used to pin the *unindented* form, i.e. it encoded the bug where
// listBuffer dropped the level. Indentation (two spaces per level) is now part of the expectation;
// the assertion is strictly stronger, the marker/ordered-ness checks below are untouched.
{
  const f = await docxWithNestedLevels()
  const r = await convertDocxToMarkdown(f)
  assert(r.ok, '8 nested lists ok')
  assert(r.content.includes('1. top one'), '8 lvl0 decimal ordered')
  assert(r.content.includes('  - sub bullet\n  - sub bullet two'), '8 lvl1 bullet unordered and indented one level')
  assert(!r.content.includes('2. sub bullet') && !r.content.includes('3. sub bullet two'), '8 lvl1 not rendered with level-0 marker')
  assert(r.content.includes('1. top one\n\n  - sub bullet\n  - sub bullet two\n\n1. top two\n    2. deep c'), '8 per-level groups, flush boundaries and indentation exact')
}
// 9. w:num > w:lvlOverride > w:lvl: override format wins over the abstract level
{
  const f = await numberingDocx({
    bodyXml: numP('1', '0', 'override one') + numP('1', '0', 'override two') + numP('2', '0', 'plain bullet'),
    numberingXml: W_NUM('<w:abstractNum w:abstractNumId="0"><w:lvl w:ilvl="0"><w:numFmt w:val="bullet"/></w:lvl></w:abstractNum><w:num w:numId="1"><w:abstractNumId w:val="0"/><w:lvlOverride w:ilvl="0"><w:lvl w:ilvl="0"><w:numFmt w:val="decimal"/></w:lvl></w:lvlOverride></w:num><w:num w:numId="2"><w:abstractNumId w:val="0"/></w:num>'),
  })
  const r = await convertDocxToMarkdown(f)
  assert(r.ok, '9 lvlOverride ok')
  assert(r.content.includes('1. override one\n2. override two\n\n- plain bullet') && !r.content.includes('- override one'), '9 lvlOverride decimal wins, no bullet')
  assert(!r.content.includes('1. plain bullet'), '9 genuine bullet of the same abstract stays unordered')
}
// 9b. startOverride-only lvlOverride (no w:lvl) must NOT drop the abstract format
{
  const f = await numberingDocx({
    bodyXml: numP('1', '0', 'restart item'),
    numberingXml: W_NUM('<w:abstractNum w:abstractNumId="0"><w:lvl w:ilvl="0"><w:numFmt w:val="decimal"/></w:lvl></w:abstractNum><w:num w:numId="1"><w:abstractNumId w:val="0"/><w:lvlOverride w:ilvl="0"><w:startOverride w:val="5"/></w:lvlOverride></w:num>'),
  })
  const r = await convertDocxToMarkdown(f)
  assert(r.content.includes('1. restart item'), '9b startOverride-only keeps abstract decimal')
}
// 10. w:abstractNum > w:numStyleLink -> numbering style -> its numId's abstract supplies the format
{
  const f = await numberingDocx({
    bodyXml: numP('1', '0', 'linked one') + numP('1', '0', 'linked two'),
    numberingXml: W_NUM('<w:abstractNum w:abstractNumId="0"><w:numStyleLink w:val="NumStyle1"/><w:lvl w:ilvl="0"><w:numFmt w:val="bullet"/></w:lvl></w:abstractNum><w:abstractNum w:abstractNumId="1"><w:lvl w:ilvl="0"><w:numFmt w:val="decimal"/></w:lvl></w:abstractNum><w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num><w:num w:numId="2"><w:abstractNumId w:val="1"/></w:num>'),
    stylesXml: W_STYLES('<w:style w:type="numbering" w:styleId="NumStyle1"><w:pPr><w:numPr><w:ilvl w:val="0"/><w:numId w:val="2"/></w:numPr></w:pPr></w:style>'),
  })
  const r = await convertDocxToMarkdown(f)
  assert(r.ok, '10 numStyleLink ok')
  assert(r.content.includes('1. linked one\n2. linked two') && !r.content.includes('- linked one'), '10 abstract numStyleLink resolves ordered format (link supersedes this abstract)')
}
// 10b. abstract numStyleLink pointing at a bullet definition must stay unordered
{
  const f = await numberingDocx({
    bodyXml: numP('1', '0', 'linked bullet'),
    numberingXml: W_NUM('<w:abstractNum w:abstractNumId="0"><w:numStyleLink w:val="NumStyle1"/><w:lvl w:ilvl="0"><w:numFmt w:val="decimal"/></w:lvl></w:abstractNum><w:abstractNum w:abstractNumId="1"><w:lvl w:ilvl="0"><w:numFmt w:val="bullet"/></w:lvl></w:abstractNum><w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num><w:num w:numId="2"><w:abstractNumId w:val="1"/></w:num>'),
    stylesXml: W_STYLES('<w:style w:type="numbering" w:styleId="NumStyle1"><w:pPr><w:numPr><w:numId w:val="2"/></w:numPr></w:pPr></w:style>'),
  })
  const r = await convertDocxToMarkdown(f)
  assert(r.content.includes('- linked bullet') && !r.content.includes('1. linked bullet'), '10b linked bullet stays unordered (link wins over own decimal)')
}
// 10c. w:num lvlOverride beats the abstract's numStyleLink
{
  const f = await numberingDocx({
    bodyXml: numP('1', '0', 'override beats link'),
    numberingXml: W_NUM('<w:abstractNum w:abstractNumId="0"><w:numStyleLink w:val="NumStyle1"/></w:abstractNum><w:abstractNum w:abstractNumId="1"><w:lvl w:ilvl="0"><w:numFmt w:val="decimal"/></w:lvl></w:abstractNum><w:num w:numId="1"><w:abstractNumId w:val="0"/><w:lvlOverride w:ilvl="0"><w:lvl w:ilvl="0"><w:numFmt w:val="bullet"/></w:lvl></w:lvlOverride></w:num><w:num w:numId="2"><w:abstractNumId w:val="1"/></w:num>'),
    stylesXml: W_STYLES('<w:style w:type="numbering" w:styleId="NumStyle1"><w:pPr><w:numPr><w:numId w:val="2"/></w:numPr></w:pPr></w:style>'),
  })
  const r = await convertDocxToMarkdown(f)
  assert(r.content.includes('- override beats link') && !r.content.includes('1. override beats link'), '10c lvlOverride wins over numStyleLink')
}
// 11. w:styleLink on the abstract: fills gaps only, the abstract's own numFmt still wins.
// The linked definition is BULLET so the back-fill is observable: if resolveNumFmt ignored the
// link, the blanket ordered fallback would print "1. stylelink gap" and part 1 would fail.
{
  const f = await numberingDocx({
    bodyXml: numP('1', '0', 'stylelink gap') + numP('2', '0', 'stylelink owned'),
    numberingXml: W_NUM('<w:abstractNum w:abstractNumId="0"><w:styleLink w:val="NumStyle2"/><w:lvl w:ilvl="0"><w:lvlText w:val="%1."/></w:lvl></w:abstractNum><w:abstractNum w:abstractNumId="1"><w:styleLink w:val="NumStyle2"/><w:lvl w:ilvl="0"><w:numFmt w:val="decimal"/></w:lvl></w:abstractNum><w:abstractNum w:abstractNumId="2"><w:lvl w:ilvl="0"><w:numFmt w:val="bullet"/></w:lvl></w:abstractNum><w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num><w:num w:numId="2"><w:abstractNumId w:val="1"/></w:num><w:num w:numId="3"><w:abstractNumId w:val="2"/></w:num>'),
    stylesXml: W_STYLES('<w:style w:type="numbering" w:styleId="NumStyle2"><w:pPr><w:numPr><w:numId w:val="3"/></w:numPr></w:pPr></w:style>'),
  })
  const r = await convertDocxToMarkdown(f)
  assert(r.ok, '11 styleLink ok')
  assert(r.content.includes('- stylelink gap') && !r.content.includes('1. stylelink gap'), '11 styleLink fills an abstract level that has no numFmt')
  assert(r.content.includes('1. stylelink owned') && !r.content.includes('- stylelink owned'), '11 abstract own numFmt beats styleLink')
}
// 12. unresolvable numId (dangling reference): documented decision = ordered (OOXML default decimal)
{
  const f = await numberingDocx({
    bodyXml: numP('99', '0', 'orphan item'),
    numberingXml: W_NUM('<w:abstractNum w:abstractNumId="0"><w:lvl w:ilvl="0"><w:numFmt w:val="decimal"/></w:lvl></w:abstractNum><w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num>'),
  })
  const r = await convertDocxToMarkdown(f)
  assert(r.ok, '12 dangling numId ok')
  assert(r.content.includes('1. orphan item') && !r.content.includes('- orphan item'), '12 dangling numId falls back to ordered')
}
// 13. w:numId val="0" = numbering suppressed: plain paragraph, never joins or renumbers a list run
{
  const f = await numberingDocx({
    bodyXml: numP('0', '0', 'zero item') + numP('1', '0', 'one item'),
    numberingXml: W_NUM('<w:abstractNum w:abstractNumId="0"><w:lvl w:ilvl="0"><w:numFmt w:val="decimal"/></w:lvl></w:abstractNum><w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num>'),
  })
  const r = await convertDocxToMarkdown(f)
  assert(r.ok, '13 numId=0 ok')
  assert(r.content.includes('zero item\n\n1. one item'), '13 numId=0 stays a plain paragraph before the list')
  assert(!r.content.includes('- zero item') && !r.content.includes('1. zero item'), '13 numId=0 is not a list item')
  assert(!r.content.includes('2. one item'), '13 numId=0 does not renumber the following list')
}
// 14. w:numFmt val="none" = the level paints no marker: plain paragraph, not an ordered item
{
  const f = await numberingDocx({
    bodyXml: numP('1', '0', 'none item') + numP('2', '0', 'decimal item'),
    numberingXml: W_NUM('<w:abstractNum w:abstractNumId="0"><w:lvl w:ilvl="0"><w:numFmt w:val="none"/></w:lvl></w:abstractNum><w:abstractNum w:abstractNumId="1"><w:lvl w:ilvl="0"><w:numFmt w:val="decimal"/></w:lvl></w:abstractNum><w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num><w:num w:numId="2"><w:abstractNumId w:val="1"/></w:num>'),
  })
  const r = await convertDocxToMarkdown(f)
  assert(r.ok, '14 numFmt=none ok')
  assert(r.content.includes('none item\n\n1. decimal item'), '14 numFmt=none stays a plain paragraph before the list')
  assert(!r.content.includes('- none item') && !r.content.includes('1. none item'), '14 numFmt=none is not a list item')
  assert(!r.content.includes('2. decimal item'), '14 numFmt=none does not renumber the following list')
}
// 15. numbering.xml missing entirely (corrupt part): same documented decision as 12 -> ordered
{
  const f = await numberingDocx({ bodyXml: numP('1', '0', 'broken part item'), numberingXml: null })
  const r = await convertDocxToMarkdown(f)
  assert(r.ok, '15 missing numbering.xml ok')
  assert(r.content.includes('1. broken part item') && !r.content.includes('- broken part item'), '15 missing numbering.xml falls back to ordered (documented decision)')
}
// 16. numStyleLink cycle (1 -> S1 -> 2 -> S2 -> 1, no numFmt anywhere): must terminate via the
// seen-set guard and fall back to ordered; without the guard this recurses until the stack blows
{
  const f = await numberingDocx({
    bodyXml: numP('1', '0', 'cyclic item'),
    numberingXml: W_NUM('<w:abstractNum w:abstractNumId="0"><w:numStyleLink w:val="S1"/></w:abstractNum><w:abstractNum w:abstractNumId="1"><w:numStyleLink w:val="S2"/></w:abstractNum><w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num><w:num w:numId="2"><w:abstractNumId w:val="1"/></w:num>'),
    stylesXml: W_STYLES('<w:style w:type="numbering" w:styleId="S1"><w:pPr><w:numPr><w:numId w:val="2"/></w:numPr></w:pPr></w:style><w:style w:type="numbering" w:styleId="S2"><w:pPr><w:numPr><w:numId w:val="1"/></w:numPr></w:pPr></w:style>'),
  })
  const r = await convertDocxToMarkdown(f)
  assert(r.ok, '16 numStyleLink cycle terminates (seen-set guard)')
  assert(r.content.includes('1. cyclic item') && !r.content.includes('- cyclic item'), '16 cycle falls back to ordered')
}

// ---- issue #15: a w:numId="0" / w:numFmt="none" paragraph cutting a numbered list --------------
// Word/WPS keep counting through it, so the item after the cut shows 3. (markdown start number).
const DECIMAL_1 = W_NUM('<w:abstractNum w:abstractNumId="0"><w:lvl w:ilvl="0"><w:numFmt w:val="decimal"/></w:lvl></w:abstractNum><w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num>')
const DECIMAL_1_2 = W_NUM('<w:abstractNum w:abstractNumId="0"><w:lvl w:ilvl="0"><w:numFmt w:val="decimal"/></w:lvl></w:abstractNum><w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num><w:num w:numId="2"><w:abstractNumId w:val="0"/></w:num>')
const BULLET_1 = W_NUM('<w:abstractNum w:abstractNumId="0"><w:lvl w:ilvl="0"><w:numFmt w:val="bullet"/></w:lvl></w:abstractNum><w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num>')
const plainP = (text) => `<w:p><w:r><w:t>${text}</w:t></w:r></w:p>`

// 17. the issue's fixture: item1/item2 (numId=1), plain (numId=0), item3 (numId=1)
{
  const f = await numberingDocx({
    bodyXml: numP('1', '0', 'item1') + numP('1', '0', 'item2') + numP('0', '0', 'PLAIN MIDDLE with numId=0') + numP('1', '0', 'item3'),
    numberingXml: DECIMAL_1,
  })
  const r = await convertDocxToMarkdown(f)
  console.log('17 actual:', JSON.stringify(r.content))
  assert(r.ok, '17 numId=0 mid-list ok')
  assert(r.content === '1. item1\n2. item2\n\nPLAIN MIDDLE with numId=0\n\n3. item3', '17 mid-list numId=0 continues the same list at 3. (issue #15)')
  assert(!r.content.includes('1. item3'), '17 mid-list item must not restart at 1.')
  assert(!r.content.includes('2. item3'), '17 mid-list item must not shift by one')
}
// 18. contrast: numId=0 BEFORE and AFTER the list leaves the output byte-identical
{
  const f = await numberingDocx({
    bodyXml: numP('0', '0', 'lead plain') + numP('1', '0', 'one') + numP('1', '0', 'two') + numP('0', '0', 'trail plain'),
    numberingXml: DECIMAL_1,
  })
  const r = await convertDocxToMarkdown(f)
  assert(r.content === 'lead plain\n\n1. one\n2. two\n\ntrail plain', '18 numId=0 before/after a list stays byte-identical (1./2., no continuation)')
}
// 18b. same, with an unordered list on both sides of the numId=0 paragraph
{
  const f = await numberingDocx({
    bodyXml: numP('0', '0', 'lead plain') + numP('1', '0', 'bul one') + numP('1', '0', 'bul two') + numP('0', '0', 'trail plain'),
    numberingXml: BULLET_1,
  })
  const r = await convertDocxToMarkdown(f)
  assert(r.content === 'lead plain\n\n- bul one\n- bul two\n\ntrail plain', '18b numId=0 around an unordered list stays byte-identical')
}
// 19. interrupted UNORDERED list: no number to continue -> the run just restarts
{
  const f = await numberingDocx({
    bodyXml: numP('1', '0', 'bul a') + numP('1', '0', 'bul b') + numP('0', '0', 'bul mid') + numP('1', '0', 'bul c'),
    numberingXml: BULLET_1,
  })
  const r = await convertDocxToMarkdown(f)
  assert(r.content === '- bul a\n- bul b\n\nbul mid\n\n- bul c', '19 interrupted unordered list restarts (nothing to continue)')
}
// 20. several suppressed paragraphs in a row -> exactly one continuation, at the right number
{
  const f = await numberingDocx({
    bodyXml: numP('1', '0', 'one') + numP('1', '0', 'two') + numP('0', '0', 'gap A') + numP('0', '0', 'gap B') + numP('1', '0', 'three'),
    numberingXml: DECIMAL_1,
  })
  const r = await convertDocxToMarkdown(f)
  assert(r.content === '1. one\n2. two\n\ngap A\n\ngap B\n\n3. three', '20 consecutive numId=0 paragraphs keep a single continuation')
}
// 20b. an ignored blank paragraph between the cut and the list keeps the continuation
{
  const f = await numberingDocx({
    bodyXml: numP('1', '0', 'one') + numP('1', '0', 'two') + numP('0', '0', 'cut') + '<w:p></w:p>' + numP('1', '0', 'three'),
    numberingXml: DECIMAL_1,
  })
  const r = await convertDocxToMarkdown(f)
  assert(r.content === '1. one\n2. two\n\ncut\n\n3. three', '20b a blank paragraph does not drop the continuation')
}
// 21. document starting with a numbered list starts at 1.
{
  const f = await numberingDocx({
    bodyXml: numP('1', '0', 'first') + numP('1', '0', 'second') + numP('0', '0', 'tail'),
    numberingXml: DECIMAL_1,
  })
  const r = await convertDocxToMarkdown(f)
  assert(r.content === '1. first\n2. second\n\ntail', '21 a list at the start of the document starts at 1.')
}
// 22. the continuation is scoped to the SAME numId: another list keeps its own count
{
  const f = await numberingDocx({
    bodyXml: numP('1', '0', 'main one') + numP('1', '0', 'main two') + numP('0', '0', 'cut') + numP('2', '0', 'other one') + numP('0', '0', 'cut two') + numP('2', '0', 'other two'),
    numberingXml: DECIMAL_1_2,
  })
  const r = await convertDocxToMarkdown(f)
  assert(r.content === '1. main one\n2. main two\n\ncut\n\n1. other one\n\ncut two\n\n2. other two', '22 continuation is per numId (a different list restarts at 1.)')
}
// 23. other visible content between the cut and the list drops the continuation
{
  const f = await numberingDocx({
    bodyXml: numP('1', '0', 'alpha') + numP('1', '0', 'beta') + numP('0', '0', 'cut') + plainP('plain between') + numP('1', '0', 'gamma'),
    numberingXml: DECIMAL_1,
  })
  const r = await convertDocxToMarkdown(f)
  assert(r.content === '1. alpha\n2. beta\n\ncut\n\nplain between\n\n1. gamma', '23 a plain paragraph between the cut and the list drops the continuation')
}
// 23b. w:numFmt="none" cuts an ordered list the same way w:numId="0" does
{
  const f = await numberingDocx({
    bodyXml: numP('1', '0', 'item1') + numP('1', '0', 'item2') + numP('2', '0', 'NONE MIDDLE') + numP('1', '0', 'item3'),
    numberingXml: W_NUM('<w:abstractNum w:abstractNumId="0"><w:lvl w:ilvl="0"><w:numFmt w:val="decimal"/></w:lvl></w:abstractNum><w:abstractNum w:abstractNumId="1"><w:lvl w:ilvl="0"><w:numFmt w:val="none"/></w:lvl></w:abstractNum><w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num><w:num w:numId="2"><w:abstractNumId w:val="1"/></w:num>'),
  })
  const r = await convertDocxToMarkdown(f)
  assert(r.ok, '23b numFmt=none mid-list ok')
  assert(r.content === '1. item1\n2. item2\n\nNONE MIDDLE\n\n3. item3', '23b numFmt=none cut continues at 3. as well')
}
// 23c. the cut list resumes at the exact next number when its own start was already offset
{
  const f = await numberingDocx({
    bodyXml: numP('1', '0', 'a') + numP('1', '0', 'b') + numP('1', '0', 'c') + numP('0', '0', 'cut') + numP('1', '0', 'd') + numP('1', '0', 'e'),
    numberingXml: DECIMAL_1,
  })
  const r = await convertDocxToMarkdown(f)
  assert(r.content === '1. a\n2. b\n3. c\n\ncut\n\n4. d\n5. e', '23c continuation number equals the cut list length + 1 (4., 5.)')
}

// ---- F3: text inside w:hyperlink / w:ins / w:del / w:sdt / w:smartTag / w:fldSimple ----------
// hand-built package (no python-docx dependency); rId10 = external hyperlink
const W_DOC_F3 = (bodyXml) => `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><w:body>${bodyXml}</w:body></w:document>`
async function wrappersDocx(bodyXml, extraParts = {}, extraRels = []) {
  assertXmlValid(W_DOC_F3(bodyXml), 'F3 fixture document.xml valid against wml.xsd')
  const zip = new JSZip()
  const overrides = Object.entries(extraParts)
    .map(([path, xml]) => {
      const ct = /<w:hdr[\s>]/.test(xml)
        ? 'application/vnd.openxmlformats-officedocument.wordprocessingml.header+xml'
        : /<w:ftr[\s>]/.test(xml)
          ? 'application/vnd.openxmlformats-officedocument.wordprocessingml.footer+xml'
          : 'application/xml'
      return `<Override PartName="/${path}" ContentType="${ct}"/>`
    })
    .join('')
  zip.file('[Content_Types].xml', `<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>${overrides}</Types>`)
  zip.file('_rels/.rels', `<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>`)
  zip.file('word/document.xml', W_DOC_F3(bodyXml))
  for (const [path, xml] of Object.entries(extraParts)) zip.file(path, xml)
  const relItems = [`<Relationship Id="rId10" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink" Target="https://example.com" TargetMode="External"/>`]
    .concat(extraRels.map((r) => `<Relationship Id="${r.id}" Type="${r.type}" Target="${r.target}"/>`))
    .join('')
  zip.file('word/_rels/document.xml.rels', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${relItems}</Relationships>`)
  const buf = await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' })
  const dir = mkdtempSync(join(tmpdir(), 'fatiao-md-wrap-'))
  const f = join(dir, 'wrappers.docx')
  writeFileSync(f, buf)
  return f
}
// 24. hyperlink mid-paragraph: anchor text + URL survive in document order
{
  const f = await wrappersDocx('<w:p><w:r><w:t xml:space="preserve">Before link </w:t></w:r><w:hyperlink r:id="rId10"><w:r><w:t>Example Site</w:t></w:r></w:hyperlink><w:r><w:t xml:space="preserve"> after link.</w:t></w:r></w:p>')
  const r = await convertDocxToMarkdown(f)
  assert(r.ok, '24 hyperlink ok')
  assert(r.content === 'Before link [Example Site](https://example.com) after link.', '24 hyperlink text+URL survive mid-paragraph (F3)')
}
// 24b. a paragraph whose only content is a hyperlink must not be treated as an empty paragraph
{
  const f = await wrappersDocx('<w:p><w:hyperlink r:id="rId10"><w:r><w:t>Only Link</w:t></w:r></w:hyperlink></w:p>')
  const r = await convertDocxToMarkdown(f)
  assert(r.content === '[Only Link](https://example.com)', '24b hyperlink-only paragraph is kept (was dropped as empty)')
}
// 25. hyperlink around formatted runs keeps the emphasis inside the link
{
  const f = await wrappersDocx('<w:p><w:hyperlink r:id="rId10"><w:r><w:rPr><w:b/></w:rPr><w:t>Bold Link</w:t></w:r></w:hyperlink></w:p>')
  const r = await convertDocxToMarkdown(f)
  assert(r.content === '[**Bold Link**](https://example.com)', '25 formatted link text wraps as [**text**](url)')
}
// 25b. unresolved rId / anchor-only link -> text kept, no link marker
{
  const f = await wrappersDocx('<w:p><w:hyperlink r:id="rId99"><w:r><w:t>No Target</w:t></w:r></w:hyperlink><w:r><w:t xml:space="preserve"> </w:t></w:r><w:hyperlink w:anchor="top"><w:r><w:t>Jump</w:t></w:r></w:hyperlink></w:p>')
  const r = await convertDocxToMarkdown(f)
  assert(r.content === 'No Target Jump', '25b missing rel / anchor-only hyperlink keeps the text without a link')
}
// 26. w:ins text kept, w:delText dropped, w:fldSimple field result kept
{
  const f = await wrappersDocx('<w:p><w:r><w:t xml:space="preserve">Normal. </w:t></w:r><w:ins w:id="1" w:author="QA" w:date="2026-01-01T00:00:00Z"><w:r><w:t>INSERTED TEXT</w:t></w:r></w:ins><w:del w:id="2" w:author="QA" w:date="2026-01-01T00:00:00Z"><w:r><w:delText xml:space="preserve"> DELETED TEXT</w:delText></w:r></w:del><w:fldSimple w:instr=" PAGE "><w:r><w:t xml:space="preserve"> 7</w:t></w:r></w:fldSimple></w:p>')
  const r = await convertDocxToMarkdown(f)
  assert(r.content === 'Normal. INSERTED TEXT 7' && !r.content.includes('DELETED'), '26 w:ins kept / w:delText dropped / fldSimple kept (F3)')
}
// 26b. a w:del subtree carrying w:t (some producers) is still not visible
{
  const f = await wrappersDocx('<w:p><w:del w:id="3" w:author="QA" w:date="2026-01-01T00:00:00Z"><w:r><w:t>GONE</w:t></w:r></w:del><w:ins w:id="4" w:author="QA" w:date="2026-01-01T00:00:00Z"><w:r><w:t>KEPT</w:t></w:r></w:ins></w:p>')
  const r = await convertDocxToMarkdown(f)
  assert(r.content === 'KEPT' && !r.content.includes('GONE'), '26b deleted subtree skipped even with a w:t payload')
}
// 27. w:sdt(sdtContent) + w:smartTag text kept in document order
{
  const f = await wrappersDocx('<w:p><w:r><w:t xml:space="preserve">A: </w:t></w:r><w:sdt><w:sdtPr/><w:sdtContent><w:r><w:t>sdt text</w:t></w:r></w:sdtContent></w:sdt><w:smartTag w:uri="urn:qa" w:element="place"><w:r><w:t xml:space="preserve"> smart text</w:t></w:r></w:smartTag></w:p>')
  const r = await convertDocxToMarkdown(f)
  assert(r.content === 'A: sdt text smart text', '27 sdt/sdtContent + smartTag text kept (F3)')
}
// 27b. wrappers nest: hyperlink inside smartTag still resolves to a link
{
  const f = await wrappersDocx('<w:p><w:smartTag w:uri="urn:qa" w:element="place"><w:hyperlink r:id="rId10"><w:r><w:t>Nested Link</w:t></w:r></w:hyperlink></w:smartTag></w:p>')
  const r = await convertDocxToMarkdown(f)
  assert(r.content === '[Nested Link](https://example.com)', '27b hyperlink nested in smartTag resolved')
}

// ---- A1: merged table cells (w:gridSpan / w:vMerge) -----------------------------------------
// Real Word fixtures are read-only artifacts of the QA14 wave; they may be absent on a clean
// machine, in which case the synthesised cases below still cover the same code paths.
function fixturePath(name) {
  for (const root of ['/home/user/ff-e2e/qa14/fx', '/tmp/qa14-fixfixtures']) {
    const p = join(root, name)
    if (existsSync(p)) return p
  }
  console.log('SKIP fixture: not found ' + name)
  return null
}
{
  const f = await wrappersDocx('<w:tbl><w:tblGrid><w:gridCol w:w="1200"/><w:gridCol w:w="1200"/><w:gridCol w:w="1200"/></w:tblGrid><w:tr><w:tc><w:tcPr><w:gridSpan w:val="3"/></w:tcPr><w:p><w:r><w:t>SPANNED</w:t></w:r></w:p></w:tc></w:tr><w:tr><w:tc><w:p><w:r><w:t>c0</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>c1</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>c2</w:t></w:r></w:p></w:tc></w:tr></w:tbl>')
  const r = await convertDocxToMarkdown(f)
  assert(r.ok, 'A1 gridSpan ok')
  assert(r.content.includes('| SPANNED |  |  |'), 'A1 gridSpan=3 header occupies three logical columns')
  assert(r.content.includes('| --- | --- | --- |'), 'A1 table separator follows the widest row (3 columns)')
  assert(r.content.includes('| c0 | c1 | c2 |'), 'A1 following row keeps all three columns')
}
{
  const f = await wrappersDocx('<w:tbl><w:tblGrid><w:gridCol w:w="1200"/><w:gridCol w:w="1200"/></w:tblGrid><w:tr><w:tc><w:tcPr><w:vMerge w:val="restart"/></w:tcPr><w:p><w:r><w:t>MERGED-DOWN</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>r0c1</w:t></w:r></w:p></w:tc></w:tr><w:tr><w:tc><w:tcPr><w:vMerge/></w:tcPr><w:p/></w:tc><w:tc><w:p><w:r><w:t>r1c1</w:t></w:r></w:p></w:tc></w:tr></w:tbl>')
  const r = await convertDocxToMarkdown(f)
  assert(r.content.includes('| MERGED-DOWN | r0c1 |'), 'A1 vMerge restart keeps the merged cell text')
  assert(r.content.includes('|  | r1c1 |'), 'A1 vMerge continue yields an empty placeholder cell')
  assert((r.content.match(/MERGED-DOWN/g) ?? []).length === 1, 'A1 vMerge continue does not repeat the merged text')
}
{
  const deep = fixturePath('deep-styles.docx')
  if (deep) {
    const r = await convertDocxToMarkdown(deep)
    assert(r.content.includes('| col0 | col1 | col2 |'), 'A1 deep-styles body row keeps all three columns')
    assert(r.content.includes('| val0 | val1 | val2 |'), 'A1 deep-styles second body row keeps all three columns')
    assert((r.content.match(/---/g) ?? []).length === 3, 'A1 deep-styles table separator has three dashes')
    assert(r.content.includes('| Merged header spanning three columns |  |  |'), 'A1 deep-styles gridSpan header spans the width')
  }
}

// ---- A2: soft line breaks (w:br) and tabs (w:tab) -------------------------------------------
{
  const f = await wrappersDocx('<w:p><w:r><w:t>Line one</w:t></w:r><w:r><w:br/></w:r><w:r><w:t>Line two</w:t></w:r></w:p>')
  const r = await convertDocxToMarkdown(f)
  assert(r.content === 'Line one\nLine two', 'A2 w:br becomes a line break inside the paragraph')
}
{
  const f = await wrappersDocx('<w:p><w:r><w:t>A</w:t></w:r><w:r><w:tab/><w:t>B</w:t></w:r><w:r><w:tab/><w:t>C</w:t></w:r></w:p>')
  const r = await convertDocxToMarkdown(f)
  assert(r.content === 'A\tB\tC', 'A2 w:tab becomes a tab character (three segments kept)')
}
{
  const f = await wrappersDocx('<w:p><w:r><w:br w:type="page"/></w:r></w:p><w:p><w:r><w:t>after page break</w:t></w:r></w:p>')
  const r = await convertDocxToMarkdown(f)
  assert(r.content === 'after page break', 'A2 a page break alone is not turned into visible text')
}
{
  const f = await wrappersDocx('<w:tbl><w:tblGrid><w:gridCol w:w="100"/></w:tblGrid><w:tr><w:tc><w:p><w:r><w:t>A</w:t></w:r><w:r><w:tab/><w:t>B</w:t></w:r></w:p></w:tc></w:tr></w:tbl>')
  const r = await convertDocxToMarkdown(f)
  assert(r.content.includes('| A B |'), 'A2 a tab inside a table cell degrades to a space')
}
{
  const deep = fixturePath('deep-styles.docx')
  if (deep) {
    const r = await convertDocxToMarkdown(deep)
    assert(r.content.includes('before page break.\n\nLine one\nLine two after soft break'), 'A2 deep-styles soft break splits the line (no "Line oneLine two")')
  }
}

// ---- A3: emphasis markers must not swallow the boundary whitespace ---------------------------
{
  const f = await wrappersDocx('<w:p><w:r><w:rPr><w:b/></w:rPr><w:t xml:space="preserve">  Bold  </w:t></w:r><w:r><w:rPr><w:b/><w:i/></w:rPr><w:t xml:space="preserve">Both </w:t></w:r></w:p>')
  const r = await convertDocxToMarkdown(f)
  assert(r.content === '  **Bold**  ***Both*** ', `A3 boundary whitespace stays outside the markers (got ${JSON.stringify(r.content)})`)
}
{
  const f = await wrappersDocx('<w:p><w:r><w:rPr><w:strike/></w:rPr><w:t xml:space="preserve">Struck </w:t></w:r><w:r><w:rPr><w:i/></w:rPr><w:t xml:space="preserve">Italic </w:t></w:r></w:p>')
  const r = await convertDocxToMarkdown(f)
  assert(r.content === '~~Struck~~ *Italic* ', `A3 strike/italic boundary whitespace stays outside (got ${JSON.stringify(r.content)})`)
}
{
  const { marked } = await import('marked')
  const f = await wrappersDocx('<w:p><w:r><w:rPr><w:b/></w:rPr><w:t xml:space="preserve">Bold </w:t></w:r><w:r><w:rPr><w:i/></w:rPr><w:t>Italic</w:t></w:r><w:r><w:rPr><w:strike/></w:rPr><w:t xml:space="preserve"> Strike </w:t></w:r></w:p>')
  const r = await convertDocxToMarkdown(f)
  const html = await marked.parse(r.content)
  assert(!html.includes('**') && !html.includes('~~'), `A3 marked renders no literal ** or ~~ marker (got ${JSON.stringify(html)})`)
  assert(html.includes('<strong>Bold</strong>') && html.includes('<em>Italic</em>') && html.includes('<del>Strike</del>'), `A3 marked renders strong/em/del (got ${JSON.stringify(html)})`)
}
{
  const deep = fixturePath('deep-styles.docx')
  if (deep) {
    const { marked } = await import('marked')
    const r = await convertDocxToMarkdown(deep)
    const para = r.content.split('\n').find(l => l.includes('Bold')) ?? ''
    const html = await marked.parse(para)
    // "marker immediately followed by a space" cannot be told apart from a legal closing marker +
    // space by plain string matching, so the assertion goes through the renderer: a stray marker
    // (or a marker opening on a space, `**Bold **`) stays literal and the tag/text shape changes.
    assert(html.includes('<strong>Bold</strong>'), `A3 deep-styles bold run renders as <strong>Bold</strong> (got ${JSON.stringify(html)})`)
    assert(html.includes('<em>Italic</em>') && html.includes('<del>Strike</del>'), `A3 deep-styles italic/strike render as tags (got ${JSON.stringify(html)})`)
    assert(!html.includes('**') && !html.includes('~~'), `A3 deep-styles emphasis line renders without literal markers (got ${JSON.stringify(html)})`)
  }
}

// ---- A4: nested tables must not be concatenated into the outer cell --------------------------
function tableCells(md) {
  return md
    .split('\n')
    .filter((l) => l.trim().startsWith('|'))
    .flatMap((l) => l.split('|').map((c) => c.trim()))
}
{
  const f = await wrappersDocx('<w:tbl><w:tblGrid><w:gridCol w:w="100"/><w:gridCol w:w="100"/></w:tblGrid><w:tr><w:tc><w:p><w:r><w:t>OUTER</w:t></w:r></w:p><w:tbl><w:tblGrid><w:gridCol w:w="50"/><w:gridCol w:w="50"/></w:tblGrid><w:tr><w:tc><w:p><w:r><w:t>INNER-A</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>INNER-B</w:t></w:r></w:p></w:tc></w:tr></w:tbl></w:tc><w:tc><w:p><w:r><w:t>SIDE</w:t></w:r></w:p></w:tc></w:tr></w:tbl>')
  const r = await convertDocxToMarkdown(f)
  const cells = tableCells(r.content)
  const outer = cells.filter((c) => c.includes('OUTER'))
  const a = cells.filter((c) => c.includes('INNER-A'))
  const b = cells.filter((c) => c.includes('INNER-B'))
  assert(outer.length === 1, `A4 outer cell kept once (got ${JSON.stringify(cells)})`)
  assert(a.length === 1 && b.length === 1, `A4 both nested cells survive (got ${JSON.stringify(cells)})`)
  assert(!outer[0].includes('INNER'), `A4 nested text is not concatenated into the outer cell (got ${JSON.stringify(outer[0])})`)
  assert(!a[0].includes('INNER-B') && !b[0].includes('INNER-A'), `A4 nested cells stay separate (got ${JSON.stringify(cells)})`)
}
{
  const nested = fixturePath('nested-table.docx')
  if (nested) {
    const r = await convertDocxToMarkdown(nested)
    const cells = tableCells(r.content)
    const l1 = cells.filter((c) => c.includes('NESTED-LEVEL1'))
    const l2 = cells.filter((c) => c.includes('NESTED-LEVEL2'))
    assert(l1.length >= 1 && l2.length >= 1, `A4 nested-table fixture keeps both levels (got ${JSON.stringify(cells)})`)
    assert(!cells.some((c) => c.includes('NESTED-LEVEL1') && c.includes('NESTED-LEVEL2')), `A4 NESTED-LEVEL1 and NESTED-LEVEL2 are not in the same | cell (got ${JSON.stringify(cells)})`)
  }
}

// ---- A5: list nesting level ----------------------------------------------------------------
{
  const f = await numberingDocx({
    bodyXml: numP('1', '0', 'top item') + numP('1', '1', 'second level') + numP('1', '2', 'third level'),
    numberingXml: W_NUM('<w:abstractNum w:abstractNumId="0"><w:lvl w:ilvl="0"><w:numFmt w:val="decimal"/></w:lvl><w:lvl w:ilvl="1"><w:numFmt w:val="bullet"/></w:lvl><w:lvl w:ilvl="2"><w:numFmt w:val="bullet"/></w:lvl></w:abstractNum><w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num>'),
  })
  const r = await convertDocxToMarkdown(f)
  assert(r.content === '1. top item\n\n  - second level\n    - third level', `A5 w:numPr ilvl indents nested items by two spaces per level (got ${JSON.stringify(r.content)})`)
}
{
  const f = await numberingDocx({
    bodyXml: numP('1', '0', 'num one') + numP('1', '0', 'num two'),
    numberingXml: W_NUM('<w:abstractNum w:abstractNumId="0"><w:lvl w:ilvl="0"><w:numFmt w:val="decimal"/></w:lvl></w:abstractNum><w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num>'),
  })
  const r = await convertDocxToMarkdown(f)
  assert(r.content === '1. num one\n2. num two', 'A5 level 0 items keep no indentation')
}
{
  const deep = fixturePath('deep-styles.docx')
  if (deep) {
    const r = await convertDocxToMarkdown(deep)
    assert(r.content.includes('  - L2 item A.1'), `A5 deep-styles ListBullet2 is indented one level (got ${JSON.stringify(r.content)})`)
    assert(r.content.includes('    - L3 item A.1.a'), `A5 deep-styles ListBullet3 is indented two levels (got ${JSON.stringify(r.content)})`)
    assert(r.content.includes('  - L2 item A.2'), 'A5 deep-styles second level-2 item is indented as well')
  }
}

// ---- A6: headers / footers are separate parts and must be reported as dropped ---------------
const HF_REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
function hdrXml(text) {
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:hdr xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:p>${text ? `<w:r><w:t>${text}</w:t></w:r>` : ''}</w:p></w:hdr>`
}
function ftrXml(text) {
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:ftr xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:p>${text ? `<w:r><w:t>${text}</w:t></w:r>` : ''}</w:p></w:ftr>`
}
{
  const f = await wrappersDocx(
    '<w:p><w:r><w:t>body para</w:t></w:r></w:p>',
    { 'word/header1.xml': hdrXml('QA14 HEADER TEXT'), 'word/footer1.xml': ftrXml('QA14 FOOTER TEXT') },
    [{ id: 'rId11', type: `${HF_REL}/header`, target: 'header1.xml' }, { id: 'rId12', type: `${HF_REL}/footer`, target: 'footer1.xml' }],
  )
  const r = await convertDocxToMarkdown(f)
  assert(r.ok && r.content === 'body para', 'A6 header/footer text stays out of the body content')
  assert(r.warnings.some((w) => /页眉|页脚/.test(w)), `A6 dropped header/footer is reported in warnings (got ${JSON.stringify(r.warnings)})`)
  assert(r.warnings.some((w) => /页眉\/页脚 2 处/.test(w)), `A6 the warning counts both non-empty parts (got ${JSON.stringify(r.warnings)})`)
  assert(r.droppedCount === 2, `A6 both parts are counted in droppedCount (got ${r.droppedCount})`)
}
{
  const f = await wrappersDocx(
    '<w:p><w:r><w:t>body para</w:t></w:r></w:p>',
    { 'word/header1.xml': hdrXml(''), 'word/footer1.xml': ftrXml('') },
    [{ id: 'rId11', type: `${HF_REL}/header`, target: 'header1.xml' }, { id: 'rId12', type: `${HF_REL}/footer`, target: 'footer1.xml' }],
  )
  const r = await convertDocxToMarkdown(f)
  assert(!r.warnings.some((w) => /页眉|页脚/.test(w)), `A6 empty header/footer parts raise no warning (got ${JSON.stringify(r.warnings)})`)
  assert(r.droppedCount === 0, `A6 empty header/footer parts are not counted (got ${r.droppedCount})`)
}
{
  const hf = fixturePath('header-footer.docx')
  if (hf) {
    const r = await convertDocxToMarkdown(hf)
    assert(r.warnings.some((w) => /页眉|页脚/.test(w)), `A6 header-footer fixture reports the dropped header/footer (got ${JSON.stringify(r.warnings)})`)
    assert(r.content.trim() === 'body para', `A6 header-footer fixture body content unchanged (got ${JSON.stringify(r.content)})`)
  }
}

// 文本框 / 脚注 / 尾注：整段文字不能丢，且不与宿主段落粘连
{
  const zip = await JSZip.loadAsync(await docToDocx({ version: 1, blocks: [{ kind: 'paragraph', runs: [{ text: 'host' }] }] }))
  const NS = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:v="urn:schemas-microsoft-com:vml"'
  const docXml = await zip.file('word/document.xml').async('string')
  zip.file('word/document.xml', docXml.replace('</w:body>',
    `<w:p><w:r><w:t>P1</w:t></w:r><w:r><w:pict><v:shape><v:textbox><w:txbxContent><w:p><w:r><w:t>TEXTBOX-BODY</w:t></w:r></w:p></w:txbxContent></v:textbox></v:shape></w:pict></w:r><w:r><w:footnoteReference w:id="2"/></w:r></w:p></w:body>`))
  zip.file('word/footnotes.xml', `<?xml version="1.0" encoding="UTF-8"?><w:footnotes ${NS}><w:footnote w:id="-1"><w:p><w:r><w:t>sep</w:t></w:r></w:p></w:footnote><w:footnote w:id="2"><w:p><w:r><w:t>NOTE-TEXT</w:t></w:r></w:p></w:footnote></w:footnotes>`)
  const rels = await zip.file('word/_rels/document.xml.rels').async('string')
  zip.file('word/_rels/document.xml.rels', rels.replace('</Relationships>', '<Relationship Id="rId90" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/footnotes" Target="footnotes.xml"/></Relationships>'))
  const dir = mkdtempSync(join(tmpdir(), 'fatiao-md-notes-'))
  const f = join(dir, 'notes.docx')
  writeFileSync(f, await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' }))
  const r = await convertDocxToMarkdown(f)
  assert(r.ok && r.content.includes('P1'), `textbox fixture body paragraph kept got ${JSON.stringify(r.content)}`)
  assert(!r.content.includes('P1TEXTBOX-BODY'), 'textbox text is not glued onto the host paragraph')
  assert(r.content.includes('> 文本框：TEXTBOX-BODY'), `textbox body emitted as its own paragraph got ${JSON.stringify(r.content)}`)
  assert(r.content.includes('[脚注 2] NOTE-TEXT'), `footnote text emitted got ${JSON.stringify(r.content)}`)
  assert(!r.content.includes('sep'), 'separator footnote (id < 1) skipped')
}

console.log('convertToMd.selfcheck PASS')

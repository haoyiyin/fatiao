/**
 * Run: cd /c/Users/example/fatiao-preview-fix/apps/desktop && node src/main/artifact/renderDoc.selfcheck.mjs
 */
import { createRequire } from 'module'
const require = createRequire(import.meta.url)
const { createJiti } = require('jiti')
import { dirname, resolve } from 'path'
import { fileURLToPath } from 'url'
import { readFileSync } from 'fs'

const here = dirname(fileURLToPath(import.meta.url))
const jiti = createJiti(here)
// 直接跑 packages/shared 的源文件：worktree 的 node_modules 里 @fatiao/shared 是指向主树的软链，
// 走包名会测到主树那份而不是本工作树的实现。
const { renderDoc, renderDocBlock } = await jiti.import('../../../../../packages/shared/src/office/renderDoc.ts')

// (retired) guard block for editor files that no longer exist
// Guard: renderDoc.ts must be thin re-export, not re-implementation
{
  const p = resolve(here, './renderDoc.ts')
  const src = readFileSync(p, 'utf8')
  const isReexport = /export\s*\{[^}]*renderDoc[^}]*\}\s*from\s*['"]@fatiao\/shared['"]/.test(src)
  assert(isReexport, 'guard renderDoc.ts re-exports from @fatiao/shared')
  const hasImpl = /function\s+esc\s*\(/.test(src) || /function\s+renderRuns\s*\(/.test(src)
  assert(!hasImpl, 'guard renderDoc.ts does not re-implement esc/renderRuns')
}

function assert(cond, label) {
  if (!cond) { console.error('FAIL:', label); process.exit(1) }
  console.log('PASS:', label)
}
function countTag(html, tag) {
  const re = new RegExp('<' + tag + '(?:\\s|>|/)', 'gi')
  return (html.match(re) || []).length
}

// 1 paragraph
{
  const m = { version: 1, blocks: [{ kind: 'paragraph', runs: [{ text: 'hello world' }] }] }
  const html = renderDoc(m)
  assert(html.includes('<p'), '1 paragraph has <p>')
  assert(html.includes('hello world'), '1 paragraph text correct')
}

// 2 heading levels
{
  const m1 = { version: 1, blocks: [{ kind: 'heading', level: 1, runs: [{ text: 't1' }] }] }
  assert(renderDoc(m1).includes('<h1'), '2 h1 for level 1')
  const m2 = { version: 1, blocks: [{ kind: 'heading', level: 2, runs: [{ text: 't2' }] }] }
  assert(renderDoc(m2).includes('<h2'), '2 h2 for level 2')
  const m3 = { version: 1, blocks: [{ kind: 'heading', level: 3, runs: [{ text: 't3' }] }] }
  assert(renderDoc(m3).includes('<h3'), '2 h3 for level 3')
}

// 3 list merge: 3 unordered -> one ul with 3 li
{
  const m = {
    version: 1,
    blocks: [
      { kind: 'listItem', ordered: false, level: 0, runs: [{ text: 'a' }] },
      { kind: 'listItem', ordered: false, level: 0, runs: [{ text: 'b' }] },
      { kind: 'listItem', ordered: false, level: 0, runs: [{ text: 'c' }] },
    ],
  }
  const html = renderDoc(m)
  assert(countTag(html, 'ul') === 1, `3 one ul got ${countTag(html, 'ul')}`)
  assert(countTag(html, 'li') === 3, `3 three li got ${countTag(html, 'li')}`)
  // ordered true -> ol
  const m2 = {
    version: 1,
    blocks: [
      { kind: 'listItem', ordered: true, level: 0, runs: [{ text: 'x' }] },
      { kind: 'listItem', ordered: true, level: 0, runs: [{ text: 'y' }] },
    ],
  }
  const html2 = renderDoc(m2)
  assert(countTag(html2, 'ol') === 1, `3 one ol got ${countTag(html2, 'ol')}`)
  assert(countTag(html2, 'li') === 2, `3 ordered two li got ${countTag(html2, 'li')}`)
  // mixed ordered switch should split
  const m3 = {
    version: 1,
    blocks: [
      { kind: 'listItem', ordered: false, level: 0, runs: [{ text: 'u1' }] },
      { kind: 'listItem', ordered: true, level: 0, runs: [{ text: 'o1' }] },
    ],
  }
  const html3 = renderDoc(m3)
  assert(countTag(html3, 'ul') === 1 && countTag(html3, 'ol') === 1, '3 mixed ordered splits ul/ol')
}

// 4 table 2x2
{
  const m = {
    version: 1,
    blocks: [{
      kind: 'table',
      rows: [
        [[{ text: 'a1' }], [{ text: 'b1' }]],
        [[{ text: 'a2' }], [{ text: 'b2' }]],
      ],
    }],
  }
  const html = renderDoc(m)
  assert(html.includes('<table'), '4 has <table>')
  assert(countTag(html, 'tr') === 2, `4 2 tr got ${countTag(html, 'tr')}`)
  assert(countTag(html, 'td') === 4, `4 4 td got ${countTag(html, 'td')}`)
  assert(html.includes('a1') && html.includes('b2'), '4 table text correct')
}

// 5 rich text bold+italic
{
  const m = { version: 1, blocks: [{ kind: 'paragraph', runs: [{ text: 'x', bold: true, italic: true }] }] }
  const html = renderDoc(m)
  assert(html.includes('<strong>'), '5 has <strong>')
  assert(html.includes('<em>'), '5 has <em>')
  assert(html.includes('x'), '5 contains text x')
}

// 6 escape
{
  const m = { version: 1, blocks: [{ kind: 'paragraph', runs: [{ text: '<script>alert(1)</script> & "hi"' }] }] }
  const html = renderDoc(m)
  assert(!html.includes('<script'), '6 no <script')
  assert(html.includes('&lt;script&gt;'), '6 has &lt;script&gt;')
  assert(html.includes('&amp;'), '6 has &amp;')
  assert(html.includes('&quot;'), '6 has &quot;')
}

// 7 empty model
{
  assert(renderDoc({ version: 1, blocks: [] }) === '', '7 empty blocks -> empty string')
  assert(renderDoc(null) === '', '7 null -> empty string no throw')
}

// 8 data-bp-block and container class
{
  const m = { version: 1, blocks: [{ kind: 'paragraph', runs: [{ text: 'hi' }] }] }
  const html = renderDoc(m)
  assert(html.includes('data-bp-block="0"'), '8 has data-bp-block="0"')
  assert(html.includes('class="bp-doc"'), '8 has class bp-doc')
}

// 9 robustness: dirty heading level 99, empty runs
{
  let threw = false
  let html = ''
  try {
    const m = {
      version: 1,
      blocks: [
        { kind: 'heading', level: 99, runs: [{ text: 'dirty' }] },
        { kind: 'paragraph', runs: [] },
      ],
    }
    html = renderDoc(m)
  } catch { threw = true }
  assert(!threw, '9 dirty data does not throw')
  assert(typeof html === 'string' && html.length > 0, '9 dirty data produces safe HTML')
  assert(!html.includes('<script'), '9 dirty html safe')
}

// 10 no <html>/<head> wrapper
{
  const m = { version: 1, blocks: [{ kind: 'paragraph', runs: [{ text: 'x' }] }] }
  const html = renderDoc(m).toLowerCase()
  assert(!html.includes('<html'), '10 no <html>')
  assert(!html.includes('<head'), '10 no <head>')
}

// extra: renderDocBlock exported
{
  assert(typeof renderDocBlock === 'function', 'extra renderDocBlock exported')
}

// 11 CJK fallback chain (option a) + no fontFamily + quote escaping
{
  // Calibri run must emit fallback chain
  const m = { version: 1, blocks: [{ kind: 'paragraph', runs: [{ text: 'hi', fontFamily: 'Calibri' }] }] }
  const html = renderDoc(m)
  // extract style="..."
  const sm = html.match(/style="([^"]*)"/)
  assert(sm, '11 has style attr for Calibri run')
  const style = sm[1]
  // decode &quot; for inspection (renderDoc escapes quotes)
  const decoded = style.replace(/&quot;/g, '"')
  assert(decoded.includes('Calibri'), '11 Calibri present')
  // at least two CJK families
  const cjkFamilies = ['Microsoft YaHei', 'PingFang SC', 'Noto Sans SC']
  let cjkCount = 0
  for (const f of cjkFamilies) if (decoded.includes(f)) cjkCount++
  assert(cjkCount >= 2, `11 at least 2 CJK families got ${cjkCount} in ${decoded}`)
  // ends with generic family
  assert(/sans-serif\s*$/.test(decoded), `11 ends with sans-serif got ${decoded}`)
  // Calibri quoted and first
  assert(decoded.indexOf('Calibri') < decoded.indexOf('Microsoft YaHei'), '11 Calibri before CJK fallback')
  assert(decoded.includes('"Calibri"'), '11 Calibri quoted')
  // no fontFamily -> no font-family
  const m2 = { version: 1, blocks: [{ kind: 'paragraph', runs: [{ text: 'plain' }] }] }
  const html2 = renderDoc(m2)
  assert(!html2.includes('font-family'), '11 no fontFamily emits no font-family')
  // bold without fontFamily also no font-family
  const m2b = { version: 1, blocks: [{ kind: 'paragraph', runs: [{ text: 'b', bold: true }] }] }
  assert(!renderDoc(m2b).includes('font-family'), '11 bold without fontFamily still no font-family')
  // quote escaping
  const m3 = { version: 1, blocks: [{ kind: 'paragraph', runs: [{ text: 'x', fontFamily: 'Foo"Bar' }] }] }
  const html3 = renderDoc(m3)
  // raw HTML must not contain unescaped Foo"Bar inside style breaking attribute: the style attr value is quoted with " so an unescaped " would break it
  // esc() encodes " as &quot;, cssQuote encodes inner " as \" then esc -> \&quot;
  assert(html3.includes('Foo\\&quot;Bar'), `11 quote escaped got ${html3}`)
  // also not produce broken CSS like font-family:Foo"Bar
  assert(!html3.includes('font-family:Foo"Bar'), '11 no broken CSS')
  // backslash handling sanity
  const m4 = { version: 1, blocks: [{ kind: 'paragraph', runs: [{ text: 'x', fontFamily: 'A\\B' }] }] }
  const html4 = renderDoc(m4)
  assert(html4.includes('A\\\\B') || html4.includes('A\\B'), '11 backslash preserved')
}

// 12 declared non-latin slots + the shared fallback table (P0-A2/A3)
{
  // latin + ea + cs are emitted in script order and the table supplies the Latin substitute
  const m = { version: 1, blocks: [{ kind: 'paragraph', runs: [{ text: 'x', fontFamily: 'Calibri', fontFamilyEa: 'SimSun', fontFamilyCs: 'Arial' }] }] }
  const html = renderDoc(m)
  const iCal = html.indexOf('Calibri')
  const iSun = html.indexOf('SimSun')
  const iArial = html.indexOf('Arial')
  const iYahei = html.indexOf('Microsoft YaHei')
  assert(iCal >= 0 && iSun > iCal && iArial > iSun && iYahei > iArial, `12 latin→ea→cs→CJK ordering got ${html}`)
  assert(html.includes('&quot;Calibri&quot;, &quot;Carlito&quot;'), `12 Calibri gets the shared Carlito substitute got ${html}`)
  // an ea-only run still produces a stack (previously it produced none)
  const m2 = { version: 1, blocks: [{ kind: 'paragraph', runs: [{ text: 'x', fontFamilyEa: 'Microsoft YaHei' }] }] }
  const html2 = renderDoc(m2)
  assert(html2.includes('font-family:') && html2.includes('Microsoft YaHei'), '12 eastAsia-only run emits a font stack')
  // a run with no declared family keeps emitting no font-family (unchanged)
  const m3 = { version: 1, blocks: [{ kind: 'paragraph', runs: [{ text: 'plain', bold: true, color: '#FF0000' }] }] }
  assert(!renderDoc(m3).includes('font-family'), '12 no declared family still emits no font-family')
  // unknown family reproduces the historical stack exactly (declared + shared CJK chain + generic)
  const m4 = { version: 1, blocks: [{ kind: 'paragraph', runs: [{ text: 'x', fontFamily: 'Totally Unknown' }] }] }
  assert(renderDoc(m4).includes('&quot;Totally Unknown&quot;, &quot;Microsoft YaHei&quot;, &quot;PingFang SC&quot;, &quot;Noto Sans SC&quot;, sans-serif'), `12 unknown family keeps the historical stack got ${renderDoc(m4)}`)
}

// 13 highlight → background, vertAlign → sub/sup (span/u/strong/em nesting kept)
{
  const m = { version: 1, blocks: [{ kind: 'paragraph', runs: [
    { text: 'hi', highlight: '#FFFF00' },
    { text: ' up', vertAlign: 'sup' },
    { text: ' down', vertAlign: 'sub' },
  ] }] }
  const html = renderDoc(m)
  assert(html.includes('background:#FFFF00'), `13 highlight rendered as background got ${html}`)
  assert(html.includes('<sup>') && html.includes('<sub>'), `13 vertAlign rendered as sub/sup got ${html}`)
  const m2 = { version: 1, blocks: [{ kind: 'paragraph', runs: [{ text: 'x', bold: true, underline: true, vertAlign: 'sup' }] }] }
  const h2 = renderDoc(m2)
  assert(h2.includes('<strong><u><sup>x</sup></u></strong>'), `13 sub/sup nested inside strong/u got ${h2}`)
}

console.log('renderDoc.selfcheck: all passed')

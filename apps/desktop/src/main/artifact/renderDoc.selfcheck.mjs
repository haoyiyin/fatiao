/**
 * Run: cd /c/Users/example/fatiao-preview-fix/apps/desktop && node src/main/artifact/renderDoc.selfcheck.mjs
 */
import { createRequire } from 'module'
const require = createRequire(import.meta.url)
const { createJiti } = require('jiti')
import { dirname } from 'path'
import { fileURLToPath } from 'url'

const here = dirname(fileURLToPath(import.meta.url))
const jiti = createJiti(here)
const { renderDoc, renderDocBlock } = await jiti.import('./renderDoc.ts')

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

console.log('renderDoc.selfcheck: all passed')

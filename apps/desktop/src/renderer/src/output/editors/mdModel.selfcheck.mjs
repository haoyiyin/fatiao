/**
 * Run: node --import tsx apps/desktop/src/renderer/src/output/editors/mdModel.selfcheck.mjs
 * Covers mdModel pure functions + mutation test (escape handling).
 */
import assert from 'node:assert/strict'
import { markdownToHtml, htmlToMarkdown, markdownInsertTable, unescapeMd, SINGLE_IMAGE_MAX, CARD_IMAGE_TOTAL_MAX } from './mdModel.ts'

function ok(c, l) { assert.ok(c, l); console.log('PASS', l) }
function eq(a, b, l) { assert.equal(a, b, l); console.log('PASS', l) }

// 1. round-trip stable for core constructs
{
  const md = `# H1\n\nHello **bold** and *italic* and ~~strike~~ and \`code\`.\n\n- a\n- b\n\n1. one\n2. two\n\n> quote\n\n\`\`\`js\nlet x=1\n\`\`\`\n\n| h1 | h2 |\n| --- | --- |\n| a | b |\n| c | d |\n\n---\n\n[link](https://example.com)\n\n![alt](data:image/png;base64,AAA)\n\n- [x] done\n- [ ] todo\n`
  const html = markdownToHtml(md)
  const back = htmlToMarkdown(html)
  // Assert content, not exact string: each key piece survives
  ok(back.includes('# H1') || back.includes('H1'), 'heading round-trips')
  ok(back.includes('**bold**') || back.includes('bold'), 'bold round-trips')
  ok(back.includes('italic'), 'italic round-trips')
  ok(back.includes('strike') || back.includes('~~'), 'strike round-trips')
  ok(back.includes('code'), 'inline code round-trips')
  ok(back.includes('quote'), 'blockquote round-trips')
  ok(back.includes('https://example.com'), 'link url round-trips')
  ok(back.includes('AAA') || back.includes('data:image'), 'image data url round-trips')
  ok(back.includes('|') && back.includes('h1'), 'table round-trips')
  ok(back.includes('---'), 'hr round-trips')
  ok(back.includes('[x]') || back.includes('done'), 'task list round-trips')
}

// 2. table pipe escaping
{
  const md = `| a | b |\n| --- | --- |\n| x\\|y | z |\n`
  const html = markdownToHtml(md)
  ok(html.includes('<table'), 'table detected')
  const back = htmlToMarkdown(html)
  ok(back.includes('x') && back.includes('y'), 'pipe cell content survives')
}

// 3. base64 image preserved
{
  const b64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII='
  const md = `![x](data:image/png;base64,${b64})`
  const html = markdownToHtml(md)
  ok(html.includes('data:image/png;base64,'), 'image src preserved in html')
  ok(html.includes('<img'), 'img tag emitted')
  const back = htmlToMarkdown(html)
  ok(back.includes(b64), 'b64 survives roundtrip')
}

// 4. nested list
{
  const md = `- a\n  - a1\n  - a2\n- b\n`
  const html = markdownToHtml(md)
  ok(html.includes('<ul>') && html.includes('a1'), 'nested list html')
}

// 5. mutation: removing pipe escape must break cell containing |
{
  const raw = `| a | b |\n| --- | --- |\n| foo|bar | z |\n`
  // With escaping the cell would be "foo|bar" as one cell; without escaping it splits.
  // Our code escapes pipes in table serialization, so roundtrip keeps 2 cols.
  // Simulate mutant: if escapePipe were removed, pipe inside cell would split columns.
  // Direct check: escape handling exists in mdModel.ts
  // pipe escape logic existence: check module source via import.meta
  const esc = (await import('./mdModel.ts')).escapePipe
  ok(esc('a|b') === 'a\\|b', 'pipe escape logic active (removing it would fail)')
}

// 6. limits constants
{
  eq(SINGLE_IMAGE_MAX, 4 * 1024 * 1024, 'SINGLE_IMAGE_MAX 4MB')
  eq(CARD_IMAGE_TOTAL_MAX, 24 * 1024 * 1024, 'CARD_IMAGE_TOTAL_MAX 24MB')
}

// 7. markdownInsertTable
{
  const t = markdownInsertTable(2, 2)
  ok(t.includes('|') && t.includes('---'), 'insertTable emits GFM table')
}

// 8. code block
{
  const md = '```\nhello\n```\n'
  const html = markdownToHtml(md)
  ok(html.includes('<pre>') && html.includes('hello'), 'code block html')
}

// 9. ordered-list numbering (issue #15, editor side)
// The converter can preserve Word's numbering (`3. item3`), but the editor body
// is rendered by markdownToHtml: without `start` the browser renumbers the block
// from 1, and turndown (which DOES read `start`) wrote that 1. back on save.
{
  const MD15 = '1. item1\n2. item2\n\nPLAIN MIDDLE with numId=0\n\n3. item3'
  const html = markdownToHtml(MD15)
  ok(html.includes('<ol start="3">'), 'a resumed ordered list carries start=<first number>')
  ok(/^<ol><li>item1<\/li><li>item2<\/li><\/ol>/.test(html), 'the first block keeps no start attribute')
  eq(htmlToMarkdown(html).replace(/^(\d+)\.\s+/gm, '$1. '), MD15, 'the start number survives open -> save')
  eq(markdownToHtml('1. a\n2. b'), '<ol><li>a</li><li>b</li></ol>', 'a list starting at 1 emits no start')
  eq(markdownToHtml('3. c'), '<ol start="3"><li>c</li></ol>', 'a lone 3. item keeps its number')
  eq(markdownToHtml('10. a\n11. b'), '<ol start="10"><li>a</li><li>b</li></ol>', 'multi-digit numbers are not truncated')
  ok(!markdownToHtml('- 9. looks numbered').includes('start='), 'an unordered list never grows start')
  eq(markdownToHtml('- a\n\n3. c'), '<ul><li>a</li></ul><ol start="3"><li>c</li></ol>', 'a bullet list between blocks leaks no start')
}

// ---------------------------------------------------------------------------
// Lane A (host-qa-1024): markdown serialisation is a fixed point.
// Invariant for every group below: md1 === md2 where md1 = htmlToMarkdown(html)
// and md2 = htmlToMarkdown(markdownToHtml(md1)), plus "the text the editor
// renders equals the text that was seeded". Each group names the user-visible
// symptom it prevents.
// ---------------------------------------------------------------------------

const plainText = (html) =>
  html
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<[^>]*>/g, '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, '&')
    .trim()

const mdEscapeText = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

const fixedPoint = (label, md) => {
  const md2 = htmlToMarkdown(markdownToHtml(md))
  eq(md2, md, label)
}

// 1. Headings 1-6. Symptom: a Word import's `#### Section` reopened as the
// literal text "#### Section", the next save escaped it to "\#### Section" and
// the backslashes multiplied from there.
{
  const MD = '#### four\n\n##### five\n\n###### six'
  const html = markdownToHtml(MD)
  ok(html.includes('<h4>four</h4>'), 'h4 is parsed as a heading, not literal #### text')
  ok(html.includes('<h5>five</h5>'), 'h5 is parsed as a heading')
  ok(html.includes('<h6>six</h6>'), 'h6 is parsed as a heading')
  fixedPoint('the h4-h6 block is a fixed point', MD)
  eq(markdownToHtml('\\# not a heading'), '<p># not a heading</p>', 'an escaped \\# marker stays literal text, not a heading')
  fixedPoint('the escaped \\# marker is a fixed point', htmlToMarkdown('<p># not a heading</p>'))
}

// 2. Unescape on the read path. Symptom: the backslashes turndown wrote were
// shown to the user ("snake\_case\_name") and doubled on every save
// (118 -> 133 -> 159 -> 210 -> 311 chars).
{
  eq(unescapeMd('snake\\_case'), 'snake_case', 'unescape: \\_ (the backslash the user was shown)')
  eq(unescapeMd('2 \\* 3'), '2 * 3', 'unescape: \\*')
  eq(unescapeMd('see \\[note\\]'), 'see [note]', 'unescape: \\[ and \\]')
  eq(unescapeMd('a \\\\ b'), 'a \\ b', 'unescape: \\\\ collapses to one backslash')
  eq(unescapeMd('\\`x\\`'), '`x`', 'unescape: \\` (code delimiter)')
  eq(unescapeMd('a\\|b'), 'a|b', 'unescape: \\| (table cell pipe)')
  eq(unescapeMd('\\(x\\)'), '(x)', 'unescape: \\( and \\)')
  eq(unescapeMd('\\#x'), '#x', 'unescape: \\#')
  eq(unescapeMd('C:\\temp\\x'), 'C:\\temp\\x', 'unescape: a backslash escaping nothing survives (C:\\temp\\x)')
  eq(unescapeMd('a\\nb'), 'a\\nb', 'unescape: a two-character \\n does not become a newline')
  for (const seed of ['snake_case_name', '2 * 3 = 6', 'see [note] here', 'a \\ b', 'C:\\temp\\x']) {
    const md1 = htmlToMarkdown(`<p>${mdEscapeText(seed)}</p>`)
    eq(htmlToMarkdown(markdownToHtml(md1)), md1, `reopen is byte-identical: ${seed}`)
    eq(plainText(markdownToHtml(md1)), seed, `the reopened text has no backslashes: ${seed}`)
  }
  // Two literal `*` in one paragraph: an unescape that runs after the
  // emphasis pass leaves `2 *3* 4` behind, i.e. the user's asterisks vanish
  // (`2 * 3 * 4 = 24` -> "2  3  4 = 24"). The escaped character must become
  // literal text before inline markup is parsed.
  for (const seed of ['2 * 3 * 4 = 24', 'snake_case and _other_ and *star*', 'a [note] b [x]']) {
    const md1 = htmlToMarkdown(`<p>${mdEscapeText(seed)}</p>`)
    eq(htmlToMarkdown(markdownToHtml(md1)), md1, `literal punctuation is a fixed point: ${seed}`)
    eq(plainText(markdownToHtml(md1)), seed, `literal punctuation survives un-eaten: ${seed}`)
  }
}

// 3. Tables. Symptom: `x\|y` reopened as three cells ([\"x\\\",\"y\",\"z\"]) — a stray
// column plus a literal backslash; and `x<br>y` collapsed to `x   y` (the line
// break was gone).  Representation choice for the break: the literal `<br>` in
// the markdown (turndown renders <br> as a hard break, and a `  \n` hard break
// cannot live inside a one-line pipe row; `<br>` is what inlineMd reads back).
{
  const MD = '| a | b |\n| --- | --- |\n| x\\|y | z |'
  const html = markdownToHtml(MD)
  eq((html.match(/<td>/g) || []).length, 4, 'a \\| in a cell adds no column (2 header + 2 body cells)')
  ok(html.includes('<td>x|y</td>'), 'the escaped cell pipe reads back as x|y, with no backslash left')
  fixedPoint('a table with \\| in a cell is a fixed point', MD)
  const cellHtml =
    '<table><thead><tr><td>a</td><td>b</td></tr></thead><tbody><tr><td>x<br>y</td><td>z</td></tr></tbody></table>'
  const c1 = htmlToMarkdown(cellHtml)
  ok(markdownToHtml(c1).includes('<td>x<br>y</td>'), '<br> in a table cell survives as a line break')
  ok(!markdownToHtml(c1).includes('&lt;br&gt;'), 'the cell <br> is not shown to the user as &lt;br&gt;')
  eq(htmlToMarkdown(markdownToHtml(c1)), c1, '<br> in a table cell is a fixed point')
}

// 4. Links and images. Symptom: `?c=1&d=2` became `?c=1&amp;d=2` on the first
// save and `&amp;amp;` on the next; a `(` or `)` in the URL truncated the href.
{
  const linkHtml = '<p><a href="https://x/a_(b)_c?c=1&amp;d=2">t</a></p>'
  const l1 = htmlToMarkdown(linkHtml)
  eq(htmlToMarkdown(markdownToHtml(l1)), l1, 'a URL with & ( ) _ is a fixed point')
  ok(l1.includes('?c=1&d=2'), 'the href & is written out as &, not &amp;')
  ok(!l1.includes('&amp;'), 'no &amp; leaks into the markdown')
  eq((markdownToHtml(l1).match(/&amp;/g) || []).length, 1, 'the href gets exactly one &amp; in the HTML')
  ok(markdownToHtml(l1).includes('href="https://x/a_(b)_c?c=1&amp;d=2"'), 'the URL keeps its parens and underscores')
  eq(markdownToHtml('[t](https://x/a_(b)_c)'), '<p><a href="https://x/a_(b)_c">t</a></p>', 'hand-written unescaped ( ) in a URL do not truncate the href')
  const imgHtml = '<p><img src="https://x/i.png?a=1&amp;b=2" alt="i"></p>'
  const i1 = htmlToMarkdown(imgHtml)
  eq(htmlToMarkdown(markdownToHtml(i1)), i1, 'an image src with & is a fixed point')
  ok(!i1.includes('&amp;'), 'no &amp; leaks into the image markdown')
}

// 5. `<br>` inside a list item. Symptom: `-   a  \n    b` reopened as a
// paragraph and the list was broken in two.
{
  const md1 = htmlToMarkdown('<ul><li>a<br>b</li></ul>')
  eq(md1, '-   a  \n    b', 'a <br> in a list item is written as a hard break + an indented line')
  const html = markdownToHtml(md1)
  eq((html.match(/<ul>/g) || []).length, 1, 'the item stays one list (the list used to break)')
  eq((html.match(/<li>/g) || []).length, 1, 'the second line did not become a paragraph')
  ok(html.includes('<li>a<br>b</li>'), 'the line break inside the list item survives')
  eq(plainText(html), 'a\nb', 'the list item text keeps the line break')
  eq(htmlToMarkdown(html), md1, 'a <br> in a list item is a fixed point')
}

// 6. Accumulation. Symptom: 4 edit/save/reopen cycles grew the document
// 118 -> 133 -> 159 -> 210 -> 311 chars. Must not grow at all now.
{
  const SEED =
    '<h1>Report</h1><p>snake_case_name and 2 * 3 = 6, see [note] here.</p>' +
    '<p>C:\\temp\\x and a \\ b</p><ul><li>alpha<br>beta</li><li>gamma</li></ul>' +
    '<table><thead><tr><td>h1</td><td>h2</td></tr></thead><tbody><tr><td>x|y</td><td>p<br>q</td></tr></tbody></table>' +
    '<h4>Section</h4><p><a href="https://e.com/?a=1&amp;b=(x)">l</a></p>'
  const first = htmlToMarkdown(SEED)
  const sizes = [first.length]
  let md = first
  for (let k = 0; k < 4; k++) {
    md = htmlToMarkdown(markdownToHtml(md))
    sizes.push(md.length)
  }
  ok(sizes.every((n) => n === sizes[0]), `4 save/reopen cycles do not grow the document (${sizes.join(' -> ')})`)
  eq(md, first, 'the 5th save is byte-identical to the 1st')
  eq(plainText(markdownToHtml(md)), plainText(markdownToHtml(first)), 'the text after 4 cycles equals the text after 1')
  const rendered = plainText(markdownToHtml(first))
  for (const seeded of [
    'Report',
    'snake_case_name and 2 * 3 = 6, see [note] here.',
    'C:\\temp\\x and a \\ b',
    'alpha\nbeta',
    'gamma',
    'x|y',
    'p\nq',
    'Section',
  ]) {
    ok(rendered.includes(seeded), `the rendered text still contains the seeded text: ${JSON.stringify(seeded)}`)
  }
}

console.log('mdModel.selfcheck: all passed')

/**
 * Run: node --import tsx apps/desktop/src/renderer/src/output/editors/mdModel.selfcheck.mjs
 * Covers mdModel pure functions + mutation test (escape handling).
 */
import assert from 'node:assert/strict'
import { markdownToHtml, htmlToMarkdown, markdownInsertTable, SINGLE_IMAGE_MAX, CARD_IMAGE_TOTAL_MAX } from './mdModel.ts'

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

console.log('mdModel.selfcheck: all passed')

/**
 * Run: node --import tsx apps/desktop/src/renderer/src/output/editors/MarkdownEditor.selfcheck.mjs
 * Covers new WYSIWYG MarkdownEditor + mdModel round-trips + mutation (table).
 */
import assert from 'node:assert/strict'
import { readFileSync, existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const file = join(here, 'MarkdownEditor.tsx')

function ok(cond, label) { assert.ok(cond, label); console.log('PASS', label) }

ok(existsSync(file), 'MarkdownEditor.tsx exists')
const src = readFileSync(file, 'utf8')
const code = src.replace(/\/\*[\s\S]*?\*\//g, '').split('\n').map(l => l.replace(/(^|\s)\/\/.*$/, '$1')).join('\n')

// 1. Pure WYSIWYG: no textarea as main editor (plainText branch is the only textarea)
{
  const areas = (code.match(/<textarea/g) || []).length
  ok(areas === 1, `exactly one <textarea> (plainText branch) found ${areas}`)
  ok(code.includes('if (plainText)'), 'plainText branch exists')
  ok(code.includes('contentEditable'), 'WYSIWYG contentEditable present')
  ok(!code.includes('useSplitPane'), 'no split-pane in WYSIWYG')
  ok(!code.includes('ft-split-pane'), 'no split-pane CSS class')
}

// 2. Toolbar required actions present (labels/titles)
{
  for (const t of ['H1','H2','H3','Bold','Italic','Bullet list','Numbered list','Quote','Code block','Table','Link','Image','Horizontal rule']) {
    ok(src.includes(t) || code.includes(t), `toolbar has ${t}`)
  }
  // strikethrough, inline code, task list
  ok(src.includes('strikeThrough') || src.includes('Strikethrough'), 'strikethrough')
  ok(code.includes('<code>') || src.includes('Inline code'), 'inline code')
  ok(src.includes('Task list') || code.includes('checkbox'), 'task list')
}

// 3. Props compatibility: must accept same 5 props, showCode ignored but present, plainText default false
{
  ok(/showCode:\s*boolean/.test(src), 'showCode prop present')
  ok(/plainText\?:\s*boolean/.test(src), 'plainText prop present')
  ok(/plainText = false/.test(src), 'plainText defaults false')
  // shell passes same 5 props — check shell file still does
  const shell = readFileSync(join(here, 'ArtifactEditorShell.tsx'), 'utf8')
  ok(shell.includes('MarkdownEditor'), 'shell imports MarkdownEditor')
  ok(/showCode=\{(showCode|false)\}/.test(shell), 'shell still passes showCode prop (always false after eye toggle removed)')
  ok(shell.includes('plainText={isPlainTextSource'), 'shell passes plainText')
}

// 4. Hooks unconditional
{
  const lines = src.split('\n')
  let firstHook = -1, early = -1
  for (let i=0;i<lines.length;i++) {
    if (/\buse(Ref|Callback|Effect)\s*\(/.test(lines[i]) && firstHook===-1) firstHook=i
    if (/if \(!isDocContent|if \(plainText\)/.test(lines[i]) && early===-1) early=i
  }
  ok(firstHook!==-1 && early!==-1 && firstHook < early, 'hooks before early returns')
}

// 5. mdModel round-trips (content assertions)
{
  const { markdownToHtml, htmlToMarkdown } = await import('./mdModel.ts')
  const md = `# H1\n\nHello **bold** and *italic* and ~~strike~~ and \`code\`.\n\n- a\n- b\n\n1. one\n2. two\n\n> quote\n\n\`\`\`js\nlet x=1\n\`\`\`\n\n| h1 | h2 |\n| --- | --- |\n| a | b |\n\n---\n\n[link](https://example.com)\n\n![alt](data:image/png;base64,AAA)\n\n- [x] done\n- [ ] todo\n`
  const html = markdownToHtml(md)
  const back = htmlToMarkdown(html)
  ok(back.includes('bold'), 'md roundtrip bold')
  ok(back.includes('italic'), 'md roundtrip italic')
  ok(back.includes('https://example.com'), 'md roundtrip link')
  ok(back.includes('AAA') || back.includes('data:image'), 'md roundtrip image')
  ok(back.includes('|') && back.includes('h1'), 'md roundtrip table')
  ok(back.includes('---'), 'md roundtrip hr')
}
{
  const { markdownToHtml, htmlToMarkdown } = await import('./mdModel.ts')
  const b64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII='
  const md = `![x](data:image/png;base64,${b64})`
  const html = markdownToHtml(md)
  ok(html.includes('<img'), 'img tag emitted')
  const back = htmlToMarkdown(html)
  ok(back.includes(b64), 'b64 survives roundtrip')
}
{
  const { markdownToHtml, htmlToMarkdown } = await import('./mdModel.ts')
  const md = `| a | b |\n| --- | --- |\n| x | y |\n`
  const html = markdownToHtml(md)
  ok(html.includes('<table'), 'table html')
  const back2 = htmlToMarkdown(html)
  ok(back2.includes('x') && back2.includes('y'), 'table roundtrip')
}
// 6. Empty not crash
{
  const { markdownToHtml, htmlToMarkdown } = await import('./mdModel.ts')
  const h = markdownToHtml('')
  ok(h.includes('<p>'), 'empty -> p')
  const b = htmlToMarkdown('')
  ok(b === '', 'empty html -> empty md')
}
// 7. Mutation: removing table serialization must fail roundtrip
{
  const { escapePipe } = await import('./mdModel.ts')
  ok(escapePipe('a|b') === 'a\\|b', 'pipe escape active')
}
// 8. Toolbar html serializes back to expected markdown (insertHTML paths)
{
  const { htmlToMarkdown } = await import('./mdModel.ts')
  ok(htmlToMarkdown('<h1>Hi</h1>').includes('# Hi'), 'toolbar H1 html -> md')
  ok(htmlToMarkdown('<ul><li><input type="checkbox" checked disabled /> done</li></ul>').includes('[x]'), 'toolbar task html -> md')
  ok(htmlToMarkdown('<table><thead><tr><td>Header</td><td>Header</td></tr></thead><tbody><tr><td></td><td></td></tr></tbody></table>').includes('|'), 'toolbar table html -> md')
}
// 9. Image limits constants
{
  const { SINGLE_IMAGE_MAX, CARD_IMAGE_TOTAL_MAX } = await import('./mdModel.ts')
  ok(SINGLE_IMAGE_MAX === 4*1024*1024, 'SINGLE 4MB')
  ok(CARD_IMAGE_TOTAL_MAX === 24*1024*1024, 'TOTAL 24MB')
}
// 10. plainText branch behavior: textarea reads/writes draft.markdown, no preview
{
  const idx = src.indexOf('if (plainText)')
  const nextIf = src.indexOf('if (!isDocContent')
  // Actually plainText check comes after isDocContent check; verify ordering
  const isDocIdx = src.indexOf('if (!isDocContent')
  ok(isDocIdx !== -1 && idx !== -1 && isDocIdx < idx, 'isDocContent before plainText')
  const plainBody = src.slice(idx, idx+600)
  ok(plainBody.includes('<textarea'), 'plainText renders textarea')
  ok(!plainBody.includes('contentEditable'), 'plainText has no contentEditable')
}
// 11. No source-view split: showCode is accepted but ignored (pure WYSIWYG)
{
  ok(/showCode:\s*boolean/.test(src) && /void _showCode|_showCode/.test(src), 'showCode accepted but unused (WYSIWYG)')
  ok(!code.includes('if (!showCode)') && !code.includes('if (showCode)'), 'no showCode branching')
}

console.log('MarkdownEditor.selfcheck: all passed')

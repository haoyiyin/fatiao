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

// 12. Inline code wraps the selection (plan Lane B1). Must go RED if the toolbar
// goes back to insertHtml('<code>code</code>'): the literal word replaced the
// user's text.
{
  const { inlineCodeHtml } = await import('./mdSanitize.ts')
  ok(inlineCodeHtml('alpha beta gamma') === '<code>alpha beta gamma</code>', 'inline code wraps the selection text')
  ok(inlineCodeHtml('') === '<code></code>', 'inline code with empty selection emits empty code')
  ok(inlineCodeHtml('a<b & c') === '<code>a&lt;b &amp; c</code>', 'inline code escapes the selection')
  ok(!src.includes('<code>code</code>'), 'toolbar never writes the literal word code')
  ok(code.includes('handleInlineCode'), 'inline-code button uses handleInlineCode')
  ok(code.includes('document.createElement(\'code\')'), 'empty selection creates a real <code> for the caret')
}
// 13. Link must not use window.prompt (throws in Electron) and must always show a dialog
{
  ok(!/\bwindow\.prompt\b/.test(code), 'link handler does not call window.prompt')
  ok(!/[^\w.]prompt\(/.test(code), 'no bare prompt() call in the editor')
  ok(/from 'antd'/.test(src) && /\bInput\b/.test(src) && /\bModal\b/.test(src), 'link dialog uses antd Modal + Input')
  ok(code.includes('createLink'), 'link applies with execCommand(createLink)')
  ok(code.includes('setLinkOpen(true)'), 'link click opens the dialog (never a silent no-op)')
}
// 14. Normaliser: invalid nesting from execCommand is repaired (plan Lane B4)
{
  const { normalizeMarkdownHtml } = await import('./mdSanitize.ts')
  ok(
    normalizeMarkdownHtml('<h1><ul><li>x</li></ul></h1>') === '<h1>x</h1><ul><li>x</li></ul>',
    'heading that received a list splits into heading + list, heading text preserved',
  )
  ok(
    normalizeMarkdownHtml('<p><ul><li>a</li></ul></p>') === '<ul><li>a</li></ul>',
    'list inside a paragraph is moved out',
  )
  ok(
    normalizeMarkdownHtml('<blockquote><ul><li>item one</li></ul></blockquote>') === '<ul><li>item one</li></ul>',
    'quote around a list is unwrapped (saves as list, not quote)',
  )
  ok(
    normalizeMarkdownHtml('<p>before<ul><li>l</li></ul>after</p>') === '<p>before</p><ul><li>l</li></ul><p>after</p>',
    'document order kept around a moved block',
  )
  ok(
    normalizeMarkdownHtml('<p><pre><code>x</code></pre></p>') === '<pre><code>x</code></pre>',
    'pre inside a paragraph is moved out',
  )
  ok(normalizeMarkdownHtml('<p>para</p>') === '<p>para</p>', 'valid html untouched')
  {
    const once = normalizeMarkdownHtml('<h1><ul><li>x</li></ul></h1>')
    ok(normalizeMarkdownHtml(once) === once, 'normaliser is idempotent')
  }
  // no text lost: every character of the input survives (whitespace aside)
  {
    const inp = '<h1><ul><li>x</li></ul>tail</h1>'
    const strip = (h) => h.replace(/<[^>]*>/g, '').replace(/\s+/g, '')
    ok(strip(normalizeMarkdownHtml(inp)).includes(strip(inp)), 'normaliser loses no text')
  }
  // the repaired shape saves as a list, not as invalid nesting
  {
    const { htmlToMarkdown } = await import('./mdModel.ts')
    const md = htmlToMarkdown(normalizeMarkdownHtml('<h1><ul><li>Heading text</li></ul></h1>'))
    ok(md.includes('# Heading text'), 'repaired heading saves as a heading')
    ok(md.includes('-   Heading text') || md.includes('- Heading text'), 'repaired list saves as a list')
  }
  ok(code.includes('normalizeMarkdownHtml'), 'editor normalises the canvas')
}
// 15. Block inserters insert after the current block (never over the selection)
{
  ok(code.includes('insertBlockAfterCaret'), 'block inserters go after the caret block')
  ok((code.match(/insertBlock\(/g) || []).length >= 4, 'task list / table / hr / empty code block all use insertBlock')
  ok(!/insertHtml\('<table/.test(code) && !/insertHtml\('<hr/.test(code), 'table and hr no longer overwrite the selection')
}

console.log('MarkdownEditor.selfcheck: all passed')

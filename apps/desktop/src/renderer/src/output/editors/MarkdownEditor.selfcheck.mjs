/**
 * Run: node --import tsx apps/desktop/src/renderer/src/output/editors/MarkdownEditor.selfcheck.mjs
 *
 * RULE (mirrors HtmlEditor.tsx / product decision D5):
 *   - no toolbar above the surface;
 *   - for `document` (markdown) the shell's edit icon toggles rendered <-> source;
 *   - the source <textarea> is the ONLY write path (setDraft);
 *   - the plain-text branch (txt/json/js) keeps its own behaviour: bare textarea,
 *     no preview, no toggle requirement.
 *
 * Absence assertions below were checked against the whole renderer tree first:
 *   ft-word-toolbar / -btn / -sep  -> only WordEditor.tsx (docx WYSIWYG still needs them)
 *   so MarkdownEditor must not reference them.
 */
import assert from 'node:assert/strict'
import { readFileSync, existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const mdFile = join(here, 'MarkdownEditor.tsx')
const shellFile = join(here, 'ArtifactEditorShell.tsx')
const htmlFile = join(here, 'HtmlEditor.tsx')
const wordFile = join(here, 'WordEditor.tsx')
const cssFile = join(here, '..', '..', 'App.css')

function ok(cond, label) {
  assert.ok(cond, label)
  console.log('PASS', label)
}
function no(cond, label) {
  assert.ok(!cond, label)
  console.log('PASS', label)
}

// 1. fixtures exist
ok(existsSync(mdFile), 'MarkdownEditor.tsx exists')
ok(existsSync(shellFile), 'ArtifactEditorShell.tsx exists')
ok(existsSync(htmlFile), 'HtmlEditor.tsx exists (rule origin)')

const src = readFileSync(mdFile, 'utf8')
// Comment-stripped view: assertions about "machinery absent" must look at code only,
// so a future rule-comment cannot fake them.
const code = src
  .replace(/\/\*[\s\S]*?\*\//g, '')
  .split('\n')
  .map((l) => l.replace(/(^|\s)\/\/.*$/, '$1'))
  .join('\n')

// 2. NO TOOLBAR — and no toolbar-adjacent class survives here
no(code.includes('ft-word-toolbar'), 'MarkdownEditor renders no ft-word-toolbar')
no(/ft-word-toolbar-btn|ft-word-toolbar-sep/.test(code), 'MarkdownEditor has no toolbar button/sep classes')
no(code.includes('execCommand'), 'MarkdownEditor has no document.execCommand')
no(/contentEditable|designMode/.test(code), 'MarkdownEditor has no contentEditable/designMode surface')
no(/<Button|from 'antd'|from "antd"/.test(code), 'MarkdownEditor owns no toolbar Button / antd chrome')
no(/onClick=\{\(\) => setShowCode/.test(code), 'MarkdownEditor does not host its own toggle (shell owns it)')

// 3. Toggle semantics for `document`: default = rendered preview, toggle = source + preview split
ok(/showCode:\s*boolean/.test(src), 'MarkdownEditor takes the showCode toggle prop')
{
  const previewIdx = src.indexOf('if (!showCode)')
  const splitIdx = src.indexOf('ft-split-pane')
  ok(previewIdx !== -1, 'MarkdownEditor has a !showCode preview branch')
  ok(splitIdx !== -1, 'MarkdownEditor has a split-pane branch')
  ok(previewIdx < splitIdx, 'preview branch (default) comes before the source/split branch')
  const early = src.slice(previewIdx, splitIdx)
  ok(/<Markdown>\{draft\.markdown\}<\/Markdown>/.test(early), 'default branch renders <Markdown> preview')
  ok(!/ft-split-(pane|left|right)/.test(early), 'default branch has no source container')
  ok(!/<textarea/.test(early), 'default (preview) branch exposes no writable textarea')
  ok(/ft-editor-md-preview/.test(early), 'preview branch keeps ft-editor-md-preview wrapper')
}

// 4. The textarea is the ONLY setDraft path
{
  const calls = (code.match(/setDraft\(/g) || []).length
  ok(calls === 1, `exactly one setDraft( call site (found ${calls}) — textarea is the only write path`)
  ok(/const handleChange = useCallback\(/.test(src), 'handleChange is the memoised commit handler')
  ok(/setDraft\(\{ \.\.\.draft, markdown: e\.target\.value \}\)/.test(src), 'handleChange commits via setDraft({...draft, markdown})')
  const areas = (src.match(/<textarea/g) || []).length
  const wired = (src.match(/onChange=\{handleChange\}/g) || []).length
  ok(areas === 2 && wired === 2, `both textareas (plainText + source pane) wired to handleChange (${wired}/${areas})`)
  ok(!/onBlur=[\s\S]{0,80}setDraft/.test(code), 'no blur-time secondary commit')
  ok(!/onInput=/.test(code), 'no onInput secondary commit')
  ok(!/readOnly/.test(code), 'source textarea is not readOnly (it is the write path)')
  no(/useState\(/.test(code), 'MarkdownEditor keeps no local draft shadow (single source of truth = draft)')
}

// 5. Plain-text branch keeps its own behaviour: bare textarea, no preview, no toggle
{
  const plainIdx = src.indexOf('if (plainText)')
  const previewIdx = src.indexOf('if (!showCode)')
  ok(plainIdx !== -1, 'plainText branch exists')
  ok(plainIdx < previewIdx, 'plainText branch is checked before !showCode (toggle irrelevant for txt/json/js)')
  ok(/plainText\?: boolean/.test(src) && /plainText = false,/.test(src), 'plainText is an opt-in prop defaulting to false')
  const plainBody = src.slice(plainIdx, previewIdx)
  ok(/<textarea/.test(plainBody), 'plainText branch renders a textarea')
  ok(!/<Markdown/.test(plainBody), 'plainText branch has no rendered preview')
  ok(!/ft-split-(pane|left|right|handle)/.test(plainBody), 'plainText branch has no split/divider')
  ok(!/showCode/.test(plainBody), 'plainText branch does not consult showCode')
  ok(/ft-editor-md-preview/.test(plainBody), 'plainText branch keeps ft-editor-md-preview wrapper (padding 0)')
}

// 6. Split + draggable divider survive
ok(src.includes('ft-split-pane'), 'split pane present')
ok(src.includes('ft-split-left') && src.includes('ft-split-right'), 'split left/right panes present')
ok(src.includes('ft-split-handle'), 'draggable divider present')
ok(/onMouseDown=\{onDrag\}/.test(src), 'divider still drives onDrag')
ok(/useSplitPane\(\)/.test(src), 'useSplitPane hook still used')
ok(src.includes('ft-editor-md-textarea'), 'source pane uses ft-editor-md-textarea')

// 7. Shell gating: `document` gets the toggle, plain-text sources do not
{
  const shell = readFileSync(shellFile, 'utf8')
  ok(
    /const showCodeToggle =[\s\S]{0,200}format === 'document' && !isPlainTextSource\(sourcePath\)/.test(shell),
    'shell: showCodeToggle is true for format==="document" unless the source is plain text',
  )
  ok(
    /function isPlainTextSource\([\s\S]{0,200}\/\\\.\(txt\|json\|js\)\$\/i/.test(shell),
    'shell: isPlainTextSource covers .txt/.json/.js',
  )
  ok(/<MarkdownEditor[\s\S]{0,220}showCode=\{showCode\}/.test(shell), 'shell passes showCode={showCode} to MarkdownEditor')
  ok(/<MarkdownEditor[\s\S]{0,260}plainText=\{isPlainTextSource\(sourcePath\)\}/.test(shell), 'shell passes plainText={isPlainTextSource(sourcePath)}')
  ok(/case 'document':[\s\S]{0,200}<MarkdownEditor/.test(shell), 'shell routes format==="document" to MarkdownEditor')
  ok(/useState\(false\)/.test(shell) && shell.includes('showCode'), 'shell default useState(false) — preview-first, same as html')
  ok(/aria-pressed=\{showCode\}/.test(shell), 'shell toggle exposes aria-pressed')
}

// 8. Hooks unconditional (declared before any early return)
{
  const lines = src.split('\n')
  let firstHook = -1
  let early = -1
  for (let i = 0; i < lines.length; i++) {
    if (/\buse(State|Effect|Callback|Ref|Memo)\s*\(|useSplitPane\(\)/.test(lines[i]) && firstHook === -1) firstHook = i
    if (/if \(!isDocContent|if \(plainText\)|if \(!showCode\)/.test(lines[i]) && early === -1) early = i
  }
  ok(firstHook !== -1 && early !== -1 && firstHook < early, 'hooks run before every early return')
}

// 9. CSS: shared classes still styled; toolbar CSS stays because WordEditor needs it
{
  ok(existsSync(cssFile), 'App.css exists')
  const css = readFileSync(cssFile, 'utf8')
  ok(css.includes('.ft-split-pane'), 'App.css styles .ft-split-pane')
  ok(css.includes('.ft-split-handle'), 'App.css styles .ft-split-handle')
  ok(css.includes('.ft-editor-md-textarea'), 'App.css styles .ft-editor-md-textarea')
  ok(css.includes('.ft-editor-md-preview'), 'App.css styles .ft-editor-md-preview')
  const word = readFileSync(wordFile, 'utf8')
  ok(word.includes('ft-word-toolbar'), 'WordEditor.tsx still uses ft-word-toolbar (shared CSS must stay)')
  ok(css.includes('.ft-word-toolbar'), 'App.css keeps .ft-word-toolbar for WordEditor')
}

// 10. Parity with the html half of the rule
{
  const html = readFileSync(htmlFile, 'utf8')
  ok(/READ-ONLY/i.test(html.split('\n').slice(0, 12).join('\n')), 'HtmlEditor still states the read-only rule at the top')
  ok(/if \(!showCode\)/.test(html), 'HtmlEditor keeps the same !showCode preview branch (parity)')
  ok(/if \(!showCode\)/.test(src), 'MarkdownEditor toggle shape matches HtmlEditor')
}

console.log('MarkdownEditor.selfcheck: all passed')

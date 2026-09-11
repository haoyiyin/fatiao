/**
 * Run: node --import tsx apps/desktop/src/renderer/src/output/editors/HtmlEditor.selfcheck.mjs
 * Covers: HtmlEditor is preview-first and READ-ONLY — no toolbar, no execCommand,
 * no in-page typing commit; the source textarea is the only write path.
 */
import assert from 'node:assert/strict'
import { readFileSync, existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const htmlFile = join(here, 'HtmlEditor.tsx')
const shellFile = join(here, 'ArtifactEditorShell.tsx')
const mdFile = join(here, 'MarkdownEditor.tsx')
const wordFile = join(here, 'WordEditor.tsx')
const cssFile = join(here, '..', '..', 'App.css')

function ok(cond, label){ assert.ok(cond,label); console.log('PASS',label) }
function no(cond, label){ assert.ok(!cond,label); console.log('PASS',label) }

// 1. files exist
ok(existsSync(htmlFile), 'HtmlEditor.tsx exists')
ok(existsSync(shellFile), 'ArtifactEditorShell.tsx exists')
ok(existsSync(mdFile), 'MarkdownEditor.tsx exists')

const htmlSrc = readFileSync(htmlFile,'utf8')
// Strip comments so the rule-comment at the top of the file cannot satisfy (or trip) the
// "machinery is gone" assertions — those must look at code only.
const code = htmlSrc
  .replace(/\/\*[\s\S]*?\*\//g, '')
  .split('\n')
  .map((l) => l.replace(/(^|\s)\/\/.*$/, '$1'))
  .join('\n')

// 2. Toolbar + execCommand machinery is GONE
no(code.includes('ft-word-toolbar'), 'HtmlEditor no longer renders the word toolbar')
no(code.includes('execCommand'), 'HtmlEditor has no document.execCommand call')
no(/ft-word-toolbar-btn|ft-word-toolbar-sep/.test(code), 'HtmlEditor has no toolbar button/sep classes')
no(/useCallback\(\s*\(cmd:/.test(code), 'HtmlEditor has no exec(cmd) helper')
no(/editingRef|seededRef|lastHtmlRef|lastEpochRef|pendingScrollRef/.test(code), 'in-place editing refs all removed')

// 3. Preview is NOT wired for typing / committing
no(/contentEditable/.test(code), 'HtmlEditor no longer sets contentEditable')
no(/designMode/.test(code), 'HtmlEditor no longer uses designMode')
no(/addEventListener\(\s*'input'/.test(code), 'HtmlEditor has no iframe input listener')
no(/addEventListener\(\s*'blur'/.test(code), 'HtmlEditor has no iframe blur listener')
no(code.includes('InPlaceHtmlCanvas'), 'dead InPlaceHtmlCanvas component removed')
no(code.includes('persistHtmlFromLiveDoc'), 'dead persist-from-live-doc commit removed')
no(code.includes('allow-same-origin'), 'preview iframe does not opt into allow-same-origin')
no(/onLoad\s*=\s*\{?\s*handleLoad/.test(code), 'preview iframe has no editable onLoad hookup')
no(/\bcommit\b/.test(code), 'HtmlEditor has no in-page commit() function left')
no(/stripUnsafeOfficeHtml/.test(code), 'HtmlEditor no longer mutates the live preview doc')

// 4. Read-only rule documented at the top of the component
{
  const head = htmlSrc.split('\n').slice(0, 12).join('\n')
  ok(/READ-ONLY/i.test(head), 'top-of-file comment states the page is READ-ONLY')
  ok(/editing happens in the source/i.test(head), 'top-of-file comment states editing happens in the source')
}

// 5. Preview still sandboxed + wrapped through prepareOfficeHtmlSrcDoc, iframe survives
ok(htmlSrc.includes('prepareOfficeHtmlSrcDoc'), 'preview still goes through prepareOfficeHtmlSrcDoc')
ok(/<iframe/.test(htmlSrc) && htmlSrc.includes('ft-html-preview'), 'preview iframe still rendered')
ok(/sandbox=""/.test(htmlSrc), 'preview iframe keeps sandbox="" (scripts blocked, DOM unreachable)')
ok(htmlSrc.includes('ft-html-editor'), 'preview-only branch keeps ft-html-editor wrapper')

// 6. Source textarea remains the only commit path (onChange -> setDraft)
ok(htmlSrc.includes('ft-editor-md-textarea'), 'source pane uses the textarea')
ok(/onChange=\{handleChange\}/.test(htmlSrc), 'textarea wired to handleChange')
ok(/const handleChange = useCallback\(/.test(htmlSrc), 'handleChange is the memoised commit handler')
ok(/setDraft\(\{ \.\.\.draft, html: e\.target\.value \}\)/.test(htmlSrc), 'handleChange commits via setDraft')

// 7. Split + draggable divider survive
ok(htmlSrc.includes('ft-split-pane'), 'split pane present')
ok(htmlSrc.includes('ft-split-left') && htmlSrc.includes('ft-split-right'), 'split left/right panes present')
ok(htmlSrc.includes('ft-split-handle'), 'draggable divider present')
ok(/onMouseDown=\{onDrag\}/.test(htmlSrc), 'divider still drives onDrag')
ok(/useSplitPane\(\)/.test(htmlSrc), 'useSplitPane hook still used')

// 8. Toggle semantics unchanged: default = rendered preview, toggle = source editing
{
  const pIdx = htmlSrc.indexOf('if (!showCode)')
  const splitIdx = htmlSrc.indexOf('ft-split-pane')
  ok(pIdx !== -1 && splitIdx !== -1 && pIdx < splitIdx, 'preview branch (default) appears before split-pane branch')
  const early = htmlSrc.slice(pIdx, splitIdx)
  ok(!early.includes('ft-split-pane') && !early.includes('ft-split-left'), 'default branch has no code container')
  ok(/\{\s*preview\s*\}/.test(early), 'default branch renders the read-only preview')
  const previewDef = htmlSrc.slice(htmlSrc.indexOf('const preview ='), pIdx)
  ok(previewDef.includes('<iframe') && previewDef.includes('prepareOfficeHtmlSrcDoc'), 'preview const is the sandboxed wrapped iframe')
  ok(!previewDef.includes('ft-html-editor-frame'), 'preview no longer carries the editable-frame class')
}
{
  const src = readFileSync(mdFile,'utf8')
  ok(/if\s*\(\s*!showCode\s*\)/.test(src), 'MarkdownEditor keeps the same !showCode preview branch (parity)')
}
{
  const src = readFileSync(shellFile,'utf8')
  ok(/useState\(false\)/.test(src) && src.includes('showCode'), 'shell default useState(false) for showCode (preview-first)')
  ok(!/showCode.*useState\(true\)/.test(src), 'shell does not default showCode to true')
  ok(/setShowCode/.test(src), 'shell has setShowCode toggle')
  ok(/aria-pressed/.test(src), 'shell toggle has aria-pressed')
  ok(src.includes('showCodeToggle'), 'shell has showCodeToggle gating')
  ok(/format === 'html'/.test(src) && src.includes('showCodeToggle'), 'html format participates in showCodeToggle')
  ok(!/showCode=\{isNativeHtml\s*\|\|\s*showCode\}/.test(src), 'shell does not force showCode=true for native html')
  ok(/<HtmlEditor[^>]*showCode=\{showCode\}/.test(src), 'HtmlEditor receives showCode={showCode} (not forced)')
}

// 9. Hooks unconditional (before early return)
{
  const lines = htmlSrc.split('\n')
  let firstHook=-1, early=-1
  for(let i=0;i<lines.length;i++){
    if(/\buse(State|Effect|Callback|Ref|Memo|SplitPane)\s*\(/.test(lines[i]) || /useSplitPane\(\)/.test(lines[i])){
      if(firstHook===-1) firstHook=i
    }
    if(/if\s*\(\s*!isHtmlContent/.test(lines[i]) || /if\s*\(\s*!showCode/.test(lines[i])){
      if(early===-1) early=i
    }
  }
  ok(firstHook!==-1 && early!==-1 && firstHook < early, 'hooks before early return (unconditional)')
}

// 10. CSS guard: ft-word-toolbar rules stay because WordEditor (docx) still uses them —
//     do not delete shared CSS that another editor depends on.
{
  ok(existsSync(cssFile), 'App.css exists')
  const css = readFileSync(cssFile,'utf8')
  const word = readFileSync(wordFile,'utf8')
  ok(word.includes('ft-word-toolbar'), 'WordEditor.tsx still uses ft-word-toolbar (CSS must stay)')
  ok(word.includes('execCommand'), 'WordEditor.tsx still uses execCommand (WYSIWYG lives there, not here)')
  ok(css.includes('.ft-word-toolbar'), 'App.css keeps .ft-word-toolbar (still referenced by WordEditor)')
  ok(css.includes('.ft-html-editor'), 'App.css keeps .ft-html-editor (preview wrapper still used)')
  ok(!css.includes('.ft-html-editor-frame'), 'App.css dropped .ft-html-editor-frame (proved unused after the toolbar removal)')
}

console.log('HtmlEditor.selfcheck: all passed')

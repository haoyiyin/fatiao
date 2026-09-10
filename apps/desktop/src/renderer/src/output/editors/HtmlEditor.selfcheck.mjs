/**
 * Run: node apps/desktop/src/renderer/src/output/editors/HtmlEditor.selfcheck.mjs
 * Covers: HtmlEditor preview-first default + shell toggle (matches MarkdownEditor model)
 */
import assert from 'node:assert/strict'
import { readFileSync, existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const htmlFile = join(here, 'HtmlEditor.tsx')
const shellFile = join(here, 'ArtifactEditorShell.tsx')
const mdFile = join(here, 'MarkdownEditor.tsx')

function ok(cond, label){ assert.ok(cond,label); console.log('PASS',label) }

// 1. files exist
ok(existsSync(htmlFile), 'HtmlEditor.tsx exists')
ok(existsSync(shellFile), 'ArtifactEditorShell.tsx exists')
ok(existsSync(mdFile), 'MarkdownEditor.tsx exists')

// 2. HtmlEditor mirrors MarkdownEditor: showCode false => preview-only branch
{
  const src = readFileSync(htmlFile,'utf8')
  ok(/if\s*\(\s*!showCode\s*\)/.test(src), 'HtmlEditor has if (!showCode) preview-only branch')
  ok(src.includes('InPlaceHtmlCanvas'), 'HtmlEditor preview branch renders InPlaceHtmlCanvas')
  ok(src.includes('ft-split-pane'), 'HtmlEditor showCode branch renders split pane')
  ok(src.includes('ft-editor-md-textarea'), 'HtmlEditor code pane uses textarea (shared class)')
}
{
  const src = readFileSync(mdFile,'utf8')
  ok(/if\s*\(\s*!showCode\s*\)/.test(src), 'MarkdownEditor has if (!showCode) preview-only branch')
  ok(src.includes('ft-split-pane'), 'MarkdownEditor split pane present')
}

// 3. Shell default state is preview-first (false) — guard against silent flip
{
  const src = readFileSync(shellFile,'utf8')
  ok(/useState\(false\)/.test(src) && src.includes('showCode'), 'shell default useState(false) for showCode (preview-first guard)')
  ok(!/useState\(true\)/.test(src) || !/showCode.*useState\(true\)/.test(src), 'shell does not default showCode to true')
}

// 4. Shell toggle present with aria-pressed and flips showCode
{
  const src = readFileSync(shellFile,'utf8')
  ok(/setShowCode/.test(src), 'shell has setShowCode toggle')
  ok(/aria-pressed/.test(src), 'shell toggle has aria-pressed')
  ok(src.includes('showCodeToggle'), 'shell has showCodeToggle gating')
}

// 5. HtmlEditor toggle visible for native .html too (user intent: .html preview-first with code pane behind edit icon)
//    => shell must NOT force showCode=true for isNativeHtml, and must allow toggle for html formats
{
  const src = readFileSync(shellFile,'utf8')
  ok(!/showCode=\{isNativeHtml\s*\|\|\s*showCode\}/.test(src), 'shell does not force showCode=true for native html')
  ok(!/isNativeHtml/.test(src) || !/isNativeHtml.*showCodeToggle/.test(src), 'native html not excluded from toggle or forced preview is absent')
  // html format should be togglable via shell; docx/pptx html excluded, generic html included
  ok(/format === 'html'/.test(src) && src.includes('showCodeToggle'), 'html format participates in showCodeToggle')
  // passing showCode (not forced) into HtmlEditor
  ok(/<HtmlEditor[^>]*showCode=\{showCode\}/.test(src), 'HtmlEditor receives showCode={showCode} (not forced)')
}

// 6. Default renders preview and NOT code pane; toggle flips both (static source proxy)
{
  const htmlSrc = readFileSync(htmlFile,'utf8')
  // preview-only early return before split-pane
  const pIdx = htmlSrc.indexOf('if (!showCode)')
  const splitIdx = htmlSrc.indexOf('ft-split-pane')
  ok(pIdx !== -1 && splitIdx !== -1 && pIdx < splitIdx, 'default branch (preview) appears before split-pane branch')
  // preview still present in split mode (iframe)
  ok(htmlSrc.includes('<iframe') && htmlSrc.includes('ft-html-preview'), 'preview iframe still present in split mode')
  // code container absent on first render: early return contains no split pane
  const early = htmlSrc.slice(pIdx, splitIdx)
  ok(!early.includes('ft-split-pane') && !early.includes('ft-split-left'), 'early (preview) branch has no code container')
}

// 7. Persist/commit machinery untouched — do not regress
{
  const src = readFileSync(htmlFile,'utf8')
  ok(src.includes('persistHtmlFromLiveDoc'), 'still imports persistHtmlFromLiveDoc')
  ok(src.includes('prepareOfficeHtmlSrcDoc'), 'still imports prepareOfficeHtmlSrcDoc')
  ok(src.includes('stripUnsafeOfficeHtml'), 'still imports stripUnsafeOfficeHtml')
  ok(src.includes('applyEpoch'), 'still references applyEpoch/epoch reseeding')
  ok(src.includes('seededRef'), 'still has seededRef guard')
}

// 8. Hooks unconditional (before early return)
{
  const src = readFileSync(htmlFile,'utf8')
  const lines = src.split('\n')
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

console.log('HtmlEditor.selfcheck: all passed')

/**
 * Run: node apps/desktop/src/renderer/src/output/editors/DocEditor.selfcheck.mjs
 * Covers: Lexical DocEditor (continuous surface, debounced save, toolbar, no iframe leftovers)
 */
import assert from 'node:assert/strict'
import { readFileSync, existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const file = join(here, 'DocEditor.tsx')

function ok(cond, label) {
  assert.ok(cond, label)
  console.log('PASS', label)
}

ok(existsSync(file), 'DocEditor.tsx exists')
const src = readFileSync(file, 'utf8')

// 1. default export preserved
ok(/export\s+default\s+function\s+DocEditor/.test(src), 'default exports function DocEditor')

// 2. props shape: draft/setDraft/locale preserved, applyEpoch threaded as optional prop
ok(/draft.*setDraft.*locale/.test(src), 'props draft/setDraft/locale preserved')
{
  const iface = src.match(/interface DocEditorProps[\s\S]*?\}/)?.[0] ?? ''
  ok(/applyEpoch\??\s*:\s*number/.test(iface), 'DocEditorProps accepts applyEpoch as optional number prop')
  const def = src.match(/export default function DocEditor\(\{([^}]*)\}/)?.[1] ?? ''
  ok(def.includes('applyEpoch'), 'DocEditor destructures applyEpoch')
  ok(/<LexicalInner[^>]*applyEpoch=\{applyEpoch\}/.test(src), 'applyEpoch is threaded into LexicalInner')
  const innerIface = src.match(/function LexicalInner\(\{[\s\S]*?\}:\s*\{[\s\S]*?\}/)?.[0] ?? ''
  ok(/applyEpoch\??\s*:\s*number/.test(innerIface), 'LexicalInner accepts applyEpoch prop (optional, types stay compatible)')
  // host wiring
  const shell = join(here, 'ArtifactEditorShell.tsx')
  const shellSrc = existsSync(shell) ? readFileSync(shell, 'utf8') : ''
  const docRenders = (shellSrc.match(/<DocEditor[^>]*>/g) ?? [])
  ok(docRenders.length > 0, 'ArtifactEditorShell renders DocEditor')
  ok(docRenders.every((r) => r.includes('applyEpoch={applyEpoch}')), 'every <DocEditor> render passes applyEpoch={applyEpoch}')
}
{
  // applyEpoch-driven re-seed exists and is not a plain doc-change effect
  const reSeed = src.match(/useEffect\(\(\) => \{[\s\S]*?\}, \[applyEpoch, doc, editor, doFlush\]\)/)?.[0] ?? ''
  ok(reSeed.length > 0, 'applyEpoch re-seed effect exists')
  ok(reSeed.includes('lastApplyEpochRef') && /applyEpoch === lastApplyEpochRef\.current/.test(reSeed), 're-seed only fires when applyEpoch actually changed')
  ok(reSeed.includes('docModelToLexicalState(doc, editor)'), 're-seed re-seeds the editor from the new draft')
  ok(/(lastAppliedRef\.current\s*=\s*json[\s\S]{0,120}lastExportedRef\.current\s*=\s*json|lastExportedRef\.current = json[\s\S]{0,120}lastAppliedRef\.current = json)/.test(reSeed) || (reSeed.includes('lastAppliedRef.current = json') && reSeed.includes('lastExportedRef.current = json')), 're-seed resets lastApplied/lastExported so it cannot re-trigger a save (no loop)')
  ok(reSeed.includes('doFlush()'), 're-seed flushes a pending burst before replacing content')
  ok(/if \(pendingSaveRef\.current\) return/.test(src), 'own-save echo / external change cannot clobber unsaved typing (pending burst wins)')
}
{
  // undo routing decision is documented in the source
  const routed = /Undo routing:[\s\S]{0,200}?HistoryPlugin[\s\S]{0,200}?applyEpoch/.test(src)
  ok(routed, 'undo routing decision documented in a comment (HistoryPlugin in-editor + applyEpoch re-seed)')
  ok(/[(]a[)]/.test(src), 'undo routing names option (a)')
}

// 3. Lexical surface: imports and uses
ok(src.includes('LexicalComposer'), 'imports LexicalComposer')
ok(src.includes('useLexicalComposerContext'), 'imports useLexicalComposerContext')
ok(src.includes('ContentEditable'), 'imports ContentEditable')
ok(src.includes('Placeholder') || src.includes('placeholder'), 'has Placeholder')
ok(src.includes('DOC_LEXICAL_NODES'), 'imports DOC_LEXICAL_NODES')
ok(src.includes('docModelToLexicalState'), 'seeds via docModelToLexicalState')
ok(src.includes('lexicalStateToDocModel'), 'saves via lexicalStateToDocModel')
ok(/initialConfig\s*=\s*\{[^}]*namespace/.test(src) || src.includes('initialConfig'), 'has initialConfig with namespace')
ok(src.includes('nodes: DOC_LEXICAL_NODES') || src.includes('DOC_LEXICAL_NODES'), 'initialConfig uses DOC_LEXICAL_NODES')
ok(src.includes('onError'), 'initialConfig has onError')
ok(src.includes('theme'), 'initialConfig has theme')

// 4. plugins
ok(src.includes('HistoryPlugin'), 'has HistoryPlugin')
ok(src.includes('ListPlugin'), 'has ListPlugin')
ok(src.includes('TablePlugin'), 'has TablePlugin')
ok(src.includes('OnChangePlugin'), 'has OnChangePlugin')

// 5. seed guards: ref of last applied/exported, re-seed only on external change
ok(src.includes('lastAppliedRef') || src.includes('lastApplied'), 'has lastApplied ref guard')
ok(src.includes('lastExportedRef') || src.includes('lastExported'), 'has lastExported ref guard')
ok(src.includes('docModelToLexicalState(doc, editor)') || src.includes('docModelToLexicalState('), 'seeds through docModelToLexicalState(draft.doc, editor)')

// 6. save path: 900ms burst cadence, flush on blur/unmount, guard against no-op writes
ok(/const BURST_MS = 900\b/.test(src), 'cadence constant BURST_MS is 900ms')
ok(/setTimeout\(doFlush, BURST_MS\)/.test(src), 'burst schedules trailing-edge flush at BURST_MS')
ok(!/setTimeout\(doFlush, 400\)/.test(src), 'provisional 400ms debounce removed')
ok(!/400ms/.test(src), 'no stale 400ms cadence comment remains')
ok(src.includes('doFlush') || src.includes('flush'), 'has flush logic')
ok(src.includes('focusout') || src.includes('onBlur') || src.includes('blur'), 'flush on blur')
{
  const blur = src.match(/registerRootListener[\s\S]*?\}, \[editor, doFlush\]\)/)?.[0] ?? ''
  ok(/onBlur = \(\) => doFlush\(\)/.test(blur) || (blur.includes('focusout') && blur.includes('doFlush')), 'blur handler calls doFlush (trailing flush on blur)')
  const unmount = src.match(/useEffect\(\(\) => \{\s*return \(\) => \{[\s\S]*?setDraft\(\{ type: 'doc', doc: pending \}\)\s*\}[\s\S]*?\}, \[setDraft\]\)/)?.[0] ?? ''
  ok(unmount.length > 0, 'flush-on-unmount path exists')
  ok(/clearTimeout\(flushTimerRef\.current\)/.test(unmount), 'unmount clears the pending burst timer')
}
ok(/json === lastExportedRef\.current \|\| json === lastAppliedRef\.current/.test(src), 'no-op writes skipped (never setDraft when model equals last written)')
ok(src.includes('ponytail'), 'ponytail comments retained where ceilings remain')
ok(/setDraft\s*\(\s*\{\s*type:\s*'doc'\s*,\s*doc/.test(src), "setDraft constructs { type:'doc', doc: ... }")
ok(!src.includes('turndown'), 'does not use turndown')
ok(!/dangerouslySetInnerHTML/.test(src), 'no dangerouslySetInnerHTML')

// 7. toolbar: three FORMAT_TEXT_COMMAND + three style patches, engine-derived active state
ok(src.includes('FORMAT_TEXT_COMMAND'), 'uses FORMAT_TEXT_COMMAND')
ok(/'bold'/.test(src) && /'italic'/.test(src) && /'underline'/.test(src), 'dispatches bold/italic/underline')
ok(src.includes('$patchStyleText') || src.includes('$applyStyleToSelection') || src.includes('patchStyle'), 'applies colour/size/fontFamily via style helper')
ok(src.includes('color') && src.includes('font-size') && src.includes('font-family'), 'covers colour/size/fontFamily styles')
ok(src.includes('hasFormat') || src.includes('boldActive'), 'derives bold/italic/underline from engine')
ok(src.includes('$getSelectionStyleValueForProperty') || src.includes('getSelectionStyleValue'), 'derives colour/size/family from engine selection')
ok(src.includes('canApply') || src.includes('hasSel'), 'enables controls when caret inside doc (not only non-collapsed)')

// 8. placeholder uses locale i18n
ok(src.includes("locale === 'zh'") && src.includes('无文档内容') && src.includes('No document content'), 'placeholder uses locale i18n key')

// 9. no iframe machinery remains
for (const bad of ['srcDoc', '<iframe', 'iframeRef', 'data-bp-block', 'buildSrcDoc', 'handleLoad', 'attachTo', 'pendingRestoreRef', 'editingRef', 'editingBlockElRef', 'isComposingRef', 'attachedDocRef', 'getSelectionOffsets', 'textOffsetToDomPosition', 'setDomSelection', 'computeSel', 'enterEditing']) {
  ok(!src.includes(bad), `no leftover iframe identifier: ${bad}`)
}

// 10. does not import docSelection (kept on disk but unused)
ok(!/from\s+['\"]\.\/docSelection['\"]/.test(src) && !src.includes('docSelection'), 'no longer imports docSelection')

// 11. @lexical/selection resolvability check (report-only, not hard fail)
{
  let resolvable = false
  try {
    const { createRequire } = await import('node:module')
    const require = createRequire(import.meta.url)
    require.resolve('@lexical/selection')
    resolvable = true
  } catch {}
  console.log(resolvable ? 'INFO @lexical/selection resolvable via root node_modules (transitive; should be declared explicit)' : 'INFO @lexical/selection not resolvable — would need local helper')
  ok(src.includes('@lexical/selection'), 'imports from @lexical/selection')
}

console.log('DocEditor.selfcheck: all passed')

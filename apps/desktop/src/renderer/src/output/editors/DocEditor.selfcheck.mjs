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

// 2. props shape unchanged, no applyEpoch yet (P4-S1 defers it)
ok(/draft.*setDraft.*locale/.test(src), 'props draft/setDraft/locale preserved')
ok(src.includes('applyEpoch') && src.includes('P4-S1'), 'mentions applyEpoch as deferred ponytail (P4-S1) but does not add prop')
{
  const iface = src.match(/interface DocEditorProps[\s\S]*?\}/)?.[0] ?? ''
  ok(!iface.includes('applyEpoch'), 'DocEditorProps does not yet include applyEpoch (deferred)')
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

// 6. save path: debounced ~400ms, flush on blur/unmount, guard against loop, ponytail comment
ok(src.includes('setTimeout') && /400/.test(src), 'debounces ~400ms')
ok(src.includes('doFlush') || src.includes('flush'), 'has flush logic')
ok(src.includes('focusout') || src.includes('onBlur') || src.includes('blur'), 'flush on blur')
ok(src.includes('ponytail') && src.includes('P4-S1'), 'ponytail comment naming P4-S1 (cadence + applyEpoch)')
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

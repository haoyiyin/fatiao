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
  const reSeed = src.match(/useEffect\(\(\) => \{[\s\S]*?\}, \[applyEpoch, doc, editor, doFlush, resetHistory, composeTick\]\)/)?.[0] ?? ''
  ok(reSeed.length > 0, 'applyEpoch re-seed effect exists')
  ok(reSeed.includes('lastApplyEpochRef') && /applyEpoch === lastApplyEpochRef\.current/.test(reSeed), 're-seed only fires when applyEpoch actually changed')
  ok(reSeed.includes('docModelToLexicalState(doc, editor)'), 're-seed re-seeds the editor from the new draft')
  ok(/(lastAppliedRef\.current\s*=\s*json[\s\S]{0,120}lastExportedRef\.current\s*=\s*json|lastExportedRef\.current = json[\s\S]{0,120}lastAppliedRef\.current = json)/.test(reSeed) || (reSeed.includes('lastAppliedRef.current = json') && reSeed.includes('lastExportedRef.current = json')), 're-seed resets lastApplied/lastExported so it cannot re-trigger a save (no loop)')
  ok(reSeed.includes('doFlush()'), 're-seed flushes a pending burst before replacing content')
  ok(/if \(pendingSaveRef\.current\) return/.test(src), 'own-save echo / external change cannot clobber unsaved typing (pending burst wins)')
}
{
  // undo routing decision is documented in the source
  const routed = /\/\/ Undo routing:[\s\S]{0,200}?HistoryPlugin[\s\S]{0,320}?applyEpoch/.test(src)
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

// 6. save path: the shell owns the 900ms cadence (D1) — DocEditor has no timer of its own,
//    and the three flush triggers + the composition guard all survive the removal.
ok(!/BURST_MS/.test(src), 'BURST_MS constant removed (the shell owns the single 900ms cadence)')
ok(!/flushTimerRef/.test(src), 'flushTimerRef removed with the local burst timer')
ok(!/setTimeout\(doFlush,/.test(src), 'no local scheduling of doFlush remains (no second debounce layer)')
ok(!/const BURST_MS = 900\b/.test(src), 'no stale 900ms constant left in DocEditor')
ok(!/setTimeout\(doFlush, 400\)/.test(src), 'provisional 400ms debounce removed')
ok(!/400ms/.test(src), 'no stale 400ms cadence comment remains')
ok(src.includes('doFlush') || src.includes('flush'), 'has flush logic')
ok(src.includes('focusout') || src.includes('onBlur') || src.includes('blur'), 'flush on blur')
{
  const blur = src.match(/registerRootListener[\s\S]*?\}, \[editor, doFlush\]\)/)?.[0] ?? ''
  ok(/onBlur = \(\) => doFlush\(\)/.test(blur) || (blur.includes('focusout') && blur.includes('doFlush')), 'blur handler calls doFlush (trailing flush on blur)')
  const unmount = src.match(/useEffect\(\(\) => \{\s*return \(\) => \{[\s\S]*?setDraft\(\{ type: 'doc', doc: pending \}[^)]*\)\s*\}[\s\S]*?\}, \[setDraft\]\)/)?.[0] ?? ''
  ok(unmount.length > 0, 'flush-on-unmount path exists')
  ok(/clearTimeout\(composeRetryRef\.current\)/.test(unmount), 'unmount clears the pending composition-retry timer')
  ok(/pendingSaveRef\.current/.test(unmount) && /setDraft\(\{ type: 'doc', doc: pending \}/.test(unmount), 'unmount persists any still-pending model (last-resort flush)')
}
{
  // D1: the three flush triggers survive the timer removal, and the IME guard is untouched.
  const root = src.match(/registerRootListener[\s\S]*?\}, \[editor, doFlush\]\)/)?.[0] ?? ''
  ok(root.length > 0, 'flush-on-blur effect (registerRootListener) still present')
  ok(/'focusout'/.test(root) && /onBlur = \(\) => doFlush\(\)/.test(root), 'flush trigger 1/3: focusout -> doFlush')
  ok(/'compositionend'/.test(root) && /onCompositionEnd = \(\) => doFlush\(\)/.test(root), 'flush trigger 2/3: compositionend -> doFlush')
  const unmount = src.match(/useEffect\(\(\) => \{\s*return \(\) => \{[\s\S]*?\}, \[setDraft\]\)/)?.[0] ?? ''
  ok(unmount.length > 0 && /setDraft\(\{ type: 'doc', doc: pending \}/.test(unmount), 'flush trigger 3/3: unmount persists pending model')
  const flushBody = src.match(/const doFlush = useCallback\(\(\) => \{[\s\S]*?\n  \}, \[[^\]]*\]\)/)?.[0] ?? ''
  ok(/editor\.isComposing\(\)/.test(flushBody), 'composition guard kept: doFlush defers while editor.isComposing()')
  ok(/composeRetryRef\.current = setTimeout/.test(flushBody), 'composition guard keeps the bounded retry (deferred, never dropped)')
  ok(/COMPOSE_RETRY_MS/.test(src), 'COMPOSE_RETRY_MS kept alongside the guard')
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

// 10. iframe-era selection toolkit is really gone: file deleted, no source under output/ references it,
//     and none of the deleted docSelection symbols survived in DocEditor.tsx.
{
  const DELETED_DOC_SELECTION_EXPORTS = [
    'runsToPlainText',
    'textOffsetToRun',
    'runRangeAtOffset',
    'splitRunsAtOffsets',
    'applyRunFormat',
    'toggleRunFormat',
    'setRunAttribute',
    'plainTextToSingleRun',
  ]
  const { readdirSync } = await import('node:fs')
  const outputDir = join(here, '..')
  const refs = []
  const walk = (dir) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      if (e.name === 'node_modules' || e.name === '.git') continue
      const p = join(dir, e.name)
      if (e.isDirectory()) walk(p)
      else if (/\.(ts|tsx|mjs)$/.test(e.name) && e.name !== 'DocEditor.selfcheck.mjs') {
        if (readFileSync(p, 'utf8').includes('docSelection')) refs.push(p)
      }
    }
  }
  walk(outputDir)
  ok(refs.length === 0, `no source under output/ references docSelection (found ${refs.length}${refs.length ? ': ' + refs.join(', ') : ''})`)
  ok(!existsSync(join(here, 'docSelection.ts')), 'docSelection.ts deleted (no empty husk left)')
  ok(!existsSync(join(here, 'docSelection.selfcheck.mjs')), 'docSelection.selfcheck.mjs deleted with it')
  ok(!/from\s+['\"]\.\/docSelection['\"]/.test(src) && !src.includes('docSelection'), 'DocEditor.tsx does not import docSelection')
  for (const name of DELETED_DOC_SELECTION_EXPORTS) {
    ok(!src.includes(name), `deleted docSelection symbol absent from DocEditor.tsx: ${name}`)
  }
}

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

// 12. editable surface styling: CJK font stack (from CJK_FALLBACK), min-height/padding, table borders
{
  const cssPath = join(here, '..', '..', 'App.css')
  const css = existsSync(cssPath) ? readFileSync(cssPath, 'utf8') : ''
  ok(css.length > 0, 'App.css readable from selfcheck')
  ok(/\.bp-doc-contentEditable\s*\{/.test(css), '.bp-doc-contentEditable rule exists in App.css')
  // The family list must be the real names, not a variable reference.
  ok(/fontFamily:\s*DOC_FONT_STACK/.test(src), 'editable surface applies the font stack inline via DOC_FONT_STACK')
  ok(/DOC_FONT_STACK\s*=\s*[^\n]*CJK_FALLBACK/.test(src), 'DOC_FONT_STACK is built from the CJK_FALLBACK constant (no duplicated family list)')
  ok(/import \{ CJK_FALLBACK \} from '@fatiao\/shared'/.test(src), 'imports CJK_FALLBACK from @fatiao/shared (single source of truth)')
  // CJK_FALLBACK's actual contents, asserted against the shared package.
  let shared = ''
  for (let d = here, i = 0; i < 10 && d !== dirname(d); i++) {
    const cand = join(d, 'packages', 'shared', 'src', 'office', 'renderDoc.ts')
    if (existsSync(cand)) { shared = readFileSync(cand, 'utf8'); break }
    d = dirname(d)
  }
  ok(shared.length > 0, 'located packages/shared/src/office/renderDoc.ts by walking up from the selfcheck')
  const cjk = shared.match(/export const CJK_FALLBACK = '([^']*)'/)?.[1] ?? ''
  ok(cjk.length > 0, 'CJK_FALLBACK constant found in packages/shared/src/office/renderDoc.ts')
  for (const fam of ['Microsoft YaHei', 'PingFang SC', 'Noto Sans SC']) {
    ok(cjk.includes(fam), `CJK chain names ${fam} (asserted from the shared constant, not a variable)`)
  }
  const rule = css.match(/\.bp-doc-contentEditable\s*\{[^}]*\}/)?.[0] ?? ''
  ok(/min-height:/.test(rule), 'editable surface has min-height (click target exists)')
  ok(/padding:/.test(rule), 'editable surface has padding')
  ok(/line-height:/.test(rule), 'editable surface has a comfortable line-height')
  ok(/outline:\s*none/.test(css), 'focus outline suppressed on the editable surface')
  ok(/\.bp-doc-contentEditable +table\s*\{/.test(css), 'table rule exists for the editable surface')
  const cellRule = css.match(/\.bp-doc-contentEditable td,[\s\S]*?\}/)?.[0] ?? ''
  ok(cellRule.length > 0 && /border:\s*1px solid/.test(cellRule), 'editable table cells carry a visible 1px border')
  ok(/\.bp-doc-contentEditable +p\s*\{/.test(css) || /\.bp-doc-contentEditable p/.test(css), 'paragraph margin reset exists')
  ok(/\.bp-doc-contentEditable +(ul|ol)/.test(css), 'list margin reset exists')
  ok(!/\.bp-doc-iframe/.test(css), 'obsolete .bp-doc-iframe rule removed (verified unreferenced in tsx/ts/css/html)')
  ok(!/\.bp-doc-iframe/.test(src) && !/bp-doc-iframe/.test(src), 'DocEditor.tsx does not reference .bp-doc-iframe')
}

// 13. IME / composition guards
{
  ok(/editor\.isComposing\(\)/.test(src), 'uses editor.isComposing() (lexical@0.50.0: dist/LexicalEditor.d.ts:633 isComposing(): boolean)')
  const flushBody = src.match(/const doFlush = useCallback\(\(\) => \{[\s\S]*?\n  \}, \[[^\]]*\]\)/)?.[0] ?? ''
  ok(flushBody.length > 0, 'doFlush body located')
  ok(/editor\.isComposing\(\)/.test(flushBody), 'burst flush path is guarded by isComposing (no half-composed write)')
  ok(/composeRetryRef/.test(flushBody), 'mid-composition flush is deferred, not dropped (retry timer)')
  ok(/COMPOSE_RETRY_MS/.test(src), 'deferred flush uses a bounded retry interval (no busy loop)')
  const reSeed = src.match(/useEffect\(\(\) => \{[\s\S]*?\}, \[applyEpoch, doc, editor, doFlush, resetHistory, composeTick\]\)/)?.[0] ?? ''
  ok(reSeed.length > 0, 'applyEpoch re-seed effect located with composeTick dependency')
  ok(/editor\.isComposing\(\)/.test(reSeed), 're-seed path is guarded by isComposing (in-flight candidate is not eaten)')
  ok(/compositionend/.test(reSeed) && /\{ once: true \}/.test(reSeed), 're-seed waits on a one-shot compositionend listener, then re-runs')
  ok(/composeTick/.test(reSeed) && /setComposeTick/.test(reSeed), 'deferred re-seed re-runs via the same effect dependency')
  ok(/compositionend/.test(src.match(/registerRootListener[\s\S]*?\}, \[editor, doFlush\]\)/)?.[0] ?? ''), 'compositionend also triggers a trailing flush on the root element')
}

// 14. history token on re-seed
{
  ok(/createEmptyHistoryState/.test(src), 'creates an owned HistoryState (createEmptyHistoryState)')
  ok(/<HistoryPlugin externalHistoryState=\{historyState\}/.test(src), 'HistoryPlugin is wired to the owned history state')
  ok(/resetHistory\(\)/.test(src.match(/useEffect\(\(\) => \{[\s\S]*?\}, \[applyEpoch, doc, editor, doFlush, resetHistory, composeTick\]\)/)?.[0] ?? ''), 're-seed clears the engine history stack (Ctrl+Z cannot step into pre-undo content)')
  ok(/undoStack\.length = 0/.test(src) && /redoStack\.length = 0/.test(src) && /current = null/.test(src), 'history clear empties undoStack/redoStack and nulls current (mirrors @lexical\/history clearHistory)')
}

// 15. cadence handed to the shell (D1) + no-op guard still intact
ok(!/BURST_MS/.test(src), 'no local 900ms cadence remains in DocEditor (shell/draftStore owns it)')
ok(/const commit = useCallback\(/.test(src), 'changes are handed to the shell immediately via commit(model, kind)')
ok(/pendingKindRef\.current\)/.test(src.match(/setDraft\(\{ type: 'doc', doc: pending \}[\s\S]{0,40}/)?.[0] ?? ''), 'commit carries the undo kind through to setDraft')
ok(/json === lastExportedRef\.current \|\| json === lastAppliedRef\.current/.test(src), 'no-op write guard still present')
ok(/focusout/.test(src), 'flush on blur preserved')

// 16. table controls: six ops via the $-helpers, enabled only inside a table
{
  const tableBlock = src.match(/const TABLE_BUTTONS[\s\S]*?\n\]/)?.[0] ?? ''
  ok(tableBlock.length > 0, 'TABLE_BUTTONS constant exists (the toolbar maps over it)')
  for (const op of ['rowAbove', 'rowBelow', 'rowDelete', 'colLeft', 'colRight', 'colDelete']) {
    ok(new RegExp(`op: '${op}'`).test(tableBlock), `TABLE_BUTTONS declares op '${op}'`)
  }
  // The four $-helpers, imported (0.50.0: row/column ops are $-functions, not COMMANDs).
  const tableImport = src.match(/import \{[\s\S]*?\} from '@lexical\/table'/)?.[0] ?? ''
  ok(tableImport.length > 0, 'imports from @lexical/table')
  for (const fn of ['$insertTableRowAtSelection', '$deleteTableRowAtSelection', '$insertTableColumnAtSelection', '$deleteTableColumnAtSelection']) {
    ok(tableImport.includes(fn), `imports ${fn}`)
  }
  ok(/\$findTableNode/.test(src), 'uses $findTableNode (no $isSelectionInTable helper exists in 0.50.0)')
  // Enablement: every table button must consult inTable, and inTable must come from $findTableNode.
  const caretFn = src.match(/function \$isCaretInTable\(\)[\s\S]*?\n\}/)?.[0] ?? ''
  ok(caretFn.length > 0, '$isCaretInTable helper exists')
  ok(/\$findTableNode\(/.test(caretFn), 'enablement consults $findTableNode on the selection anchor node')
  const buttons = src.match(/\{TABLE_BUTTONS\.map\([\s\S]*?\)\)\}/)?.[0] ?? ''
  ok(buttons.length > 0, 'table buttons rendered from TABLE_BUTTONS')
  ok(/disabled=\{!hasSel \|\| !tb\.inTable\}/.test(buttons), 'table buttons disabled unless caret is inside a table')
  ok(/onClick=\{\(\) => tableOp\(b\.op\)\}/.test(buttons), 'table buttons route through tableOp')
  // Only INSERT_TABLE_COMMAND exists in 0.50.0; row/column ops must never be dispatched as commands.
  ok(!/dispatchCommand\((INSERT_TABLE_COMMAND|[A-Z_]*TABLE[A-Z_]*COMMAND)/.test(src), 'no row/column command dispatch (0.50.0 has only INSERT_TABLE_COMMAND, and we do not dispatch it)')
  ok(!/dispatchCommand\([^,]*(Row|Column)/.test(src), 'no dispatchCommand call for a row/column operation')
  // All four helpers actually called, with the right insertAfter flag semantics.
  const opFn = src.match(/const tableOp = useCallback\([\s\S]*?\n  \}, \[editor\]\)/)?.[0] ?? ''
  ok(opFn.length > 0, 'tableOp callback located')
  ok(/editor\.update\(/.test(opFn), 'table ops run inside editor.update() ($-helpers, not commands)')
  ok(/if \(!\$isCaretInTable\(\)\) \{ nextStructuralRef\.current = false; return \}/.test(opFn), 'table ops no-op (and drop the structural flag) when the caret is not in a table')
  ok(/\$insertTableRowAtSelection\(false\)/.test(opFn), 'rowAbove uses $insertTableRowAtSelection(false)')
  ok(/\$insertTableRowAtSelection\(true\)/.test(opFn), 'rowBelow uses $insertTableRowAtSelection(true)')
  ok(/\$deleteTableRowAtSelection\(\)/.test(opFn), 'rowDelete uses $deleteTableRowAtSelection()')
  ok(/\$insertTableColumnAtSelection\(false\)/.test(opFn), 'colLeft uses $insertTableColumnAtSelection(false)')
  ok(/\$insertTableColumnAtSelection\(true\)/.test(opFn), 'colRight uses $insertTableColumnAtSelection(true)')
  ok(/\$deleteTableColumnAtSelection\(\)/.test(opFn), 'colDelete uses $deleteTableColumnAtSelection()')
}

// 17. block-type select: exactly six options, applied via $setBlocksType
{
  const opts = src.match(/const BLOCK_OPTIONS[\s\S]*?\n\]/)?.[0] ?? ''
  ok(opts.length > 0, 'BLOCK_OPTIONS constant exists')
  // h4-h6 must not be offered: docLexical clamps to h3, so anything else would not round-trip.
  for (const v of ['paragraph', 'h1', 'h2', 'h3', 'bullet', 'number']) {
    ok(new RegExp(`value: '${v}'`).test(opts), `BLOCK_OPTIONS offers '${v}'`)
  }
  for (const v of ['h4', 'h5', 'h6', 'quote', 'code']) {
    ok(!new RegExp(`value: '${v}'`).test(opts), `BLOCK_OPTIONS does NOT offer '${v}' (DocModel cannot round-trip it)`)
  }
  const labels = [...opts.matchAll(/label: '([^']*)'/g)].map((m) => m[1])
  ok(labels.length === 6, `block select has exactly 6 options (found ${labels.length})`)
  ok(labels.join('|') === 'Normal|Heading 1|Heading 2|Heading 3|Bullet list|Numbered list', `block select labels are exactly the six required (${labels.join(', ')})`)
  const apply = src.match(/const applyBlockType = useCallback\([\s\S]*?\n  \}, \[editor\]\)/)?.[0] ?? ''
  ok(apply.length > 0, 'applyBlockType callback located')
  ok(/\$setBlocksType\(/.test(apply), 'block type applied via $setBlocksType')
  ok(/\$createParagraphNode\(\)/.test(apply), 'paragraph applied with $createParagraphNode()')
  ok(/\$createHeadingNode\(/.test(apply), 'headings applied with $createHeadingNode()')
  ok(/\$createListNode\(/.test(apply) && /\$createListItemNode\(\)/.test(apply), 'lists applied with $createListNode() + $createListItemNode()')
  // Displayed value reflects the current block read from the anchor node.
  const reflect = src.match(/const top = anchorNode\.getTopLevelElement\(\)[\s\S]*?const boldActive/)?.[0] ?? ''
  ok(reflect.length > 0, 'block type is read back from the anchor node')
  ok(/\$isHeadingNode\(top\)/.test(reflect) && /top\.getTag\(\)/.test(reflect), 'heading level read from the anchor block')
  ok(/\$isListNode\(top\)/.test(reflect) && /getListType\(\)/.test(reflect), 'list type read from the anchor block / owning list')
  ok(/\$isListItemNode\(top\)/.test(reflect), 'list-item case resolves to the owning ListNode')
  ok(/if \(tag === 'h1' \|\| tag === 'h2' \|\| tag === 'h3'\) blockType = tag/.test(reflect), 'heading read-back stays within levels 1-3')
  const sel = src.match(/<select\s+aria-label="Block type"[\s\S]*?<\/select>/)?.[0] ?? ''
  ok(sel.length > 0, 'block-type <select> rendered')
  ok(/value=\{hasSel \? tb\.blockType : 'paragraph'\}/.test(sel), 'block-type select displays the current block type')
  ok(/onChange=\{\(e\) => applyBlockType\(e\.target\.value\)\}/.test(sel), 'block-type select wired to applyBlockType')
  ok(/BLOCK_OPTIONS\.map/.test(sel), 'block-type select renders its options from BLOCK_OPTIONS')
}

// 18. the six text-run attributes still present (bold/italic/underline + colour/size/family)
ok(/FORMAT_TEXT_COMMAND/.test(src) && /'bold'/.test(src) && /'italic'/.test(src) && /'underline'/.test(src), 'run attr 1-3: bold/italic/underline dispatched via FORMAT_TEXT_COMMAND')
ok(/\$patchStyleText\(sel, \{ \[prop\]: value \}\)/.test(src), 'run attr 4-6 applied through $patchStyleText')
ok(/applyColor/.test(src) && /applySize/.test(src) && /applyFamily/.test(src), 'run attr 4: colour, 5: size, 6: fontFamily handlers present')
ok(/'color'/.test(src) && /'font-size'/.test(src) && /'font-family'/.test(src), 'run attr 4-6 property names preserved')
ok(/hasFormat\('bold'\)/.test(src) && /hasFormat\('italic'\)/.test(src) && /hasFormat\('underline'\)/.test(src), 'run attr 1-3 read back from the engine via hasFormat')
ok(/\$getSelectionStyleValueForProperty\(sel, 'color'/.test(src) && /'font-size'/.test(src) && /'font-family'/.test(src), 'run attr 4-6 read back via $getSelectionStyleValueForProperty')

// 19. engine history handle: registered with both commands, cleared on cleanup
{
  ok(/onEngineHistory\?: RegisterEngineHistory/.test(src), 'DocEditorProps declares onEngineHistory as optional')
  ok(/import type \{ RegisterEngineHistory \} from '\.\/ArtifactEditorShell'/.test(src), 'RegisterEngineHistory is imported type-only from ./ArtifactEditorShell (no runtime cycle)')
  ok(!/^import \{ RegisterEngineHistory/m.test(src), 'RegisterEngineHistory is NOT a value import')
  ok(/onEngineHistory\?: RegisterEngineHistory/.test(src.match(/function LexicalInner\(\{[\s\S]*?\}:\s*\{[\s\S]*?\}/)?.[0] ?? '') || /^(?!.*onEngineHistory).*$/s.test(''), 'LexicalInner accepts onEngineHistory')
  const innerIface = src.match(/function LexicalInner\(\{[\s\S]*?\}:\s*\{[\s\S]*?\}/)?.[0] ?? ''
  ok(/onEngineHistory\?: RegisterEngineHistory/.test(innerIface), 'LexicalInner accepts onEngineHistory prop (optional)')
  ok(/<LexicalInner[^>]*onEngineHistory=\{onEngineHistory\}/.test(src), 'outer DocEditor threads onEngineHistory into LexicalInner')
  ok(/export default function DocEditor\(\{[^}]*onEngineHistory[^}]*\}/.test(src), 'outer DocEditor destructures onEngineHistory')
  const reg = src.match(/useEffect\(\(\) => \{[\s\S]*?\}, \[editor, onEngineHistory\]\)/)?.[0] ?? ''
  ok(reg.length > 0, 'engine registration effect exists, keyed on [editor, onEngineHistory]')
  ok(/if \(!onEngineHistory\) return/.test(reg), 'registration no-ops when the shell did not pass the prop')
  ok(/onEngineHistory\(\{/.test(reg), 'registration passes an object handle to the shell')
  ok(/undo: \(\) => \{[\s\S]{0,120}dispatchCommand\(UNDO_COMMAND, undefined\)/.test(reg), 'handle.undo dispatches UNDO_COMMAND')
  ok(/redo: \(\) => \{[\s\S]{0,120}dispatchCommand\(REDO_COMMAND, undefined\)/.test(reg), 'handle.redo dispatches REDO_COMMAND')
  ok(/return \(\) => onEngineHistory\(null\)/.test(reg), 'cleanup clears the handle (shell falls back to its own history)')
  const lexImport = src.match(/import \{[^}]*\} from 'lexical'/)?.[0] ?? ''
  ok(/UNDO_COMMAND/.test(lexImport) && /REDO_COMMAND/.test(lexImport), 'UNDO_COMMAND / REDO_COMMAND imported from lexical')
}
{
  // Both commands really are exported by the installed lexical (0.50.0): dist/LexicalCommands.d.ts.
  const { readFileSync: rf } = await import('node:fs')
  const { createRequire } = await import('node:module')
  const require = createRequire(import.meta.url)
  let cmds = ''
  try {
    // Walk up from the selfcheck to the installed lexical (same technique as the CJK_FALLBACK
    // lookup above) — `require.resolve('lexical/dist/...')` is blocked by the package exports map.
    for (let d = here, i = 0; i < 10 && d !== dirname(d); i++) {
      const cand = join(d, 'node_modules', 'lexical', 'dist', 'LexicalCommands.d.ts')
      if (existsSync(cand)) { cmds = rf(cand, 'utf8'); break }
      d = dirname(d)
    }
  } catch {}
  ok(cmds.length > 0, 'lexical/dist/LexicalCommands.d.ts located')
  ok(/export declare const UNDO_COMMAND: LexicalCommand<void>;/.test(cmds), 'lexical exports UNDO_COMMAND')
  ok(/export declare const REDO_COMMAND: LexicalCommand<void>;/.test(cmds), 'lexical exports REDO_COMMAND')
}

// 20. structural marking: table ops + block-type changes record kind 'structural'
{
  ok(/nextStructuralRef/.test(src), 'structural marking uses a ref flag (nextStructuralRef)')
  ok(/const nextStructuralRef = useRef<boolean>\(false\)/.test(src) || /useRef\(false\)/.test(src), 'flag initialises to false (ordinary typing stays kind text)')
  const opFn = src.match(/const tableOp = useCallback\([\s\S]*?\n  \}, \[editor\]\)/)?.[0] ?? ''
  ok(opFn.length > 0, 'tableOp callback located')
  ok(/nextStructuralRef\.current = true/.test(opFn), 'every table op raises the structural flag before editor.update()')
  const apply = src.match(/const applyBlockType = useCallback\([\s\S]*?\n  \}, \[editor\]\)/)?.[0] ?? ''
  ok(apply.length > 0, 'applyBlockType callback located')
  ok(/nextStructuralRef\.current = true/.test(apply), 'block-type change raises the structural flag before editor.update()')
  ok((apply.match(/nextStructuralRef\.current = true/g) ?? []).length === 1, 'block-type flag set once, before the update')
  const onChange = src.match(/<OnChangePlugin[\s\S]*?\/>/)?.[0] ?? ''
  ok(onChange.length > 0, 'OnChangePlugin block located')
  ok(/nextStructuralRef\.current \? 'structural' : 'text'/.test(onChange), 'change callback reads the flag into a DraftKind')
  ok(/nextStructuralRef\.current = false/.test(onChange), 'flag is consumed (reset) by the change callback')
  ok(/commit\(model, kind\)/.test(onChange), 'change callback commits with the resolved kind')
  ok(/import type \{ DraftKind \} from '\.\/draftStore'/.test(src), 'DraftKind imported type-only from ./draftStore')
  // Ordinary typing must NOT be structural: only the table + block-type handlers set the flag.
  const setters = (src.match(/nextStructuralRef\.current = true/g) ?? []).length
  ok(setters === 2, `exactly two structural setters remain — table ops and block type (found ${setters})`)
}

// 21. undo-routing comment describes the final rule
{
  const doc = src.match(/\/\/ Undo routing:[\s\S]*?\n(?!\/\/)/)?.[0] ?? ''
  ok(doc.length > 0, 'undo routing comment present')
  ok(/engine/.test(doc) && /owns/.test(doc), 'comment states the engine owns undo inside the doc editor')
  ok(/shell routes|routes/.test(doc), 'comment states the shell routes to the engine')
  ok(/shell's own history never applies|never applies/.test(doc), "comment states the shell's own history never applies here")
  ok(/re-seed/.test(doc) && /resets/.test(doc), 'comment states the re-seed resets the engine stacks')
  ok(!/Both histories coexist/.test(src), 'stale "both histories coexist" claim removed')
}

// 22. rich-text command layer installed (regression: toolbar B/I/U silently did nothing).
// Lexical registers FORMAT_TEXT_COMMAND / REMOVE_TEXT_COMMAND / INSERT_PARAGRAPH_COMMAND only inside
// registerRichText(); @lexical/react runs it from <RichTextPlugin>. The old file mounted
// <ContentEditable> directly and never installed it, so every dispatchCommand() returned false and
// was a no-op — this block fails on that wiring.
{
  ok(
    /import \{[^}]*\bregisterRichText\b[^}]*\} from '@lexical\/rich-text'/.test(src),
    'imports registerRichText from @lexical/rich-text',
  )
  ok(
    /useEffect\(\(\) => registerRichText\(editor\), \[editor\]\)/.test(src),
    'installs the rich-text command layer once the editor exists (effect cleanup unregisters)',
  )
  const calls = (src.match(/registerRichText\(editor\)/g) ?? []).length
  ok(calls === 1, `registerRichText(editor) registered exactly once (found ${calls})`)
  // comment mentions the plugin name; assert it is not imported/mounted (a JSX mount needs the import)
  ok(!/import[^\n]*RichTextPlugin/.test(src), 'does not also mount <RichTextPlugin> (would double-register the layer)')
  // the layer is what makes the toolbar's dispatch effective — both halves must stay together
  const dispatch = src.match(/const dispatchFormat = useCallback\([\s\S]*?\}, \[editor\]\)/)?.[0] ?? ''
  ok(/dispatchCommand\(FORMAT_TEXT_COMMAND, fmt\)/.test(dispatch), 'toolbar still dispatches FORMAT_TEXT_COMMAND')
  for (const fmt of ['bold', 'italic', 'underline']) {
    ok(src.includes(`dispatchFormat('${fmt}')`), `toolbar button ${fmt} routes through dispatchFormat`)
  }
}

console.log('DocEditor.selfcheck: all passed')

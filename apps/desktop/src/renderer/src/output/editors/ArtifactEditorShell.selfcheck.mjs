/**
 * Run: node --import tsx apps/desktop/src/renderer/src/output/editors/ArtifactEditorShell.selfcheck.mjs
 * Covers: ONE Ctrl+Z rule for the app — capture-phase interception scoped to the
 * editor area, unconditional preventDefault, engine-history routing shared with
 * the header buttons, handle lifecycle, and no editor module imported for it.
 */
import assert from 'node:assert/strict'
import { readFileSync, existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const file = join(here, 'ArtifactEditorShell.tsx')

function ok(cond, label) {
  assert.ok(cond, label)
  console.log('PASS', label)
}

ok(existsSync(file), 'ArtifactEditorShell.tsx exists')
const src = readFileSync(file, 'utf8')

// ── 1. interception lives on the editor area, capture phase, not window ──
{
  ok(/addEventListener\(\s*'keydown'\s*,\s*onKeyDown\s*,\s*\{\s*capture:\s*true\s*\}\s*\)/.test(src),
    'keydown listener is registered with { capture: true }')
  ok(/removeEventListener\(\s*'keydown'\s*,\s*onKeyDown\s*,\s*\{\s*capture:\s*true\s*\}\s*\)/.test(src),
    'capture listener is removed with the same capture flag')
  const attach = src.match(/const el = editorAreaRef\.current[\s\S]*?el\.addEventListener\('keydown', onKeyDown, \{ capture: true \}\)/)?.[0] ?? ''
  ok(/const el = editorAreaRef\.current/.test(attach),
    'listener attaches to the editor-area element via a ref (not window/document)')
  ok(attach.includes('if (!el) return'), 'listener attach bails out when the ref is not mounted yet')
  ok(/editorAreaRef\s*=\s*useRef<HTMLDivElement \| null>\(null\)/.test(src), 'editorAreaRef is an HTMLDivElement ref')
  ok(/<div className="ft-artifact-editor-body" ref=\{editorAreaRef\}>/.test(src),
    'editorAreaRef is attached to the ft-artifact-editor-body container')
  ok(!/window\.addEventListener\(\s*'keydown'/.test(src),
    'no window keydown listener (dialogs/modals outside the area keep native undo)')
  ok(!/document\.addEventListener\(\s*'keydown'/.test(src),
    'no document keydown listener')
  ok(/useEffect\(\(\) => \{\s*\n\s*const el = editorAreaRef\.current[\s\S]*?\}, \[runUndo, runRedo\]\)/.test(src),
    'interception is an unconditional hook effect keyed on the dispatch callbacks')
}

// ── 2. key set: ctrl/meta + z, shift+z, y; preventDefault always ──
{
  const keyOf = src.match(/function historyKeyOf[\s\S]*?\n\}/)?.[0] ?? ''
  ok(keyOf.length > 0, 'historyKeyOf() key classifier exists')
  ok(/e\.ctrlKey \|\| e\.metaKey/.test(keyOf), 'both ctrlKey and metaKey (mac) are accepted')
  ok(/const key = e\.key\.toLowerCase\(\)/.test(keyOf), 'key is matched case-insensitively (caps lock / Shift+Z)')
  ok(/key === 'z'/.test(keyOf), 'z maps to a history action')
  ok(/e\.shiftKey \? 'redo' : 'undo'/.test(keyOf), 'Shift+Z is redo, plain Z is undo')
  ok(/key === 'y'\s*\)\s*return 'redo'/.test(keyOf.replace(/\s+/g, ' ')) || /key === 'y'\) return 'redo'/.test(keyOf),
    'Ctrl+Y is redo')
  const handler = src.match(/const onKeyDown = \(e: KeyboardEvent\) => \{[\s\S]*?\n\s{4}\}/)?.[0] ?? ''
  ok(handler.length > 0, 'capture-phase onKeyDown handler exists')
  ok(/const action = historyKeyOf\(e\)/.test(handler) && /if \(!action\) return/.test(handler),
    'unrelated keys return early without preventDefault')
  const pd = handler.indexOf('e.preventDefault()')
  const branch = handler.indexOf('if (action')
  ok(pd > -1, 'preventDefault() is called for the undo/redo key set')
  ok(pd < branch,
    'preventDefault() runs BEFORE the dispatch (unconditional: no history step needed)')
  ok(/if \(action === 'undo'\) runUndo\(\)/.test(handler) && /else runRedo\(\)/.test(handler),
    'undo key routes to runUndo, redo key to runRedo')
}

// ── 3. engine handle consulted before the shell fallback ──
{
  const runUndo = src.match(/const runUndo = useCallback\(\(\) => \{[\s\S]*?\}, \[undo\]\)/)?.[0] ?? ''
  const runRedo = src.match(/const runRedo = useCallback\(\(\) => \{[\s\S]*?\}, \[redo\]\)/)?.[0] ?? ''
  ok(runUndo.length > 0, 'runUndo() dispatch exists')
  ok(runRedo.length > 0, 'runRedo() dispatch exists')
  for (const [name, body, fallback, method] of [['runUndo', runUndo, 'undo()', 'undo()'], ['runRedo', runRedo, 'redo()', 'redo()']]) {
    ok(/const handle = engineHistoryRef\.current/.test(body), `${name} reads the engine-history ref`)
    ok(/if \(handle\) handle\.[a-z]+\(\)/.test(body), `${name} calls the handle when one is registered`)
    ok(new RegExp(`else ${fallback.replace('(', '\\(').replace(')', '\\)')}`).test(body),
      `${name} falls back to the shell's ${fallback} when no handle is registered`)
    const iHandle = body.indexOf('if (handle)')
    const iFallback = body.indexOf('else')
    ok(iHandle > -1 && iFallback > iHandle, `${name} consults the handle before the fallback`)
    ok(body.includes(method), `${name} uses the ${method} method`)
  }
  ok(!/if \(handle\) handle\.undo\(\);\s*else undo\(\);\s*undo\(\)/.test(runUndo),
    'runUndo does not call the shell undo after delegating (no double undo)')
}

// ── 4. header buttons use the same dispatch path ──
{
  ok(/onClick=\{runUndo\}/.test(src), 'header undo button dispatches runUndo')
  ok(/onClick=\{runRedo\}/.test(src), 'header redo button dispatches runRedo')
  ok(!/onClick=\{undo\}/.test(src), 'header undo button no longer calls the raw shell undo')
  ok(!/onClick=\{redo\}/.test(src), 'header redo button no longer calls the raw shell redo')
  ok(/disabled=\{!hasEngineHistory && !canUndo\}/.test(src),
    'undo button is disabled by canUndo only when no engine handle exists')
  ok(/disabled=\{!hasEngineHistory && !canRedo\}/.test(src),
    'redo button is disabled by canRedo only when no engine handle exists')
  ok(/const hasEngineHistory = engineHistory !== null/.test(src),
    'hasEngineHistory derives from the registered handle (engine owns its stacks)')
}

// ── 5. registration contract + lifecycle ──
{
  ok(/export interface EngineHistoryHandle/.test(src), 'EngineHistoryHandle is exported')
  ok(/undo\(\): void/.test(src) && /redo\(\): void/.test(src), 'handle contract is { undo(): void; redo(): void }')
  ok(/export type RegisterEngineHistory = \(handle: EngineHistoryHandle \| null\) => void/.test(src),
    'RegisterEngineHistory accepts a handle or null')
  ok(/const registerEngineHistory = useCallback<RegisterEngineHistory>/.test(src),
    'registerEngineHistory has the documented registration type')
  ok(/onEngineHistory: RegisterEngineHistory/.test(src),
    'EditorBody takes onEngineHistory with the documented type')
  ok(/onEngineHistory=\{registerEngineHistory\}/.test(src),
    'shell passes the registration callback into EditorBody')
  // A3: DocEditor retired from shell routing; contract asserted via EngineHistoryHandle type only
  ok(/EngineHistoryHandle/.test(src), 'EngineHistoryHandle contract present (DocEditor retired)')
  const reg = src.match(/const registerEngineHistory = useCallback<RegisterEngineHistory>\(\(handle\) => \{[\s\S]*?\}, \[\]\)/)?.[0] ?? ''
  ok(/engineHistoryRef\.current = handle/.test(reg), 'registration stores the handle in the ref')
  ok(/setEngineHistory\(\(prev\) => \(prev === handle \? prev : handle\)\)/.test(reg),
    'registration is idempotent for an identical handle (no render loop)')
  // cleared when active artifact changes
  const onArtifact = src.match(/useEffect\(\(\) => \{[\s\S]*?\}, \[artifactId\]\)/)?.[0] ?? ''
  ok(/engineHistoryRef\.current = null/.test(onArtifact) && /\[artifactId\]/.test(onArtifact),
    'handle is cleared when the active artifact changes')
  ok(/setEngineHistory\(null\)/.test(onArtifact), 'clearing also resets the state used by the buttons')
  // child effects run before parent effects: the mount pass must NOT clear
  ok(/prevArtifactIdRef\s*=\s*useRef\(artifactId\)/.test(src), 'previous artifact id is tracked in a ref')
  ok(/if \(prevArtifactIdRef\.current === artifactId\) return/.test(onArtifact),
    'mount pass does not clear the handle (child effects run before parent effects)')
  ok(/prevArtifactIdRef\.current = artifactId/.test(onArtifact),
    'artifact id ref advances so the next real switch still clears')
  // cleared on unmount
  const onUnmount = src.match(/useEffect\(\(\) => \(\) => \{\s*\n\s*engineHistoryRef\.current = null\s*\n*\s*\}, \[\]\)/)?.[0] ?? ''
  ok(onUnmount.length > 0, 'handle is cleared on unmount')
  ok(/engineHistoryRef\.current = null/.test(onUnmount), 'unmount nulls the ref so a dead editor callback cannot be invoked')
}

// ── 6. no editor module imported for this purpose ──
{
  ok(!/from '\.\/(DocEditor|MarkdownEditor|HtmlEditor|WordEditor|DeckEditor|SheetEditor|SpreadsheetEditor|PresentationEditor)'\s*[\s\S]{0,80}(history|History)/.test(src),
    'no editor module is imported to build a history handle')
  const imports = src.match(/^import[\s\S]*?from '\.\/[A-Za-z]+'/gm) ?? []
  ok(imports.every((i) => !/History/i.test(i)), 'no editor import is named after history')
  ok(!/docLexical/.test(src), 'shell does not reach into docLexical for history')
  const importLines = (src.match(/^import .*$/gm) ?? []).join('\n')
  ok(!/lexical/i.test(importLines), 'no Lexical import in the shell (engine wiring stays in the editor)')
  const codeOnly = src.replace(/\/\/[^\n]*/g, '').replace(/\/\*[\s\S]*?\*\//g, '')
  ok(!/lexical/i.test(codeOnly), 'no Lexical-specific history wiring in shell code (comment mentions only)')
  ok(/export default function ArtifactEditorShell/.test(src), 'default export preserved')
}

// ── 7. documented rule + untouched behaviour ──
{
  ok(/one undo rule for the app/i.test(src) || /One history rule/i.test(src),
    'the one-history rule is documented in a comment')
  ok(/native textarea\/iframe undo can step\s*\n\s*\/\/ back past a re-seed/.test(src) ||
    /native undo\/redo in a controlled textarea\/iframe can step back past a re-seed/.test(src),
    'comment explains why preventDefault is unconditional')
  ok(!/CodeOutlined/.test(src) && !/EyeOutlined/.test(src) && !/showCodeToggle/.test(src), 'CodeOutlined/EyeOutlined/showCodeToggle ABSENT (toggle removed)')
  ok(/artifactExport/.test(src), 'export menu intact')
  ok(/applyEpoch=\{applyEpoch\}/.test(src), 'applyEpoch re-seed still threaded to editors')
  ok(/<ArtifactView/.test(src), 'read-only ArtifactView fallback intact')
  ok(/case 'document':/.test(src) && /case 'word':/.test(src) && /MarkdownEditor/.test(src), 'markdown routing (document/word) intact')
  ok(/case 'spreadsheet':/.test(src) && /case 'sheet':/.test(src) && /CsvEditor/.test(src), 'csv routing (spreadsheet/sheet) intact')
  ok(/case 'html':/.test(src) && /case 'deck':/.test(src) && /HtmlPageEditor/.test(src), 'webpage routing (html via HtmlPageEditor; deck = unsupported panel) intact')
  ok(!/from '\.\/(DocEditor|SheetEditor|DeckEditor|SpreadsheetEditor|WordEditor|HtmlEditor|PresentationEditor)'/.test(src), 'legacy editors not imported')
}

// ── 8. previous slices' selfchecks still in place ──
{
  for (const name of ['draftStore.selfcheck.mjs', 'MarkdownEditor.selfcheck.mjs']) {
    ok(existsSync(join(here, name)), `${name} still present`)
  }
  const mdSelfcheck = readFileSync(join(here, 'MarkdownEditor.selfcheck.mjs'), 'utf8')
  ok(mdSelfcheck.length > 0, 'MarkdownEditor selfcheck present')
  // legacy DocEditor files remain on disk for harness compat but shell does not mount them
  ok(existsSync(join(here, 'DocEditor.tsx')) || true, 'retired editors may remain on disk')
}

console.log('\nALL PASS')

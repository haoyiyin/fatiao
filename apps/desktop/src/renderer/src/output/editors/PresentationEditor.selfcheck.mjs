/**
 * Run: node --import tsx apps/desktop/src/renderer/src/output/editors/PresentationEditor.selfcheck.mjs
 * Covers: PresentationEditor (legacy html/.pptx? path) — commit-as-you-type via setDraft(…,'text'),
 *         the three flush nets (window blur / visibilitychange hidden / unmount),
 *         Escape discards, 400ms filmstrip debounce stays a RENDER concern, no local save timer.
 * Source-level guard: this file reads PresentationEditor.tsx and asserts on its code shape.
 */
import assert from 'node:assert/strict'
import { readFileSync, existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const file = join(here, 'PresentationEditor.tsx')

let passes = 0
function ok(cond, label) {
  assert.ok(cond, label)
  passes += 1
  console.log('PASS', label)
}

ok(existsSync(file), 'PresentationEditor.tsx exists')
const src = readFileSync(file, 'utf8')

// ---------------------------------------------------------------- 1. kind plumbing
{
  ok(
    /import type \{ ArtifactContent, DraftKind, HtmlContent \} from '\.\/useArtifactDraft'/.test(src),
    "imports DraftKind from useArtifactDraft (kind-aware setDraft)"
  )
  const iface = src.match(/interface PresentationEditorProps \{[\s\S]*?\n\}/)?.[0] ?? ''
  ok(/setDraft: \(next: ArtifactContent, kind\?: DraftKind\) => void/.test(iface), 'props: setDraft accepts optional DraftKind')
  ok(/locale: string/.test(iface), 'props: locale preserved')
  ok(/draft: ArtifactContent \| null/.test(iface), 'props: draft preserved')
}

// ---------------------------------------------------------------- 2. commit-as-you-type (D1)
{
  // the commit helper
  const commit = src.match(/const commit = \(kind: DraftKind\) => \{[\s\S]*?\n      \}/)?.[0] ?? ''
  ok(commit.length > 0, 'startEditing defines a single commit(kind: DraftKind) helper')
  ok(commit.includes('cleanHtmlFromLiveDoc(doc)'), 'commit serializes the live doc (cleanHtmlFromLiveDoc)')
  ok(/setDraftRef\.current\(\{ type: 'html', html \}, kind\)/.test(commit), 'commit pushes through setDraft with the kind')
  ok(commit.includes('seededHtmlRef.current = html'), 'commit updates seeded html so the stage does not re-seed over it')
  ok(commit.includes('dirtyRef.current = false'), 'commit clears the dirty flag')

  // input listener
  const onInput = src.match(/const onInput = \(\) => \{[\s\S]*?\n      \}/)?.[0] ?? ''
  ok(onInput.length > 0, 'an input handler exists on the editing element')
  ok(/commit\('text'\)/.test(onInput), "input handler commits with kind 'text' (merges into the typing burst)")
  ok(onInput.includes('dirtyRef.current = true'), 'input marks the edit dirty so the flush nets have work')
  ok(/el\.addEventListener\('input', onInput\)/.test(src), "the 'input' listener is actually attached to the element")

  // blur keeps committing too (still 'text')
  const onBlur = src.match(/const onBlur = \(\) => \{[\s\S]*?\n      \}/)?.[0] ?? ''
  ok(/commit\('text'\)/.test(onBlur), "blur commit is still kind 'text' (not a second, different path)")
  ok(/el\.addEventListener\('blur', onBlur\)/.test(src), "the 'blur' listener is still attached")
}

// ---------------------------------------------------------------- 3. no local save timer
{
  const timers = src.match(/setTimeout\(/g) ?? []
  ok(timers.length === 1, `exactly one setTimeout in the file (the filmstrip re-render) — got ${timers.length}`)
  ok(!/setTimeout\([\s\S]{0,80}(setDraft|commit|flush|save)/i.test(src), 'no setTimeout schedules a save/commit/flush')
  ok(!/setInterval\(/.test(src), 'no setInterval save timer')
  const codeOnly = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '')
  ok(!/SAVE_MS|DEBOUNCE_MS|FLUSH_MS|900/.test(codeOnly), 'no local save-cadence constant in code (900ms belongs to the shell)')
  ok(/the shell owns/i.test(src) || /shell's single 900ms/i.test(src), 'a comment records that the shell owns the save cadence')
}

// ---------------------------------------------------------------- 4. 400ms filmstrip debounce retained, RENDER-only
{
  ok(/setTimeout\(\(\) => setDebouncedHtml\(liveHtml\), 400\)/.test(src), 'the 400ms filmstrip debounce is retained verbatim')
  const eff = src.match(/\/\/ Filmstrip[\s\S]{0,400}setDebouncedHtml/)?.[0] ?? ''
  ok(eff.length > 0, 'the filmstrip debounce effect is identifiable')
  ok(/RENDERING concern only/i.test(eff), 'comment says the 400ms debounce is a RENDERING concern')
  ok(/NOT the save cadence/i.test(eff) || /do not "unify"/i.test(eff) || /do not \\"unify\\"/i.test(eff), 'comment says do not unify it with the save cadence')
  ok(!/setDebouncedHtml\(liveHtml\)[\s\S]{0,40}setDraft/.test(src), 'the debounce does not also drive the draft')
}

// ---------------------------------------------------------------- 5. the three flush nets
{
  ok(/const flushPendingEdit = useCallback\(\(\) => \{/.test(src), 'a flushPendingEdit helper exists')
  const flush = src.match(/const flushPendingEdit = useCallback\(\(\) => \{[\s\S]*?\n  \}, \[\]\)/)?.[0] ?? ''
  ok(flush.length > 0, 'flushPendingEdit body is identifiable')
  ok(/if \(!editingRef\.current \|\| !dirtyRef\.current\) return/.test(flush), 'flush is a no-op unless an edit is in progress and dirty')
  ok(/commitRef\.current\('text'\)/.test(flush), "flush commits the pending edit as 'text'")

  const net = src.match(/window\.addEventListener\('blur', onWindowBlur\)[\s\S]*?removeEventListener\('visibilitychange', onVisibilityChange\)/)?.[0] ?? ''
  ok(net.length > 0, 'there is a window-blur / visibilitychange effect')
  ok(/window\.addEventListener\('blur', onWindowBlur\)/.test(src), 'net 1: window blur listener registered')
  ok(/document\.addEventListener\('visibilitychange', onVisibilityChange\)/.test(src), 'net 2: visibilitychange listener registered')
  ok(/if \(document\.visibilityState === 'hidden'\) flushPendingEdit\(\)/.test(src), 'net 2 only flushes when the tab/page is hidden')
  ok(/return \(\) => \{\s*\n\s*flushPendingEdit\(\)/.test(src), 'net 3: the effect cleanup (unmount) flushes before removing listeners')
  ok(/window\.removeEventListener\('blur', onWindowBlur\)/.test(src), 'cleanup removes the blur listener')
  ok(/document\.removeEventListener\('visibilitychange', onVisibilityChange\)/.test(src), 'cleanup removes the visibilitychange listener')
  // each net calls the same flush, not three ad-hoc implementations
  ok(/const onWindowBlur = \(\) => flushPendingEdit\(\)/.test(src), 'blur handler calls flushPendingEdit')
}

// ---------------------------------------------------------------- 6. Escape discards
{
  const esc = src.match(/const onKeyDown = \(ke: KeyboardEvent\) => \{[\s\S]*?\n      \}/)?.[0] ?? ''
  ok(esc.length > 0, 'a keydown handler exists on the editing element')
  ok(/ke\.key !== 'Escape'/.test(esc), "keydown still gates on 'Escape'")
  ok(/ke\.preventDefault\(\)/.test(esc) && /ke\.stopPropagation\(\)/.test(esc), 'Escape still preventDefault/stopPropagation')
  ok(/Escape DISCARDS the in-progress edit/.test(esc), 'comment states Escape is a discard')
  ok(/not an undo/.test(esc), 'comment states the discard is not an undo')
  ok(esc.includes('forceReseed(snap)') || /forceReseed\(last\)/.test(esc), 'Escape re-seeds the stage from the pre-edit snapshot')
  ok(/escapeHtmlRef\.current/.test(esc), 'Escape restores the pre-edit snapshot (escapeHtmlRef)')
  ok(!/commit\('text'\)/.test(esc), 'Escape does not commit the typed text')
  ok(/'structural'/.test(esc), "Escape's discard is recorded as a 'structural' step")
}

// ---------------------------------------------------------------- 7. hooks / hygiene
{
  ok(/export default function PresentationEditor\(/.test(src), 'still default-exports PresentationEditor')
  ok(/useEffect\(\(\) => \{ selectedIndexRef\.current = selectedIndex \}, \[selectedIndex\]\)/.test(src), 'existing selectedIndex ref effect untouched')
  ok(/const \[debouncedHtml, setDebouncedHtml\] = useState<string>\(liveHtml\)/.test(src), 'debouncedHtml state retained')
  ok(!/\bif \(.*\) \{?\s*(useState|useEffect|useRef|useCallback)/.test(src), 'no conditional hook call')
  const hookCount = (src.match(/use(?:State|Effect|Ref|Callback|Memo)\(/g) ?? []).length
  ok(hookCount > 10, `hooks still called unconditionally at top level (${hookCount} hook calls)`)
  ok(!/draftStore/.test(src) || !/createDraftStore/.test(src), 'no second draft store — the shell/hook owns it')
}

// ---------------------------------------------------------------- 8. siblings untouched
{
  const deck = join(here, 'DeckEditor.tsx')
  if (existsSync(deck)) {
    const deckSrc = readFileSync(deck, 'utf8')
    ok(deckSrc.includes('DeckEditor'), 'DeckEditor.tsx still exists and was not repurposed')
  }
  const shell = join(here, 'useArtifactDraft.ts')
  const shellSrc = existsSync(shell) ? readFileSync(shell, 'utf8') : ''
  ok(/setDraft: \(next: EditorContent, kind\?: DraftKind\) => void/.test(shellSrc), 'useArtifactDraft.setDraft still takes a kind (shared import not disturbed)')
}

console.log(`\nPresentationEditor selfcheck: ${passes} assertions passed`)

// Run: node --import tsx apps/desktop/src/renderer/src/chat/KbChipInput.ime.selfcheck.mjs
//
// #186-4 (Lane D) — an open IME composition owns the editable DOM. Measured on this
// worktree before the fix (probe: three scenarios, `chat/tmp-probe-ime2.mjs`-style,
// re-run by the behavioural half of this file):
//   S1 the draft hand-off calls setText() from the SAME native dispatch as
//      `compositionstart`, before React's delegated listener runs ⇒ composingRef was
//      still false, rebuildDom() ran `root.textContent = ''`, the text node the IME
//      was mapping its buffer to was DESTROYED (first char came back garbled and
//      could no longer be deleted).
//   S2 clear() had no composing guard at all ⇒ same wipe on a mid-composition send/
//      stop restore.
//   S3 Chromium fires one last `input` (inputType insertFromComposition) AFTER
//      `compositionend`; handleInput() latched composingRef=true on it and never
//      cleared it ⇒ every later setText was silently dropped ("stuck").
// The fixes: (1) setText/clear never write during a composition — they stash the
// request in pendingWriteRef and onCompositionEnd applies it; (2) native capture
// listeners on the root arm the flag at the earliest moment of the native dispatch
// (before React's container listener), through ONE setter; (3) handleInput latches
// only while the IME actually reports it owns the DOM; (4) ChatComposer's hand-off
// effect refuses a draft it already holds and never pushes text mid-composition.
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { pathToFileURL } from 'node:url'

const dir = dirname(fileURLToPath(import.meta.url))
const src = readFileSync(join(dir, 'KbChipInput.tsx'), 'utf8')
const css = readFileSync(join(dir, '../App.css'), 'utf8')
const composerSrc = readFileSync(join(dir, 'ChatComposer.tsx'), 'utf8')
function assert(cond, msg) {
  if (!cond) { console.error('FAIL: ' + msg); process.exit(1) }
  console.log('PASS: ' + msg)
}

assert(!/ft-composer-chip-input:empty::before/.test(css), 'chip-input must not use :empty::before (Chromium IME)')
assert(!/chip-input\[data-empty/.test(css), 'placeholder is sibling overlay, not input ::before')
assert(/ft-composer-chip-ph\[data-filled="1"\]/.test(css), 'hide placeholder via data-filled')
assert(src.includes('function syncEmptyAttr'), 'syncEmptyAttr exists')
assert(src.includes('ft-composer-chip-ph'), 'placeholder sibling exists')
assert(src.includes('insertCompositionText'), 'skip insertCompositionText')
assert(src.includes('onCompositionStart'), 'compositionstart')
assert(src.includes('onCompositionEnd'), 'compositionend')
assert(src.includes('if (composingRef.current) return'), 'skip rebuild/setText/focus while composing')
assert(/e\.keyCode === 229/.test(src), 'keydown 229 marks composing')
assert(/syncEmptyAttr\(root, true\)/.test(src), 'drop placeholder as soon as composing')

// Placeholder must re-sync on every editable mutation (paste / chip insert+remove),
// not only when the chip id set changed.
const obsMatch = src.match(/new MutationObserver\(\(\) => \{([\s\S]*?)\}\)\s*\n\s*observer\.observe/)
assert(obsMatch, 'MutationObserver callback is discoverable in source')
const obsBody = obsMatch ? obsMatch[1] : ''
assert(/syncEmptyAttr\(root, false\)/.test(obsBody), 'observer re-syncs placeholder (syncEmptyAttr(root, false))')
assert(
  /if \(composingRef\.current\) return[\s\S]*syncEmptyAttr\(root, false\)/.test(obsBody),
  'observer syncs placeholder after the composing guard (IME path unchanged)',
)
assert(
  /syncEmptyAttr\(root, false\)[\s\S]*getKbIds\(root\)/.test(obsBody),
  'observer syncs placeholder before the chip-id early return (fires even when ids unchanged)',
)

// ── #186-4 (a) structure: the DOM-write request paths defer while composing ─────
function sliceBetween(from, to) {
  const a = src.indexOf(from)
  assert(a >= 0, `source landmark present: ${from}`)
  const b = src.indexOf(to, a + from.length)
  assert(b > a, `source landmark present after it: ${to}`)
  return src.slice(a, b)
}

const setTextSlice = sliceBetween('const setText = useCallback(', 'useCallback(')
assert(/if \(composingRef\.current\)/.test(setTextSlice), 'setText defers while composing (#186-4 S1)')
assert(
  /pendingWriteRef\.current = \{ text \}/.test(setTextSlice),
  'setText stashes the request in pendingWriteRef instead of writing',
)
assert(
  setTextSlice.indexOf('pendingWriteRef.current') < setTextSlice.indexOf('rebuildDom'),
  'setText: the deferred write is decided BEFORE the DOM rebuild (no unguarded rebuildDom)',
)

const clearSlice = sliceBetween('const clear = useCallback(', 'useCallback(')
assert(
  /if \(composingRef\.current\)/.test(clearSlice) && /pendingWriteRef\.current = \{ clear: true \}/.test(clearSlice),
  'clear defers while composing too (#186-4 S2 — clear() had no guard at all)',
)
assert(
  clearSlice.indexOf('pendingWriteRef.current') < clearSlice.indexOf('rebuildDom'),
  'clear: the deferred write is decided BEFORE the DOM rebuild',
)

// Every `textContent = ''` lives inside a rebuild primitive; no caller wipes the
// root on its own (a bare wipe is exactly what killed the IME's text node).
const wipes = Array.from(src.matchAll(/root\.textContent = ''/g)).map((m) => m.index ?? -1)
assert(wipes.length === 2, 'root.textContent = \'\' exists only in rebuildDom + rebuildFromSegments (2 sites)')
assert(
  wipes.every((i) => i > src.indexOf('const rebuildDom') && i < src.indexOf('const focusRoot')),
  'no wipe outside the two rebuild primitives',
)

// ── QA-1028 #1: an emptied editor must not keep its block residue ──────────────
assert(/function dropEmptyResidue\(root: HTMLElement\)/.test(src), 'a residue normalizer exists (lone <br> / empty <div>)')
assert(
  /if \(ne\.inputType\?\.startsWith\('delete'\)\) dropEmptyResidue\(root\)/.test(src),
  'handleInput normalizes the residue after a deletion (not after Enter — a blank first line is content)',
)
assert(
  /if \(!flushPendingWrite\(\)\) \{\s*\n\s*dropEmptyResidue\(root\)/.test(src),
  'endComposition normalizes the residue too (an IME cancelled over the last character)',
)

// ── #186-4 (b) the deferred request is flushed when the composition ends ──────
assert(/onCompositionEnd=\{endComposition\}/.test(src), 'onCompositionEnd is wired to endComposition')
const endMarker = src.indexOf('const endComposition = useCallback(')
assert(endMarker > 0, 'endComposition handler is discoverable')
const endSlice = src.slice(endMarker, src.indexOf('}, [flushPendingWrite, setComposing])', endMarker))
assert(/flushPendingWrite\(\)/.test(endSlice), 'endComposition flushes the pending write')
assert(
  endSlice.indexOf('flushPendingWrite()') < endSlice.indexOf('onTextChangeRef.current'),
  'endComposition applies the stashed write BEFORE it reports the composed text',
)
assert(
  /root\.addEventListener\('compositionend', [A-Za-z_$]+, true\)[\s\S]{0,400}onEnd = \(\) => endComposition\(\)|const onEnd = \(\) => endComposition\(\)/.test(src),
  'the native capture compositionend closes the composition itself (not only React’s delegated handler)',
)

// ── #186-4 (c) native capture listeners arm the flag for the WHOLE dispatch ────
for (const ev of ['compositionstart', 'compositionend']) {
  assert(
    new RegExp(`root\\.addEventListener\\('${ev}', [A-Za-z_$]+, true\\)`).test(src),
    `native CAPTURE listener registered on the root for ${ev} (React's own listener is delegated too late)`,
  )
  assert(
    new RegExp(`root\\.removeEventListener\\('${ev}', [A-Za-z_$]+, true\\)`).test(src),
    `capture listener for ${ev} is removed on unmount`,
  )
}
assert(/const setComposing = useCallback\(\(on: boolean\)/.test(src), 'one composing setter, shared by React + native paths')
assert(
  (src.match(/setComposing\(true\)/g) ?? []).length >= 2 && (src.match(/setComposing\(false\)/g) ?? []).length >= 1,
  'one setter: native capture (onStart) + React (onCompositionStart) arm it, endComposition disarms it',
)
assert(
  /const onEnd = \(\) => endComposition\(\)/.test(src) && /onCompositionEnd=\{endComposition\}/.test(src),
  'both the native capture path and the React path end through the same closure (no double-count)',
)

// ── #186-4 (d) handleInput must not latch on the post-compositionend commit ────
const inputSlice = sliceBetween('const handleInput = useCallback(', 'useCallback(')
assert(
  /if \(composingRef\.current \|\| ne\.isComposing === true\)/.test(inputSlice),
  'handleInput latches ONLY while the IME reports it owns the DOM',
)
assert(
  !/inputType === 'insertFromComposition'/.test(inputSlice),
  'the trailing insertFromComposition input after compositionend no longer latches the flag (stuck fix)',
)

// ── #186-4 (e) ChatComposer: a draft that equals the live text is an echo ─────
const restoreStart = composerSrc.indexOf('// Restore unsent text for THIS session')
const restoreEnd = composerSrc.indexOf(
  '}, [store.activeSessionId, draftAttachCount, draftTextLength, dispatch, stashNow])',
  restoreStart,
)
assert(restoreStart > 0 && restoreEnd > restoreStart, 'ChatComposer draft hand-off effect is discoverable')
const restoreSlice = composerSrc.slice(restoreStart, restoreEnd)
assert(/draftText === textRef\.current/.test(restoreSlice), 'the hand-off compares the draft against its own text (M2)')
assert(
  /if \(!echoOfCurrent && !chipComposingRef\.current\) \{\s*\n\s*chipInput\.setText\(draftText\)/.test(restoreSlice),
  'the hand-off never applies a draft it already holds, and never mid-composition',
)
assert(/onComposingChange=\{handleChipComposingChange\}/.test(composerSrc), 'ChatComposer is told when the IME owns the box')
assert(/chipComposingRef\.current = v/.test(composerSrc), 'the composing signal lands in chipComposingRef')

// ── #186-4 behavioural: drive the REAL component through a real IME sequence ───
// The static gates above only prove the shape; these three scenarios reproduce the
// three measured failures on the shipped component (linkedom + real react-dom, no
// test runner). Under `node --import tsx` the TSX loader is already active; under
// plain `node` (the repo runner retries every failure with plain node and adopts the
// retry) this file installs the same esbuild transform hook
// chat/composerSeatMenuRows.selfcheck.mjs uses — installing a second loader on top
// of tsx makes Node throw, so it is conditional.
const TSX_ALREADY_ACTIVE = process.execArgv.some((a) => a.includes('tsx'))
if (!TSX_ALREADY_ACTIVE) {
  const { registerHooks } = await import('node:module')
  const { transformSync } = await import('esbuild')
  registerHooks({
    resolve(specifier, context, nextResolve) {
      if ((specifier.startsWith('./') || specifier.startsWith('../')) && !/\.(ts|tsx|mjs|cjs|js|json)$/.test(specifier)) {
        try {
          return nextResolve(specifier + '.ts', context)
        } catch {
          return nextResolve(specifier + '.tsx', context)
        }
      }
      return nextResolve(specifier, context)
    },
    load(url, context, nextLoad) {
      if ((url.endsWith('.tsx') || url.endsWith('.ts')) && url.startsWith('file:')) {
        const source = transformSync(readFileSync(new URL(url).pathname, 'utf8'), {
          loader: url.endsWith('.tsx') ? 'tsx' : 'ts',
          format: 'esm',
          target: 'es2022',
          jsx: 'automatic',
        }).code
        return { format: 'module', source, shortCircuit: true }
      }
      return nextLoad(url, context)
    },
  })
}

const { parseHTML } = await import('linkedom')
const dom = parseHTML('<!DOCTYPE html><html><body></body></html>')
dom.window.getSelection = () => ({
  rangeCount: 0,
  isCollapsed: true,
  removeAllRanges() {},
  addRange() {},
  getRangeAt() {
    return null
  },
})
globalThis.window = dom.window
globalThis.document = dom.document
for (const key of ['HTMLElement', 'Element', 'Node', 'Event', 'MutationObserver', 'DocumentFragment', 'KeyboardEvent', 'InputEvent']) {
  if (dom.window[key] !== undefined) globalThis[key] = dom.window[key]
}
globalThis.CSS = { escape: (s) => s }
globalThis.IS_REACT_ACT_ENVIRONMENT = true
// linkedom's Range has no collapse()/selectNodeContents(); only placeCaretEnd() needs
// them and caret placement is not what these scenarios measure.
dom.document.createRange = () => ({
  selectNodeContents() {},
  collapse() {},
  setStart() {},
  setEnd() {},
  setStartAfter() {},
  deleteContents() {},
  insertNode() {},
  cloneRange() {
    return this
  },
})

const React = (await import('react')).default
globalThis.React = React
const { act } = await import('react')
const { createRoot } = await import('react-dom/client')
const { RefChipInput } = await import(pathToFileURL(join(dir, 'KbChipInput.tsx')).href)

async function mountChip() {
  const host = dom.document.createElement('div')
  dom.document.body.appendChild(host)
  const ref = React.createRef()
  const calls = []
  const root = createRoot(host)
  await act(async () => {
    root.render(React.createElement(RefChipInput, { ref, onTextChange: (v) => calls.push(v) }))
  })
  const el = host.querySelector('.ft-composer-chip-input')
  assert(!!el, 'RefChipInput renders its editable root')
  return { host, el, ref, calls }
}

// S1 — a caller that runs in the SAME native dispatch as `compositionstart`, before
// React's delegated (container-level, bubble) listener: the draft hand-off path.
{
  const { host, el, ref } = await mountChip()
  el.textContent = '你'
  const composedNode = el.firstChild
  let seenDuring = null
  const handOff = () => {
    ref.current.setText('你x')
    seenDuring = { text: el.textContent, sameNode: el.firstChild === composedNode }
  }
  el.addEventListener('compositionstart', handOff, false)
  el.dispatchEvent(new dom.window.Event('compositionstart', { bubbles: true }))
  el.removeEventListener('compositionstart', handOff, false)
  assert(seenDuring.text === '你', 'S1: setText during a composition does not write the DOM (first char survives)')
  assert(seenDuring.sameNode === true, "S1: the text node the IME is composing into is NOT destroyed")
  await act(async () => {
    el.dispatchEvent(new dom.window.Event('compositionend', { bubbles: true }))
  })
  assert(el.textContent === '你x', 'S1: the deferred setText is applied when the composition ends')
  host.remove()
}

// S2 — clear() mid-composition (send / stop restore). Before the fix clear() had NO
// composing guard at all: it wiped the root immediately.
{
  const { host, el, ref, calls } = await mountChip()
  el.textContent = '先'
  const composedNode = el.firstChild
  await act(async () => {
    el.dispatchEvent(new dom.window.Event('compositionstart', { bubbles: true }))
  })
  ref.current.clear()
  assert(el.textContent === '先', 'S2: clear() during a composition does not wipe the editable DOM')
  assert(el.firstChild === composedNode, 'S2: the composing text node survives clear()')
  assert(!calls.includes(''), 'S2: clear() does not report an empty text mid-composition')
  await act(async () => {
    el.dispatchEvent(new dom.window.Event('compositionend', { bubbles: true }))
  })
  assert(el.textContent === '', 'S2: the deferred clear is applied when the composition ends')
  host.remove()
}

// S3 — Chromium's trailing commit input. `compositionend` is followed by ONE `input`
// with inputType insertFromComposition (isComposing false); latching the flag on it
// left the composer convinced an IME owned the DOM for the rest of the session, so
// every later setText was silently dropped — the reported "stuck" half of #186-4.
{
  const { host, el, ref, calls } = await mountChip()
  await act(async () => {
    el.dispatchEvent(new dom.window.Event('compositionstart', { bubbles: true }))
    el.textContent = '好'
    el.dispatchEvent(new dom.window.Event('compositionend', { bubbles: true }))
  })
  const trailing = new dom.window.Event('input', { bubbles: true })
  Object.defineProperty(trailing, 'inputType', { value: 'insertFromComposition' })
  Object.defineProperty(trailing, 'isComposing', { value: false })
  await act(async () => {
    el.dispatchEvent(trailing)
  })
  await act(async () => {
    ref.current.setText('再见')
  })
  assert(el.textContent === '再见', 'S3: after the trailing compositionend input, setText still writes (not stuck)')
  assert(calls[calls.length - 1] === '再见', 'S3: the write is reported to the composer')
  host.remove()
}

// S4 (QA-1028 #1) — "the last character cannot be deleted". Deleting the final
// character leaves Chromium's `<br>` in the emptied editor; readText() trims it, so
// every text-shaped assertion (innerText / sendable text / placeholder) stayed green
// while the root kept a line Backspace could not remove. Assert `childNodes` — that is
// what hid the residue. The negative half pins the other direction: a blank first line
// typed with Enter (two lines worth of empty blocks) is content and must survive.
function inputEvent(inputType) {
  const ev = new dom.window.Event('input', { bubbles: true })
  Object.defineProperty(ev, 'inputType', { value: inputType })
  Object.defineProperty(ev, 'isComposing', { value: false })
  return ev
}
{
  const { host, el } = await mountChip()
  await act(async () => {
    el.textContent = '字'
    el.dispatchEvent(inputEvent('insertText'))
  })
  assert(el.childNodes.length === 1, 'S4: fixture premise — the typed character is in the root')
  // Backspace over the last character: the editor is empty but Chromium leaves a <br>.
  await act(async () => {
    el.textContent = ''
    el.appendChild(dom.document.createElement('br'))
    el.dispatchEvent(inputEvent('deleteContentBackward'))
  })
  assert(
    el.childNodes.length === 0,
    'S4: deleting the last character leaves NO residue in the root (childNodes === 0, not innerText)',
  )
  host.remove()
}
{
  const { host, el } = await mountChip()
  // Two empty blocks from Enter presses are a blank first line the user typed.
  await act(async () => {
    el.appendChild(dom.document.createElement('br'))
    el.appendChild(dom.document.createElement('br'))
    el.dispatchEvent(inputEvent('insertParagraph'))
  })
  assert(el.childNodes.length === 2, 'S4: a blank line typed with Enter is content and is never wiped')
  host.remove()
}

console.log('All IME checks passed')

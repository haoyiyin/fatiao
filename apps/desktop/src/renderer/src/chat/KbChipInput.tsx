import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useRef,
} from 'react'
import type { ClipboardEvent, KeyboardEvent } from 'react'

import type { RefSegment } from '../types/session'

export interface RefChip {
  id: string
  name: string
}

/** @deprecated use RefChip */
export type KbChip = RefChip

export interface RefChipInputHandle {
  focus: () => boolean
  insertChip: (chip: RefChip) => void
  removeChip: (id: string) => void
  setText: (text: string) => void
  /** Wipe chips + text. Prefer this after send — setText keeps chips. */
  clear: () => void
  getText: () => string
  getKbIds: () => string[]
  getSegments: () => RefSegment[]
}

/** @deprecated use RefChipInputHandle */
export type KbChipInputHandle = RefChipInputHandle

interface RefChipInputProps {
  initialText?: string
  /** When set, rebuild DOM interleaving chips at their original positions. */
  initialSegments?: RefSegment[]
  kbIds: string[]
  kbOptions: RefChip[]
  placeholder?: string
  onTextChange?: (text: string) => void
  onKbIdsChange?: (ids: string[]) => void
  onSubmitKey?: () => void
  onEscapeKey?: () => void
}

function arraysEqual(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((v, i) => v === b[i])
}

function getDomIds(root: HTMLElement): string[] {
  return Array.from(root.querySelectorAll<HTMLElement>('[data-kb-id]')).map(
    (el) => el.dataset.kbId ?? '',
  )
}

/** Read plain text, skipping KB chips and their single trailing separator space. */
function readText(root: HTMLElement): string {
  let out = ''
  const walk = (node: Node): void => {
    const children = node.childNodes
    for (let i = 0; i < children.length; i++) {
      const n = children[i]
      if (n.nodeType === Node.TEXT_NODE) {
        out += n.textContent ?? ''
      } else if (n.nodeType === Node.ELEMENT_NODE) {
        const el = n as HTMLElement
        if (el.dataset.kbId !== undefined) {
          const next = children[i + 1]
          if (next && next.nodeType === Node.TEXT_NODE && next.textContent === ' ') {
            i++
          }
          continue
        }
        if (el.tagName === 'BR') {
          out += '\n'
          continue
        }
        if (el.tagName === 'DIV' || el.tagName === 'P') {
          walk(el)
          out += '\n'
          continue
        }
        walk(el)
      }
    }
  }
  walk(root)
  return out
}

function appendText(parent: Node, text: string): void {
  const parts = text.split('\n')
  parts.forEach((part, i) => {
    if (i > 0) parent.appendChild(document.createElement('br'))
    if (part) parent.appendChild(document.createTextNode(part))
  })
}

export const RefChipInput = forwardRef<RefChipInputHandle, RefChipInputProps>(
  function RefChipInput(
    { initialText = '', initialSegments, kbIds, kbOptions, placeholder, onTextChange, onKbIdsChange, onSubmitKey, onEscapeKey },
    ref,
  ) {
    const rootRef = useRef<HTMLDivElement>(null)
    const kbOptionsRef = useRef(kbOptions)
    const initialTextRef = useRef(initialText)
    const savedRangeRef = useRef<Range | null>(null)
    const knownIdsRef = useRef<string[]>(kbIds)
    const builtRef = useRef(false)
    const composingRef = useRef(false)
    const onTextChangeRef = useRef(onTextChange)
    const onKbIdsChangeRef = useRef(onKbIdsChange)
    const onSubmitKeyRef = useRef(onSubmitKey)
  const onEscapeRef = useRef(onEscapeKey)

    useEffect(() => {
      kbOptionsRef.current = kbOptions
    }, [kbOptions])
    useEffect(() => {
      onTextChangeRef.current = onTextChange
    }, [onTextChange])
    useEffect(() => {
      onKbIdsChangeRef.current = onKbIdsChange
    }, [onKbIdsChange])
    useEffect(() => {
      onSubmitKeyRef.current = onSubmitKey
    }, [onSubmitKey])
    useEffect(() => {
      onEscapeRef.current = onEscapeKey
    }, [onEscapeKey])

    const nameOf = useCallback((id: string) => {
      return kbOptionsRef.current.find((k) => k.id === id)?.name ?? id
    }, [])

    const placeCaretEnd = useCallback((root: HTMLElement) => {
      const range = document.createRange()
      range.selectNodeContents(root)
      range.collapse(false)
      const sel = window.getSelection()
      sel?.removeAllRanges()
      sel?.addRange(range)
      savedRangeRef.current = range
    }, [])

    const makeChip = useCallback(
      (id: string, name: string, onRemove: (id: string) => void) => {
        const span = document.createElement('span')
        span.className = 'ft-composer-ref-chip'
        span.setAttribute('contenteditable', 'false')
        // Generic ref id attribute (DOM contract; persisted fields unaffected).
        span.dataset.kbId = id
        span.appendChild(document.createTextNode(name))
        const x = document.createElement('span')
        x.className = 'ft-composer-ref-chip-x'
        x.setAttribute('contenteditable', 'false')
        x.setAttribute('role', 'button')
        x.setAttribute('aria-label', 'remove')
        x.textContent = '×'
        x.addEventListener('mousedown', (e) => e.preventDefault())
        x.addEventListener('click', () => onRemove(id))
        span.appendChild(x)
        return span
      },
      [],
    )

    const removeChip = useCallback((id: string) => {
      const root = rootRef.current
      if (!root) return
      const el = root.querySelector<HTMLElement>(`[data-kb-id="${CSS.escape(id)}"]`)
      if (!el) return
      // Caret: park it after the chip so typing continues where the chip was.
      const range = document.createRange()
      range.setStartAfter(el)
      range.collapse(true)
      el.remove()
      const next = el.nextSibling
      if (next && next.nodeType === Node.TEXT_NODE && next.textContent === ' ') {
        next.remove()
      }
      root.focus({ preventScroll: true })
      const sel = window.getSelection()
      sel?.removeAllRanges()
      sel?.addRange(range)
      savedRangeRef.current = range
      const domIds = getDomIds(root)
      knownIdsRef.current = domIds
      onKbIdsChangeRef.current?.(domIds)
    }, [])

    const rebuildDom = useCallback(
      (root: HTMLElement, ids: string[], text: string) => {
        root.textContent = ''
        for (const id of ids) {
          root.appendChild(makeChip(id, nameOf(id), removeChip))
          root.appendChild(document.createTextNode(' '))
        }
        appendText(root, text)
        placeCaretEnd(root)
      },
      [nameOf, makeChip, removeChip, placeCaretEnd],
    )

    // Interleave chips at their original positions (edit mode).
    const rebuildFromSegments = useCallback(
      (root: HTMLElement, segments: RefSegment[]) => {
        root.textContent = ''
        for (const seg of segments) {
          const s = seg as { t: string; id?: string; v?: string }
          // Handle both new `ref` segments and legacy persisted `kb` segments.
          if (s.t === 'ref' || s.t === 'kb') {
            root.appendChild(makeChip(s.id ?? '', nameOf(s.id ?? ''), removeChip))
            root.appendChild(document.createTextNode(' '))
          } else {
            appendText(root, s.v ?? '')
          }
        }
        placeCaretEnd(root)
      },
      [makeChip, nameOf, removeChip, placeCaretEnd],
    )

    // Build once on mount, then reconcile when parent pushes a different kbIds set
    // (session restore / session switch). User chip edits go through the DOM only.
    useEffect(() => {
      const root = rootRef.current
      if (!root) return
      const domIds = getDomIds(root)
      if (root.childNodes.length > 0 && arraysEqual(domIds, kbIds)) {
        knownIdsRef.current = kbIds
        return
      }
      const text = root.childNodes.length > 0 ? readText(root) : initialTextRef.current
      // Nothing to build: empty root + empty chips + no segments. Skip on first
      // mount only when there is no initial draft (avoids auto-focus ring);
      // always skip after the first build (post-send clear must not resurrect
      // the draft or steal focus). Prevents the every-render rebuild+addRange
      // focus-steal storm (kbIds is a fresh [] identity per parent render).
      const emptyKb = kbIds.length === 0 && (!initialSegments || initialSegments.length === 0)
      if (root.childNodes.length === 0 && emptyKb && (builtRef.current || initialTextRef.current === '')) {
        knownIdsRef.current = kbIds
        return
      }
      if (root.childNodes.length === 0 && initialSegments && initialSegments.length > 0) {
        rebuildFromSegments(root, initialSegments)
      } else {
        rebuildDom(root, kbIds, text)
      }
      knownIdsRef.current = kbIds
      onTextChangeRef.current?.(text)
      builtRef.current = true
    }, [kbIds, rebuildDom, rebuildFromSegments, initialSegments])

    // Sync chip labels once kbOptions finish loading.
    useEffect(() => {
      const root = rootRef.current
      if (!root) return
      for (const el of Array.from(root.querySelectorAll<HTMLElement>('[data-kb-id]'))) {
        const id = el.dataset.kbId ?? ''
        const name = kbOptions.find((k) => k.id === id)?.name ?? id
        const label = el.childNodes[0]
        if (label && label.nodeType === Node.TEXT_NODE && label.textContent !== name) {
          label.textContent = name
        }
      }
    }, [kbOptions])

    // Chip deleted via Backspace/Delete → reflect the removal back to the parent.
    useEffect(() => {
      const root = rootRef.current
      if (!root) return
      const observer = new MutationObserver(() => {
        const domIds = getDomIds(root)
        if (arraysEqual(domIds, knownIdsRef.current)) return
        knownIdsRef.current = domIds
        onKbIdsChangeRef.current?.(domIds)
      })
      observer.observe(root, { childList: true, subtree: true, characterData: true })
      return () => observer.disconnect()
    }, [])

    const focusRoot = useCallback((): boolean => {
      const root = rootRef.current
      if (!root) return false
      if (typeof document.hasFocus === 'function' && !document.hasFocus()) return false
      root.focus({ preventScroll: true })
      placeCaretEnd(root)
      return document.activeElement === root
    }, [placeCaretEnd])

    const saveSelection = useCallback(() => {
      const sel = window.getSelection()
      if (!sel || sel.rangeCount === 0) return
      const range = sel.getRangeAt(0)
      if (rootRef.current?.contains(range.commonAncestorContainer)) {
        savedRangeRef.current = range.cloneRange()
      }
    }, [])

    const insertChip = useCallback((chip: RefChip) => {
      const root = rootRef.current
      if (!root) return
      if (getDomIds(root).includes(chip.id)) return

      const span = makeChip(chip.id, chip.name, removeChip)
      const space = document.createTextNode(' ')

      const sel = window.getSelection()
      let range = savedRangeRef.current
      if (!range || !root.contains(range.commonAncestorContainer)) {
        range = document.createRange()
        range.selectNodeContents(root)
        range.collapse(false)
      }
      range.deleteContents()
      const frag = document.createDocumentFragment()
      frag.appendChild(span)
      frag.appendChild(space)
      range.insertNode(frag)

      const after = document.createRange()
      after.setStartAfter(space)
      after.collapse(true)
      sel?.removeAllRanges()
      sel?.addRange(after)
      savedRangeRef.current = after

      const domIds = getDomIds(root)
      knownIdsRef.current = domIds
      onKbIdsChangeRef.current?.(domIds)
    }, [])

    const setText = useCallback(
      (text: string) => {
        const root = rootRef.current
        if (!root) return
        rebuildDom(root, getDomIds(root), text)
        knownIdsRef.current = getDomIds(root)
        onTextChangeRef.current?.(text)
      },
      [rebuildDom],
    )

    const clear = useCallback(() => {
      const root = rootRef.current
      if (!root) return
      rebuildDom(root, [], '')
      knownIdsRef.current = []
      onTextChangeRef.current?.('')
      onKbIdsChangeRef.current?.([])
    }, [rebuildDom])

    useImperativeHandle(
      ref,
      () => ({
        focus: focusRoot,
        insertChip,
        removeChip,
        setText,
        clear,
        getText: () => readText(rootRef.current as HTMLElement),
        getKbIds: () => getDomIds(rootRef.current as HTMLElement),
        getSegments: (): RefSegment[] => {
          const root = rootRef.current
          if (!root) return []
          const out: RefSegment[] = []
          let text = ''
          const flush = () => {
            if (text) {
              out.push({ t: 'text', v: text })
              text = ''
            }
          }
          const children = Array.from(root.childNodes)
          for (let i = 0; i < children.length; i++) {
            const n = children[i]
            if (n.nodeType === Node.TEXT_NODE) {
              const v = n.textContent ?? ''
              // Skip the single separator space right after a chip.
              const prev = children[i - 1] as HTMLElement | undefined
              if (v === ' ' && prev?.dataset?.kbId !== undefined) continue
              text += v
              continue
            }
            const el = n as HTMLElement
            if (el.dataset.kbId !== undefined) {
              flush()
              out.push({ t: 'ref', id: el.dataset.kbId, kind: 'kb' })
              continue
            }
            if (el.tagName === 'BR') {
              text += '\n'
              continue
            }
            // Nested div/p from paste — treat inner text as plain text.
            text += el.textContent ?? ''
          }
          flush()
          return out
        },
      }),
      [focusRoot, insertChip, removeChip, setText, clear],
    )

    const handleInput = useCallback(() => {
      const root = rootRef.current
      if (!root) return
      onTextChangeRef.current?.(readText(root))
    }, [])

    const handleKeyDown = useCallback(
      (e: KeyboardEvent<HTMLDivElement>) => {
        if (composingRef.current || e.nativeEvent.isComposing || e.keyCode === 229) return
        if (e.key === 'Enter' && !e.shiftKey) {
          e.preventDefault()
          onSubmitKeyRef.current?.()
        }
        if (e.key === 'Escape') {
          onEscapeRef.current?.()
        }
      },
      [],
    )

    const handlePaste = useCallback((e: ClipboardEvent<HTMLDivElement>) => {
      e.preventDefault()
      const text = e.clipboardData.getData('text/plain')
      if (!text) return
      const root = rootRef.current
      if (!root) return

      const sel = window.getSelection()
      let range = savedRangeRef.current
      if (!range || !root.contains(range.commonAncestorContainer)) {
        range = document.createRange()
        range.selectNodeContents(root)
        range.collapse(false)
      }
      range.deleteContents()
      const frag = document.createDocumentFragment()
      appendText(frag, text)
      const last = frag.lastChild
      range.insertNode(frag)

      const after = document.createRange()
      if (last) {
        after.setStartAfter(last)
        after.collapse(true)
      } else {
        after.selectNodeContents(root)
        after.collapse(false)
      }
      sel?.removeAllRanges()
      sel?.addRange(after)
      savedRangeRef.current = after
      onTextChangeRef.current?.(readText(root))
    }, [])

    return (
      <div
        ref={rootRef}
        className="ft-composer-input ft-composer-chip-input"
        contentEditable
        suppressContentEditableWarning
        role="textbox"
        aria-multiline="true"
        data-placeholder={placeholder}
        onInput={handleInput}
        onKeyDown={handleKeyDown}
        onKeyUp={saveSelection}
        onMouseUp={saveSelection}
        onBlur={saveSelection}
        onPaste={handlePaste}
        onCompositionStart={() => {
          composingRef.current = true
        }}
        onCompositionEnd={() => {
          composingRef.current = false
        }}
      />
    )
  },
)

export default RefChipInput

// Deprecated alias kept for import compatibility (component rename).
export { RefChipInput as KbChipInput }

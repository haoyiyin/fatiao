import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
} from 'react'
import type { ClipboardEvent, FormEvent, KeyboardEvent } from 'react'

import type { Attachment, RefSegment } from '../types/session'
import type { BotMentionToken } from '../bots/mentions'
import { composerChipsSatisfied, composerKeyIntent, shouldKeepComposerRange } from './composerFocus'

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
  insertAttachment: (attachment: Attachment) => void
  removeAttachment: (id: string) => void
  insertMention: (mention: BotMentionToken) => void
  removeMention: (botId: string) => void
  getMentions: () => BotMentionToken[]
  setText: (text: string) => void
  /** Wipe chips + text. Prefer this after send — setText keeps chips. */
  clear: () => void
  getText: () => string
  getKbIds: () => string[]
  getAttachments: () => Attachment[]
  getSegments: () => RefSegment[]
}

/** @deprecated use RefChipInputHandle */
export type KbChipInputHandle = RefChipInputHandle

interface RefChipInputProps {
  initialText?: string
  /** When set, rebuild DOM interleaving chips at their original positions. */
  initialSegments?: RefSegment[]
  /** KB ref ids mounted in the input. Optional: the composer no longer owns a
   *  KB (@) selector, so callers that only need attachments omit these. */
  kbIds?: string[]
  kbOptions?: RefChip[]
  placeholder?: string
  onTextChange?: (text: string) => void
  /** Fires while an IME composition owns the DOM (#186-4) — callers must not push text. */
  onComposingChange?: (composing: boolean) => void
  onKbIdsChange?: (ids: string[]) => void
  onAttachmentsChange?: (atts: Attachment[]) => void
  onMentionsChange?: (mentions: BotMentionToken[]) => void
  onSubmitKey?: () => void
  onEscapeKey?: () => void
  showKbChips?: boolean
  /**
   * QA-1029b lane D: a paste that carries FILES (a clipboard image) hands them
   * here instead of being swallowed. The component stays upload-agnostic — the
   * caller decides what is attachable (see composerPasteFiles.ts).
   */
  onPasteFiles?: (files: File[]) => void
}

function arraysEqual(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((v, i) => v === b[i])
}

function syncEmptyAttr(root: HTMLElement, composing: boolean): void {
  const ph = root.parentElement?.querySelector<HTMLElement>('.ft-composer-chip-ph')
  if (!ph) return
  const empty =
    !composing &&
    readText(root).trim() === '' &&
    getKbIds(root).length === 0 &&
    getAttachments(root).length === 0 &&
    getMentions(root).length === 0
  if (empty) delete ph.dataset.filled
  else ph.dataset.filled = '1'
}

function isChipElement(el: HTMLElement): boolean {
  return el.dataset.refId !== undefined || el.dataset.kbId !== undefined || el.dataset.kind !== undefined
}

function getChipKind(el: HTMLElement): string | undefined {
  if (el.dataset.kind !== undefined) return el.dataset.kind
  if (el.dataset.kbId !== undefined) return 'kb'
  if (el.dataset.refId !== undefined) return undefined
  return undefined
}

function getChipId(el: HTMLElement): string {
  return el.dataset.refId ?? el.dataset.kbId ?? ''
}

/** Read mention chips ([data-kind="mention"]) from DOM, deduped by botId. */
export function getMentions(root: HTMLElement): BotMentionToken[] {
  const nodes = root.querySelectorAll<HTMLElement>('[data-kind="mention"]')
  const out: BotMentionToken[] = []
  const seen = new Set<string>()
  for (const el of Array.from(nodes)) {
    const botId = el.dataset.refId ?? ''
    const name = el.dataset.name ?? ''
    if (!botId || !name) continue
    if (seen.has(botId)) continue
    seen.add(botId)
    out.push({ botId, name })
  }
  return out
}

/** Get mention botIds from DOM (for quick membership checks). */
function getMentionIds(root: HTMLElement): string[] {
  return getMentions(root).map((m) => m.botId)
}

function getKbIds(root: HTMLElement): string[] {
  const nodes = root.querySelectorAll<HTMLElement>('[data-kb-id], [data-kind="kb"], [data-ref-id]')
  const out: string[] = []
  for (const el of Array.from(nodes)) {
    const kind = getChipKind(el)
    // legacy [data-kb-id] without data-kind → kb; [data-ref-id] without kind may be kb or attachment — treat as kb only if it has kbId fallback
    // New kb chips have data-kind="kb"; old kb chips have only data-kb-id
    const isKb = kind === 'kb' || (kind === undefined && el.dataset.kbId !== undefined)
    if (!isKb) continue
    const id = getChipId(el)
    if (id) out.push(id)
  }
  return out
}

function getAttachments(root: HTMLElement): Attachment[] {
  const nodes = root.querySelectorAll<HTMLElement>('[data-kind="attachment"]')
  return Array.from(nodes)
    .map((el) => {
      const id = el.dataset.refId ?? ''
      if (!id) return null
      const first = el.childNodes[0]
      const label =
        (first && first.nodeType === Node.TEXT_NODE ? (first.textContent ?? '') : '') ||
        (el.dataset.name ?? '') ||
        id
      const relPath = el.dataset.relPath ?? ''
      const size = Number(el.dataset.size ?? 0)
      const artifactId = el.dataset.artifactId
      return {
        id,
        name: label,
        relPath,
        size,
        ...(artifactId ? { artifactId } : {}),
      } as Attachment
    })
    .filter((a): a is Attachment => a !== null && a.id !== '' && a.relPath !== '')
}

function getAttachmentIds(root: HTMLElement): string[] {
  return getAttachments(root).map((a) => a.id)
}

/** Attachment ids a segment rebuild would write (used as the DOM-vs-WANT truth). */
function segmentAttachmentIds(segments: RefSegment[] | undefined): string[] {
  if (!segments || segments.length === 0) return []
  const out: string[] = []
  for (const seg of segments) {
    const s = seg as { t: string; id?: string; kind?: string }
    if (s.t !== 'ref' && s.t !== 'kb') continue
    if ((s.kind ?? 'kb') !== 'attachment') continue
    if (s.id) out.push(s.id)
  }
  return out
}

interface CharRange {
  start: number
  end: number
}

/**
 * QA-1026 §1 — character offsets of the user's NON-COLLAPSED selection inside the
 * root, or null. A rebuild replaces every node, so the Range itself cannot be
 * reused; the offsets can be re-applied afterwards (see restoreCharRange).
 */
function selectionCharRange(root: HTMLElement): CharRange | null {
  if (typeof window === 'undefined' || typeof window.getSelection !== 'function') return null
  const sel = window.getSelection()
  if (!sel || sel.rangeCount === 0 || sel.isCollapsed) return null
  const range = sel.getRangeAt(0)
  if (!root.contains(range.commonAncestorContainer)) return null
  const probe = document.createRange()
  probe.selectNodeContents(root)
  try {
    probe.setEnd(range.startContainer, range.startOffset)
  } catch {
    return null
  }
  const start = probe.toString().length
  try {
    probe.setEnd(range.endContainer, range.endOffset)
  } catch {
    return null
  }
  const end = probe.toString().length
  return end > start ? { start, end } : null
}

/** Re-select `want` after a rebuild so the user's selection survives it. */
function restoreCharRange(root: HTMLElement, want: CharRange): void {
  if (typeof window === 'undefined' || typeof window.getSelection !== 'function') return
  const doc = root.ownerDocument ?? document
  const walker = doc.createTreeWalker(root, 4 /* NodeFilter.SHOW_TEXT */)
  let pos = 0
  let startNode: Node | null = null
  let startOffset = 0
  let endNode: Node | null = null
  let endOffset = 0
  let node = walker.nextNode()
  while (node) {
    const len = node.textContent?.length ?? 0
    if (!startNode && want.start <= pos + len) {
      startNode = node
      startOffset = Math.max(0, want.start - pos)
    }
    if (!endNode && want.end <= pos + len) {
      endNode = node
      endOffset = Math.max(0, want.end - pos)
    }
    pos += len
    node = walker.nextNode()
  }
  if (!startNode || !endNode) return
  const range = doc.createRange()
  range.setStart(startNode, Math.min(startOffset, startNode.textContent?.length ?? 0))
  range.setEnd(endNode, Math.min(endOffset, endNode.textContent?.length ?? 0))
  const sel = window.getSelection()
  sel?.removeAllRanges()
  sel?.addRange(range)
}

/** Read plain text, skipping ref chips (kb or attachment) and their single trailing separator space. */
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
        if (isChipElement(el)) {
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

function dropEmptyResidue(root: HTMLElement): void {
  if (root.childNodes.length === 0) return
  if (readText(root).trim() !== '') return
  if (getKbIds(root).length > 0 || getAttachments(root).length > 0 || getMentions(root).length > 0) return
  while (root.firstChild) root.removeChild(root.firstChild)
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
    { initialText = '', initialSegments, kbIds = [], kbOptions = [], placeholder, onTextChange, onComposingChange, onKbIdsChange, onAttachmentsChange, onMentionsChange, onSubmitKey, onEscapeKey, showKbChips = true, onPasteFiles },
    ref,
  ) {
    const rootRef = useRef<HTMLDivElement>(null)
    const kbOptionsRef = useRef(kbOptions)
    const initialTextRef = useRef(initialText)
    const savedRangeRef = useRef<Range | null>(null)
    const knownIdsRef = useRef<string[]>(kbIds)
    const knownMentionIdsRef = useRef<string[]>([])
    const knownAttachmentIdsRef = useRef<string[]>([])
    const builtRef = useRef(false)
    const composingRef = useRef(false)
    /** #186-4: a write requested while a composition is open — applied in onCompositionEnd.
     *  One slot: the LAST request wins (a stale draft must not outrank a newer one). */
    const pendingWriteRef = useRef<{ text: string } | { clear: true } | null>(null)
    /** #318 — last text this input REPORTED. `onInput`, the next-tick
     *  `onCompositionEnd` and the DOM observer can all run for the same edit;
     *  emitting the identical string again makes the host persist/echo a draft
     *  that did not change. Dedupe is by value (text is the whole payload). */
    const lastReportedTextRef = useRef<string | null>(null)
    const emitTextChange = useCallback((text: string) => {
      if (lastReportedTextRef.current === text) return
      lastReportedTextRef.current = text
      onTextChangeRef.current?.(text)
    }, [])
    const onComposingChangeRef = useRef(onComposingChange)
    const isComposing = (e?: { nativeEvent?: { isComposing?: boolean }; isComposing?: boolean; keyCode?: number }) =>
      composingRef.current || e?.nativeEvent?.isComposing === true || e?.isComposing === true || e?.keyCode === 229
    const onTextChangeRef = useRef(onTextChange)
    const onKbIdsChangeRef = useRef(onKbIdsChange)
    const onAttachmentsChangeRef = useRef(onAttachmentsChange)
    const onSubmitKeyRef = useRef(onSubmitKey)
  const onEscapeRef = useRef(onEscapeKey)
    const onPasteFilesRef = useRef(onPasteFiles)
    const onMentionsChangeRef = useRef(onMentionsChange)

    useLayoutEffect(() => {
      const root = rootRef.current
      if (root) syncEmptyAttr(root, composingRef.current)
    }, [])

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
      onComposingChangeRef.current = onComposingChange
    }, [onComposingChange])

    // #186-4 — ONE setter for the composing flag: React's synthetic handlers and the
    // native capture listeners below both go through it, so the two can never
    // double-count (it is a boolean, not a counter) and both re-sync the placeholder.
    const setComposing = useCallback((on: boolean) => {
      composingRef.current = on
      const root = rootRef.current
      if (root) syncEmptyAttr(root, on)
      onComposingChangeRef.current?.(on)
    }, [])
    useEffect(() => {
      onAttachmentsChangeRef.current = onAttachmentsChange
    }, [onAttachmentsChange])
    useEffect(() => {
      onSubmitKeyRef.current = onSubmitKey
    }, [onSubmitKey])
    useEffect(() => {
      onEscapeRef.current = onEscapeKey
    }, [onEscapeKey])
    useEffect(() => {
      onPasteFilesRef.current = onPasteFiles
    }, [onPasteFiles])
    useEffect(() => {
      onMentionsChangeRef.current = onMentionsChange
    }, [onMentionsChange])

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
      (id: string, name: string, onRemove: (id: string) => void, kind: 'kb' | 'attachment' | 'mention' = 'kb', attachment?: Attachment) => {
        const span = document.createElement('span')
        span.className = 'ft-composer-ref-chip'
        span.setAttribute('contenteditable', 'false')
        // Generic ref id attribute (DOM contract; persisted fields unaffected).
        span.dataset.refId = id
        span.dataset.kind = kind
        if (kind === 'kb') {
          span.dataset.kbId = id
          span.dataset.name = name
        } else if (kind === 'mention') {
          span.className = 'ft-composer-ref-chip ft-composer-mention-chip'
          span.dataset.name = name
        } else {
          span.dataset.name = name
          if (attachment?.relPath) {
            span.dataset.relPath = attachment.relPath
            span.dataset.size = String(attachment.size ?? 0)
            if (attachment.artifactId) span.dataset.artifactId = attachment.artifactId
          }
        }
        span.appendChild(document.createTextNode(kind === 'mention' ? `@${name}` : name))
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
      // Prefer kind-aware selector; fallback to legacy [data-kb-id] for old DOM.
      let el = root.querySelector<HTMLElement>(`[data-kind="kb"][data-ref-id="${CSS.escape(id)}"]`)
      if (!el) el = root.querySelector<HTMLElement>(`[data-kb-id="${CSS.escape(id)}"]`)
      if (!el) return
      // Caret: park it after the chip so typing continues where the chip was.
      const range = document.createRange()
      range.setStartAfter(el)
      range.collapse(true)
      const next = el.nextSibling
      el.remove()
      if (next && next.nodeType === Node.TEXT_NODE && next.textContent === ' ') {
        next.remove()
      }
      root.focus({ preventScroll: true })
      const sel = window.getSelection()
      sel?.removeAllRanges()
      sel?.addRange(range)
      savedRangeRef.current = range
      const domIds = getKbIds(root)
      knownIdsRef.current = domIds
      onKbIdsChangeRef.current?.(domIds)
    }, [])

    const removeAttachment = useCallback((id: string) => {
      const root = rootRef.current
      if (!root) return
      const el = root.querySelector<HTMLElement>(`[data-kind="attachment"][data-ref-id="${CSS.escape(id)}"]`)
      if (!el) return
      const range = document.createRange()
      range.setStartAfter(el)
      range.collapse(true)
      const next = el.nextSibling
      el.remove()
      if (next && next.nodeType === Node.TEXT_NODE && next.textContent === ' ') {
        next.remove()
      }
      root.focus({ preventScroll: true })
      const sel = window.getSelection()
      sel?.removeAllRanges()
      sel?.addRange(range)
      savedRangeRef.current = range
      knownAttachmentIdsRef.current = getAttachmentIds(root)
      onAttachmentsChangeRef.current?.(getAttachments(root))
    }, [])

    const removeMention = useCallback((botId: string) => {
      const root = rootRef.current
      if (!root) return
      const el = root.querySelector<HTMLElement>(`[data-kind="mention"][data-ref-id="${CSS.escape(botId)}"]`)
      if (!el) return
      const range = document.createRange()
      range.setStartAfter(el)
      range.collapse(true)
      const next = el.nextSibling
      el.remove()
      if (next && next.nodeType === Node.TEXT_NODE && next.textContent === ' ') {
        next.remove()
      }
      root.focus({ preventScroll: true })
      const sel = window.getSelection()
      sel?.removeAllRanges()
      sel?.addRange(range)
      savedRangeRef.current = range
      syncEmptyAttr(root, composingRef.current)
      knownMentionIdsRef.current = getMentionIds(root)
      onMentionsChangeRef.current?.(getMentions(root))
    }, [])

    const insertMention = useCallback((mention: BotMentionToken) => {
      const root = rootRef.current
      if (!root) return
      const botId = mention.botId.trim()
      const name = mention.name.trim()
      if (!botId || !name) return
      if (getMentionIds(root).includes(botId)) return

      const span = makeChip(botId, name, removeMention, 'mention')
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
      syncEmptyAttr(root, composingRef.current)
      knownMentionIdsRef.current = getMentionIds(root)
      onMentionsChangeRef.current?.(getMentions(root))
    }, [makeChip, removeMention])

    const rebuildDom = useCallback(
      (root: HTMLElement, ids: string[], text: string, attachments: Attachment[] = [], mentions: BotMentionToken[] = []) => {
        root.textContent = ''
        for (const id of ids) {
          root.appendChild(makeChip(id, nameOf(id), removeChip, 'kb'))
          root.appendChild(document.createTextNode(' '))
        }
        for (const a of attachments) {
          root.appendChild(makeChip(a.id, a.name, removeAttachment, 'attachment', a))
          root.appendChild(document.createTextNode(' '))
        }
        for (const m of mentions) {
          root.appendChild(makeChip(m.botId, m.name, removeMention, 'mention'))
          root.appendChild(document.createTextNode(' '))
        }
        appendText(root, text)
        placeCaretEnd(root)
        syncEmptyAttr(root, composingRef.current)
      },
      [nameOf, makeChip, removeChip, removeAttachment, removeMention, placeCaretEnd],
    )

    // Interleave chips at their original positions (edit mode).
    const rebuildFromSegments = useCallback(
      (root: HTMLElement, segments: RefSegment[], attachments: Attachment[] = []) => {
        root.textContent = ''
        const attMap = new Map(attachments.map((a) => [a.id, a]))
        for (const seg of segments) {
          const s = seg as { t: string; id?: string; v?: string; kind?: string }
          // Handle both new `ref` segments and legacy persisted `kb` segments.
          if (s.t === 'ref' || s.t === 'kb') {
            const kind = s.kind ?? (s.t === 'kb' ? 'kb' : 'kb')
            if (kind === 'attachment') {
              const a = attMap.get(s.id ?? '')
              const name = a?.name ?? s.id ?? ''
              root.appendChild(makeChip(s.id ?? '', name, removeAttachment, 'attachment', a))
              root.appendChild(document.createTextNode(' '))
            } else {
              root.appendChild(makeChip(s.id ?? '', nameOf(s.id ?? ''), removeChip, 'kb'))
              root.appendChild(document.createTextNode(' '))
            }
          } else {
            appendText(root, s.v ?? '')
          }
        }
        placeCaretEnd(root)
      },
      [makeChip, nameOf, removeChip, removeAttachment, placeCaretEnd],
    )

    // Build once on mount, then reconcile ONLY when the DOM does not already hold
    // the requested state. The truth here is DOM-DERIVED (getKbIds/getAttachments),
    // never the `kbIds` prop: ChatComposer passes none, so the prop is always []
    // while the DOM holds real chips — comparing against it meant the arrays never
    // matched and EVERY unrelated parent render re-ran rebuildDom() → placeCaretEnd(),
    // dropping DOM-only chips and destroying whatever selection the user held
    // (QA-1026 §1). A requested chip is satisfied when the DOM contains it.
    useEffect(() => {
      const effKbIds = showKbChips ? kbIds : []
      const root = rootRef.current
      if (!root) return
      const domIds = getKbIds(root)
      const domAttachments = getAttachments(root)
      if (composingRef.current) return
      if (root.childNodes.length > 0) {
        // Chips are appended from the props (session restore / session switch);
        // user chip edits and the draft text live in the DOM only. So the DOM
        // satisfies the request when every requested chip is already mounted —
        // DOM vs DOM-derived truth, never DOM vs the (always empty) kbIds prop.
        const satisfied = composerChipsSatisfied(
          effKbIds,
          domIds,
          segmentAttachmentIds(initialSegments),
          domAttachments.map((a) => a.id),
        )
        if (satisfied) {
          knownIdsRef.current = domIds
          return
        }
      }
      const text = root.childNodes.length > 0 ? readText(root) : initialTextRef.current
      // Nothing to build: empty root + empty chips + no segments. Skip on first
      // mount only when there is no initial draft (avoids auto-focus ring);
      // always skip after the first build (post-send clear must not resurrect
      // the draft or steal focus). Prevents the every-render rebuild+addRange
      // focus-steal storm (kbIds is a fresh [] identity per parent render).
      const emptyKb = effKbIds.length === 0 && (!initialSegments || initialSegments.length === 0)
      if (root.childNodes.length === 0 && emptyKb && (builtRef.current || initialTextRef.current === '')) {
        // Preserve existing attachments if any were imperatively inserted before props settled
        const curMentions = getMentions(root)
        if (domAttachments.length > 0 || curMentions.length > 0) {
          rebuildDom(root, effKbIds, text, domAttachments, curMentions)
          knownIdsRef.current = getKbIds(root)
          return
        }
        knownIdsRef.current = effKbIds
        return
      }
      // Rebuild is unavoidable (the DOM really is missing a requested chip). Keep
      // the user's selection across it: the nodes are replaced, so re-select the
      // same character range afterwards instead of collapsing to the end.
      const keepRange = selectionCharRange(root)
      if (root.childNodes.length === 0 && initialSegments && initialSegments.length > 0) {
        // Try to enrich attachment segments with existing DOM attachments (Map approach fallback)
        rebuildFromSegments(root, initialSegments, domAttachments)
      } else {
        const curMentions = getMentions(root)
        rebuildDom(root, effKbIds, text, domAttachments, curMentions)
      }
      if (keepRange) restoreCharRange(root, keepRange)
      knownIdsRef.current = getKbIds(root)
      emitTextChange(text)
      builtRef.current = true
      syncEmptyAttr(root, composingRef.current)
    }, [kbIds, showKbChips, rebuildDom, rebuildFromSegments, initialSegments, emitTextChange])

    // Sync chip labels once kbOptions finish loading.
    useEffect(() => {
      const root = rootRef.current
      if (!root) return
      for (const el of Array.from(root.querySelectorAll<HTMLElement>('[data-kb-id], [data-kind="kb"]'))) {
        const kind = getChipKind(el)
        const isKb = kind === 'kb' || (kind === undefined && el.dataset.kbId !== undefined)
        if (!isKb) continue
        const id = getChipId(el)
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
        if (composingRef.current) return
        // Re-sync the placeholder overlay on EVERY editable mutation (paste,
        // chip insert/remove, etc.), not only when the chip id set changed.
        syncEmptyAttr(root, false)
        const domIds = getKbIds(root)
        if (!arraysEqual(domIds, knownIdsRef.current)) {
          knownIdsRef.current = domIds
          onKbIdsChangeRef.current?.(domIds)
        }
        const domMentionIds = getMentionIds(root)
        if (!arraysEqual(domMentionIds, knownMentionIdsRef.current)) {
          knownMentionIdsRef.current = domMentionIds
          onMentionsChangeRef.current?.(getMentions(root))
        }
        // Track attachment chips removed by Backspace/Delete
        const domAttachmentIds = getAttachmentIds(root)
        if (!arraysEqual(domAttachmentIds, knownAttachmentIdsRef.current)) {
          knownAttachmentIdsRef.current = domAttachmentIds
          onAttachmentsChangeRef.current?.(getAttachments(root))
        }
      })
      observer.observe(root, { childList: true, subtree: true, characterData: true })
      return () => observer.disconnect()
    }, [])

    const focusRoot = useCallback((): boolean => {
      const root = rootRef.current
      if (!root) return false
      if (typeof document.hasFocus === 'function' && !document.hasFocus()) return false
      if (composingRef.current) return document.activeElement === root
      // QA-1026 §1 — a focus request is NOT one-shot (sync dispatch + rAF + 0/50/
      // 150 ms timers + a 1.5 s retry loop), so it can land between Ctrl+A and the
      // Delete key. Never collapse a range the composer already owns: focus only.
      // placeCaretEnd() is for "no selection / selection outside the root" only.
      const sel = typeof window.getSelection === 'function' ? window.getSelection() : null
      if (shouldKeepComposerRange(root, sel, document.activeElement)) {
        root.focus({ preventScroll: true })
        if (sel && sel.rangeCount > 0) savedRangeRef.current = sel.getRangeAt(0).cloneRange()
        return document.activeElement === root
      }
      root.focus({ preventScroll: true })
      placeCaretEnd(root)
      return document.activeElement === root
    }, [placeCaretEnd])

    const saveSelection = useCallback(() => {
      if (composingRef.current) return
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
      if (getKbIds(root).includes(chip.id)) return

      const span = makeChip(chip.id, chip.name, removeChip, 'kb')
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

      const domIds = getKbIds(root)
      knownIdsRef.current = domIds
      onKbIdsChangeRef.current?.(domIds)
    }, [makeChip, removeChip])

    const insertAttachment = useCallback((attachment: Attachment) => {
      const root = rootRef.current
      if (!root) return
      if (getAttachmentIds(root).includes(attachment.id)) return

      const span = makeChip(attachment.id, attachment.name, removeAttachment, 'attachment', attachment)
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
      // Report the insert like every other mutation: without this the host's
      // attachment state/ref never learned about imperatively inserted chips, so
      // removing one produced no diff (staged copies leaked → `name_1.ext`) and
      // sendDisabled / the DOM-truth read disagreed with the state.
      onAttachmentsChangeRef.current?.(getAttachments(root))
    }, [makeChip, removeAttachment])

    const setText = useCallback(
      (text: string) => {
        const root = rootRef.current
        if (!root) return
        // #186-4: never mutate the DOM while an IME owns it — stash the request and
        // apply it in onCompositionEnd. Dropping it (the old early return) lost the
        // draft; writing it destroyed the composition's text node.
        if (composingRef.current) {
          pendingWriteRef.current = { text }
          return
        }
        rebuildDom(root, getKbIds(root), text, getAttachments(root), getMentions(root))
        knownIdsRef.current = getKbIds(root)
        emitTextChange(text)
      },
      [rebuildDom, emitTextChange],
    )

    const clear = useCallback(() => {
      const root = rootRef.current
      if (!root) return
      // Same deferral as setText: clear() runs on send/stop-restore, which can land
      // mid-composition.
      if (composingRef.current) {
        pendingWriteRef.current = { clear: true }
        return
      }
      rebuildDom(root, [], '', [], [])
      knownIdsRef.current = []
      knownMentionIdsRef.current = []
      knownAttachmentIdsRef.current = []
      emitTextChange('')
      onKbIdsChangeRef.current?.([])
      onAttachmentsChangeRef.current?.([])
      onMentionsChangeRef.current?.([])
    }, [rebuildDom, emitTextChange])

    /** Apply a write that was requested while a composition was open. Returns true
     *  when something was applied (the caller then skips its own text report). */
    const flushPendingWrite = useCallback((): boolean => {
      const pending = pendingWriteRef.current
      if (!pending) return false
      pendingWriteRef.current = null
      const root = rootRef.current
      if (!root) return false
      if ('clear' in pending) {
        rebuildDom(root, [], '', [], [])
        knownIdsRef.current = []
        knownMentionIdsRef.current = []
        knownAttachmentIdsRef.current = []
        emitTextChange('')
        onKbIdsChangeRef.current?.([])
        onAttachmentsChangeRef.current?.([])
        onMentionsChangeRef.current?.([])
        return true
      }
      rebuildDom(root, getKbIds(root), pending.text, getAttachments(root), getMentions(root))
      knownIdsRef.current = getKbIds(root)
      knownMentionIdsRef.current = getMentionIds(root)
      emitTextChange(pending.text)
      return true
    }, [rebuildDom, emitTextChange])

    // #186-4 M1 — React attaches `compositionstart`/`compositionend` to the ROOT
    // CONTAINER in the bubble phase, so a caller that runs in the same native
    // dispatch (the draft hand-off, a store-driven setText) could still see
    // composingRef === false and rebuildDom() wiped the root while the IME still
    // held the DOM: Chromium keeps its composition buffer pointing at the destroyed
    // text node, the first CJK character comes back garbled and can no longer be
    // deleted. Capture on the editable root flips the flag at the earliest possible
    // moment of that dispatch — and it closes the composition too, so the deferred
    // write lands even if React never dispatches its synthetic compositionend
    // (measured: a synthetic-only end left the stashed draft unapplied).
    // endComposition() is idempotent: the second call finds nothing pending.
    const endComposition = useCallback(() => {
      setComposing(false)
      const root = rootRef.current
      if (!root) return
      // QA-1028 #1: a composition cancelled over the last character leaves the same
      // empty-block residue an emptied editor does — drop it before reporting.
      if (!flushPendingWrite()) {
        dropEmptyResidue(root)
        // Inline (not emitTextChange) so the ORDER stays visible to the pinned
        // IME selfcheck: flush the stashed write, then report the composed text.
        const nextText = readText(root)
        if (lastReportedTextRef.current !== nextText) {
          lastReportedTextRef.current = nextText
          onTextChangeRef.current?.(nextText)
        }
      }
      syncEmptyAttr(root, false)
    }, [flushPendingWrite, setComposing])

    useEffect(() => {
      const root = rootRef.current
      if (!root) return
      const onStart = () => setComposing(true)
      const onEnd = () => endComposition()
      root.addEventListener('compositionstart', onStart, true)
      root.addEventListener('compositionend', onEnd, true)
      return () => {
        root.removeEventListener('compositionstart', onStart, true)
        root.removeEventListener('compositionend', onEnd, true)
      }
    }, [endComposition, setComposing])

    useImperativeHandle(
      ref,
      () => ({
        focus: focusRoot,
        insertChip,
        removeChip,
        insertAttachment,
        removeAttachment,
        insertMention,
        removeMention,
        getMentions: () => getMentions(rootRef.current as HTMLElement),
        setText,
        clear,
        getText: () => readText(rootRef.current as HTMLElement),
        getKbIds: () => getKbIds(rootRef.current as HTMLElement),
        getAttachments: () => getAttachments(rootRef.current as HTMLElement),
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
              if (v === ' ' && prev !== undefined && isChipElement(prev)) continue
              text += v
              continue
            }
            const el = n as HTMLElement
            if (isChipElement(el)) {
              flush()
              const kind = getChipKind(el) ?? 'kb'
              const id = getChipId(el)
              if (kind === 'attachment') {
                out.push({ t: 'ref', id, kind: 'attachment' })
              } else if (kind === 'mention') {
                out.push({ t: 'ref', id, kind: 'mention' })
              } else {
                out.push({ t: 'ref', id, kind: 'kb' })
              }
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
      [focusRoot, insertChip, removeChip, insertAttachment, removeAttachment, insertMention, removeMention, setText, clear],
    )

    const handleInput = useCallback((e: FormEvent<HTMLDivElement>) => {
      const root = rootRef.current
      if (!root) return
      const ne = e.nativeEvent as InputEvent
      // #186-4 S3: latch ONLY while the IME reports it owns the DOM. Chromium sends
      // ONE last `input` (inputType `insertFromComposition`) AFTER compositionend;
      // latching on that shape left the flag true for the rest of the session, so
      // every later setText was silently dropped ("the first character is stuck").
      // Engines that only report a composition through inputType are still covered by
      // onBeforeInput, which latches on insertCompositionText.
      if (composingRef.current || ne.isComposing === true) {
        composingRef.current = true
        syncEmptyAttr(root, true)
        return
      }
      // QA-1028 #1: deleting the last character leaves a `<br>` behind, which readText
      // trims away — normalize on the deletions that empty the box.
      if (ne.inputType?.startsWith('delete')) dropEmptyResidue(root)
      emitTextChange(readText(root))
      syncEmptyAttr(root, false)
    }, [emitTextChange])

    const handleKeyDown = useCallback(
      (e: KeyboardEvent<HTMLDivElement>) => {
        if (e.keyCode === 229 || e.nativeEvent.isComposing) composingRef.current = true
        if (isComposing(e)) return
        // QA-1026 §1 select-all safety — only Enter (submit) and Escape are ours.
        // Ctrl/Cmd+A and Delete/Backspace must reach the browser untouched: the
        // native edit command already removes a FULL selection in ONE key event,
        // and preventDefault there was what made "select all, press Delete" delete
        // one character at a time.
        const intent = composerKeyIntent(e)
        if (intent === 'submit') {
          e.preventDefault()
          onSubmitKeyRef.current?.()
        } else if (intent === 'escape') {
          onEscapeRef.current?.()
        }
      },
      [],
    )

    const handlePaste = useCallback((e: ClipboardEvent<HTMLDivElement>) => {
      // QA-1029b lane D: decide BEFORE preventing. The old unconditional
      // preventDefault() is exactly why a clipboard image was swallowed here —
      // the event died and only text/plain was ever read.
      const files = e.clipboardData?.files
      if (onPasteFilesRef.current && files && files.length > 0) {
        e.preventDefault()
        onPasteFilesRef.current(Array.from(files))
        return
      }
      const text = e.clipboardData.getData('text/plain')
      if (!text) return
      const root = rootRef.current
      if (!root) return
      e.preventDefault()

      const sel = window.getSelection()
      // Live selection wins over the saved range: savedRange goes stale when
      // the user drags out and releases (Cmd+A on macOS then Cmd+V must
      // replace the CURRENT selection, not the last saved one).
      let range = savedRangeRef.current
      const liveRange =
        sel && sel.rangeCount > 0 && !sel.isCollapsed ? sel.getRangeAt(0) : null
      if (liveRange && root.contains(liveRange.commonAncestorContainer)) {
        range = liveRange
      }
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
      // #318 — plain-text paste inserts nodes imperatively, so no `input` event
      // follows: report once here and flip the placeholder immediately.
      syncEmptyAttr(root, composingRef.current)
      emitTextChange(readText(root))
    }, [emitTextChange])

    return (
      <div className="ft-composer-chip-wrap">
      <div className="ft-composer-chip-ph" aria-hidden="true">{placeholder}</div>
      <div
        ref={rootRef}
        className="ft-composer-input ft-composer-chip-input"
        contentEditable
        suppressContentEditableWarning
        role="textbox"
        aria-multiline="true"
        onBeforeInput={(e) => {
          const ne = e.nativeEvent as InputEvent
          if (ne.isComposing || ne.inputType === 'insertCompositionText' || composingRef.current) {
            composingRef.current = true
            const root = rootRef.current
            if (root) syncEmptyAttr(root, true)
          }
        }}
        onInput={handleInput}
        onKeyDown={handleKeyDown}
        onKeyUp={saveSelection}
        onMouseUp={saveSelection}
        onBlur={saveSelection}
        onPaste={handlePaste}
        onCompositionStart={() => setComposing(true)}
        onCompositionEnd={endComposition}
      />
      </div>
    )
  },
)

export default RefChipInput

// Deprecated alias kept for import compatibility (component rename).
export { RefChipInput as KbChipInput }

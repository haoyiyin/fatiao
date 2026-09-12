import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { EditorContent, DocModel } from '../artifactContent'
import { LexicalComposer } from '@lexical/react/LexicalComposer'
import { useLexicalComposerContext } from '@lexical/react/LexicalComposerContext'
import { ContentEditable } from '@lexical/react/LexicalContentEditable'
import { HistoryPlugin, createEmptyHistoryState } from '@lexical/react/LexicalHistoryPlugin'
import type { HistoryState } from '@lexical/react/LexicalHistoryPlugin'
import { CJK_FALLBACK } from '@fatiao/shared'
import { OnChangePlugin } from '@lexical/react/LexicalOnChangePlugin'
import { ListPlugin } from '@lexical/react/LexicalListPlugin'
import { TablePlugin } from '@lexical/react/LexicalTablePlugin'
import { DOC_LEXICAL_NODES, docModelToLexicalState, lexicalStateToDocModel } from './docLexical'
// Type-only import: ArtifactEditorShell imports DocEditor at runtime, so a value import here
// would close a cycle. Erased by tsc, so the emitted graph stays acyclic.
import type { RegisterEngineHistory } from './ArtifactEditorShell'
import type { DraftKind } from './draftStore'
// UNDO_COMMAND / REDO_COMMAND verified present on lexical@0.50.0: dist/LexicalCommands.d.ts:87/91.
import { FORMAT_TEXT_COMMAND, REDO_COMMAND, UNDO_COMMAND, $createParagraphNode, $getSelection, $isRangeSelection } from 'lexical'
import { $createHeadingNode, $isHeadingNode, registerRichText } from '@lexical/rich-text'
import { $createListItemNode, $createListNode, $isListItemNode, $isListNode } from '@lexical/list'
import {
  $deleteTableColumnAtSelection,
  $deleteTableRowAtSelection,
  $findTableNode,
  $insertTableColumnAtSelection,
  $insertTableRowAtSelection,
  $isTableSelection,
} from '@lexical/table'
import { $getSelectionStyleValueForProperty, $patchStyleText, $setBlocksType } from '@lexical/selection'

type ArtifactContent = EditorContent

interface DocEditorProps {
  draft: ArtifactContent | null
  // Second arg is the undo-coalescing kind: 'text' (default, merges into a typing burst) or
  // 'structural' (always its own undo step). The shell's setDraft accepts it; it is optional so
  // every existing one-arg caller still type-checks.
  setDraft: (next: ArtifactContent, kind?: DraftKind) => void
  locale: string
  applyEpoch?: number
  onEngineHistory?: RegisterEngineHistory
}

function isDocContent(c: ArtifactContent | null): c is { type: 'doc'; doc: DocModel } {
  return c != null && c.type === 'doc' && typeof (c as { doc?: unknown }).doc === 'object'
}

type ToolbarState = {
  boldActive: boolean
  italicActive: boolean
  underlineActive: boolean
  color: string | null
  size: number | null
  fontFamily: string | null
  canApply: boolean
  inTable: boolean
  blockType: BlockType
}

// Block-type select values. Kept to what DocModel can round-trip: heading levels are 1-3 only
// (docLexical's clampHeadingLevel maps anything else to h3), so h4-h6 are not offered.
type BlockType = 'paragraph' | 'h1' | 'h2' | 'h3' | 'bullet' | 'number'

const BLOCK_OPTIONS: ReadonlyArray<{ value: BlockType; label: string }> = [
  { value: 'paragraph', label: 'Normal' },
  { value: 'h1', label: 'Heading 1' },
  { value: 'h2', label: 'Heading 2' },
  { value: 'h3', label: 'Heading 3' },
  { value: 'bullet', label: 'Bullet list' },
  { value: 'number', label: 'Numbered list' },
]

// The six table operations, in toolbar order. @lexical/table@0.50.0 has no row/column COMMAND
// (only INSERT_TABLE_COMMAND), so each op is a $-helper invoked inside editor.update() — see tableOp.
type TableOp = 'rowAbove' | 'rowBelow' | 'rowDelete' | 'colLeft' | 'colRight' | 'colDelete'

const TABLE_BUTTONS: ReadonlyArray<{ op: TableOp; label: string; glyph: string }> = [
  { op: 'rowAbove', label: 'Insert row above', glyph: '↑R' },
  { op: 'rowBelow', label: 'Insert row below', glyph: '↓R' },
  { op: 'rowDelete', label: 'Delete row', glyph: '−R' },
  { op: 'colLeft', label: 'Insert column left', glyph: '←C' },
  { op: 'colRight', label: 'Insert column right', glyph: 'C→' },
  { op: 'colDelete', label: 'Delete column', glyph: '−C' },
]

const EMPTY_TB: ToolbarState = { boldActive: false, italicActive: false, underlineActive: false, color: null, size: null, fontFamily: null, canApply: false, inTable: false, blockType: 'paragraph' }

// "Is the caret in a table?" — @lexical/table@0.50.0 exports NO $isSelectionInTable helper
// (verified against dist/index.d.ts: the only *COMMAND is INSERT_TABLE_COMMAND; row/column ops are
// $-functions, not commands). So we walk up from the selection's anchor node with $findTableNode,
// which returns null as soon as no TableNode ancestor exists. Works for both RangeSelection and
// TableSelection, both of which expose anchor/focus points.
function $isCaretInTable(): boolean {
  const sel = $getSelection()
  // $getSelection() is BaseSelection | null; only RangeSelection/TableSelection carry anchor/focus,
  // so narrow first — every other selection (NodeSelection, null) reports "not in a table".
  if ($isRangeSelection(sel) || $isTableSelection(sel)) {
    return [sel.anchor, sel.focus].some((p) => $findTableNode(p.getNode()) != null)
  }
  return false
}

// Undo routing: (a) the engine (Lexical HistoryPlugin) owns Ctrl+Z inside the doc editor — this
// component hands the shell an { undo, redo } handle over `onEngineHistory`, so the shell routes the
// key (and its header buttons) here and the caret survives; (b) the shell's own history never applies
// inside the doc editor, it only re-seeds via applyEpoch, and that re-seed also resets the engine's
// stacks so an in-editor Ctrl+Z cannot step back past an app-level operation.
// Retry interval used only while an IME composition is still in flight.
const COMPOSE_RETRY_MS = 120
// Document font stack: latin/system faces first, then the CJK chain whose single source of truth
// is CJK_FALLBACK (@fatiao/shared → packages/shared/src/office/renderDoc.ts). The editable surface
// gets it inline from TS so the family list is never duplicated inside App.css.
const DOC_FONT_STACK = 'system-ui, -apple-system, "Segoe UI", Roboto, "Helvetica Neue", Arial' + CJK_FALLBACK

function LexicalInner({
  draft,
  setDraft,
  locale,
  applyEpoch,
  onEngineHistory,
}: {
  draft: ArtifactContent | null
  setDraft: (next: ArtifactContent, kind?: DraftKind) => void
  locale: string
  applyEpoch?: number
  onEngineHistory?: RegisterEngineHistory
}): JSX.Element {
  const [editor] = useLexicalComposerContext()
  const isDoc = isDocContent(draft)
  const doc = isDoc ? draft.doc : null

  // seed guard: JSON of last applied/exported
  const lastAppliedRef = useRef<string | null>(null)
  const lastExportedRef = useRef<string | null>(null)
  const composeRetryRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const pendingSaveRef = useRef<DocModel | null>(null)
  // Undo kind of the pending write, consumed by doFlush (and the unmount flush).
  const pendingKindRef = useRef<DraftKind>('text')
  // Set immediately before a structural edit; the resulting OnChangePlugin callback consumes it.
  const nextStructuralRef = useRef(false)
  const lastApplyEpochRef = useRef<number | undefined>(applyEpoch)
  // re-run token for a re-seed that had to wait for compositionend
  const [composeTick, setComposeTick] = useState(0)
  // We own the HistoryPlugin stack so an applyEpoch re-seed can drop it (see resetHistory).
  const historyState = useMemo<HistoryState>(() => createEmptyHistoryState(), [])

  // History token: resetHistory empties the engine's own undo/redo stack. HistoryState is a plain
  // mutable object ({ current, undoStack, redoStack }) and HistoryPlugin accepts it via
  // externalHistoryState, so clearing in place mirrors @lexical/history's internal clearHistory().
  const resetHistory = useCallback(() => {
    historyState.undoStack.length = 0
    historyState.redoStack.length = 0
    historyState.current = null
  }, [historyState])

  // The rich-text command layer (FORMAT_TEXT_COMMAND, SET_TEXT_FORMAT_COMMAND, REMOVE_TEXT_COMMAND,
  // INSERT_PARAGRAPH_COMMAND, INDENT/OUTDENT, DELETE_*, CLICK/KEY handlers) is registered by
  // registerRichText(), which @lexical/react only runs inside <RichTextPlugin>. This editor mounts
  // <ContentEditable> directly, so that layer was never installed: every command the toolbar
  // dispatches (bold/italic/underline via dispatchCommand) hit no listener, returned false and
  // did nothing, while selection-based edits (REMOVE_TEXT_COMMAND) and Enter were unhandled too.
  // Registered here instead of mounting <RichTextPlugin> so the editable surface, its class and its
  // absolutely-positioned placeholder keep the exact same DOM — do not do both (double registration).
  useEffect(() => registerRichText(editor), [editor])

  const doFlush = useCallback(() => {
    const pending = pendingSaveRef.current
    if (!pending) return
    // IME guard — verified on lexical@0.50.0: dist/LexicalEditor.d.ts:633 `isComposing(): boolean`.
    // Mid-composition the serialized model is a half-composed candidate, so defer the write and
    // let compositionend (or the retry below) land it once the candidate is committed.
    if (editor.isComposing()) {
      if (composeRetryRef.current === null) {
        composeRetryRef.current = setTimeout(() => { composeRetryRef.current = null; doFlush() }, COMPOSE_RETRY_MS)
      }
      return
    }
    const json = JSON.stringify(pending)
    if (json === lastExportedRef.current || json === lastAppliedRef.current) {
      pendingSaveRef.current = null
      return
    }
    lastExportedRef.current = json
    lastAppliedRef.current = json
    pendingSaveRef.current = null
    setDraft({ type: 'doc', doc: pending }, pendingKindRef.current)
    pendingKindRef.current = 'text'
  }, [setDraft, editor])

  // applyEpoch-driven re-seed: app replaced draft via undo/redo → flush pending burst then re-seed editor.
  // Re-seeding is not an edit: it must not push history and must not loop (lastApplied/lastExported reset).
  // History token: because we pass externalHistoryState below, resetHistory() can drop the engine
  // stack after the re-seed, so Ctrl+Z cannot step back into pre-undo content.
  useEffect(() => {
    if (applyEpoch === undefined) return
    if (applyEpoch === lastApplyEpochRef.current) return
    // IME guard: never swap the document out from under an in-flight candidate. Wait for
    // compositionend, then re-run this effect once via composeTick (one-shot listener, no loop).
    if (editor.isComposing()) {
      const root = editor.getRootElement()
      if (!root) return
      const onCompositionEnd = () => setComposeTick((t) => t + 1)
      root.addEventListener('compositionend', onCompositionEnd, { once: true })
      return () => root.removeEventListener('compositionend', onCompositionEnd)
    }
    lastApplyEpochRef.current = applyEpoch
    if (!doc) return
    if (pendingSaveRef.current) doFlush()
    pendingKindRef.current = 'text'
    const json = JSON.stringify(doc)
    lastAppliedRef.current = json
    lastExportedRef.current = json
    docModelToLexicalState(doc, editor)
    // Drop the engine's own history so an in-editor Ctrl+Z cannot undo past the app-level undo.
    resetHistory()
    const t = setTimeout(() => {
      try {
        const exported = JSON.stringify(lexicalStateToDocModel(editor.getEditorState()))
        lastExportedRef.current = exported
      } catch {}
      resetHistory()
    }, 80)
    return () => clearTimeout(t)
  }, [applyEpoch, doc, editor, doFlush, resetHistory, composeTick])

  // seed from model on mount / external change (own-save echo is filtered via lastExported/lastApplied).
  // If an external change arrives while the user has unsaved typing (pending burst), prefer keeping the user's text — do not clobber.
  useEffect(() => {
    if (!doc) return
    const json = JSON.stringify(doc)
    if (json === lastAppliedRef.current || json === lastExportedRef.current) return
    if (pendingSaveRef.current) return
    lastAppliedRef.current = json
    docModelToLexicalState(doc, editor)
    // after seeded state commits, lastExported should align to avoid echo loop
    // schedule microtask to capture exported after update
    const t = setTimeout(() => {
      try {
        const exported = JSON.stringify(lexicalStateToDocModel(editor.getEditorState()))
        lastExportedRef.current = exported
      } catch {}
    }, 80)
    return () => clearTimeout(t)
  }, [doc, editor])

  // No local debounce: the shell's draftStore owns the single 900ms save cadence (D1), so every
  // change is handed over as it happens and the store decides whether it coalesces into the burst.
  // `kind` is the undo granularity, not a timing hint — 'structural' for table ops / block-type
  // changes so they undo as their own step, 'text' (default) for ordinary typing.
  const commit = useCallback(
    (model: DocModel, kind: DraftKind = 'text') => {
      const json = JSON.stringify(model)
      if (json === lastExportedRef.current || json === lastAppliedRef.current) return
      pendingSaveRef.current = model
      pendingKindRef.current = kind
      doFlush()
    },
    [doFlush],
  )

  // flush on blur and unmount — use registerRootListener so we don't race getRootElement() before mount
  useEffect(() => {
    let cur: HTMLElement | null = null
    const onBlur = () => doFlush()
    // compositionend: a burst that the isComposing() guard deferred is delivered here.
    const onCompositionEnd = () => doFlush()
    const unregisterRoot = editor.registerRootListener((root) => {
      if (cur) {
        cur.removeEventListener('focusout', onBlur)
        cur.removeEventListener('compositionend', onCompositionEnd)
      }
      cur = root
      if (cur) {
        cur.addEventListener('focusout', onBlur)
        cur.addEventListener('compositionend', onCompositionEnd)
      }
    })
    return () => {
      unregisterRoot()
      if (cur) {
        cur.removeEventListener('focusout', onBlur)
        cur.removeEventListener('compositionend', onCompositionEnd)
      }
    }
  }, [editor, doFlush])

  useEffect(() => {
    return () => {
      if (composeRetryRef.current) { clearTimeout(composeRetryRef.current); composeRetryRef.current = null }
      // Last-resort flush: unmount cannot defer, so persist even mid-composition — losing a
      // half-typed candidate entirely is worse than serializing it.
      const pending = pendingSaveRef.current
      if (pending) {
        const json = JSON.stringify(pending)
        if (json !== lastExportedRef.current && json !== lastAppliedRef.current) {
          lastExportedRef.current = json
          lastAppliedRef.current = json
          setDraft({ type: 'doc', doc: pending }, pendingKindRef.current)
        }
        pendingSaveRef.current = null
      }
    }
  }, [setDraft])

  // Hand the shell the engine's own undo/redo so Ctrl+Z (and the header buttons) reach Lexical and
  // the caret stays put. Registered once the editor exists, cleared on cleanup so the shell falls
  // back to its own history when this editor unmounts.
  useEffect(() => {
    if (!onEngineHistory) return
    onEngineHistory({
      undo: () => {
        editor.dispatchCommand(UNDO_COMMAND, undefined)
      },
      redo: () => {
        editor.dispatchCommand(REDO_COMMAND, undefined)
      },
    })
    return () => onEngineHistory(null)
  }, [editor, onEngineHistory])

  // toolbar active state from engine
  const [tb, setTb] = useState<ToolbarState>(EMPTY_TB)

  useEffect(() => {
    return editor.registerUpdateListener(({ editorState }) => {
      editorState.read(() => {
        const sel = $getSelection()
        // Table controls: enable only when the caret sits inside a table. Computed before the
        // RangeSelection narrow because a drag across cells yields a TableSelection, which has
        // anchor/focus points but is not a RangeSelection — the table ops still apply to it.
        const inTable = $isCaretInTable()
        if (!$isRangeSelection(sel)) { setTb({ ...EMPTY_TB, inTable }); return }
        // canApply when selection exists (collapsed caret inside doc counts)
        const canApply = true
        // Block type: reflect the anchor's top-level block. A list item resolves to the owning
        // ListNode's tag so the select shows Bullet/Numbered rather than "Normal".
        const anchorNode = sel.anchor.getNode()
        const top = anchorNode.getTopLevelElement()
        let blockType: BlockType = 'paragraph'
        if ($isHeadingNode(top)) {
          const tag = top.getTag()
          if (tag === 'h1' || tag === 'h2' || tag === 'h3') blockType = tag
        } else if ($isListNode(top)) {
          const lt = top.getListType()
          if (lt === 'bullet' || lt === 'number') blockType = lt
        } else if ($isListItemNode(top)) {
          const owner = top.getParent()
          if ($isListNode(owner)) {
            const lt = owner.getListType()
            if (lt === 'bullet' || lt === 'number') blockType = lt
          }
        }
        const boldActive = sel.hasFormat('bold')
        const italicActive = sel.hasFormat('italic')
        const underlineActive = sel.hasFormat('underline')
        // ponytail: style derivation via $getSelectionStyleValueForProperty covers cross-node uniform values; null means mixed/empty — toolbar shows clear
        const colorRaw = $getSelectionStyleValueForProperty(sel, 'color', undefined)
        const sizeRaw = $getSelectionStyleValueForProperty(sel, 'font-size', undefined)
        const familyRaw = $getSelectionStyleValueForProperty(sel, 'font-family', undefined)
        let color: string | null = null
        if (typeof colorRaw === 'string' && /^#[0-9A-Fa-f]{6}$/.test(colorRaw.trim())) color = colorRaw.trim().toUpperCase()
        // sizeRaw like "12pt"
        let size: number | null = null
        if (typeof sizeRaw === 'string') {
          const m = sizeRaw.trim().match(/^([0-9]+(?:\.[0-9]+)?)pt$/i)
          if (m) { const n = Number(m[1]); if (Number.isFinite(n)) size = n }
        }
        let fontFamily: string | null = null
        if (typeof familyRaw === 'string' && familyRaw.trim()) {
          const q = familyRaw.match(/^\s*"((?:\\"|[^"])*)"/)
          if (q) fontFamily = q[1].replace(/\\"/g, '"').replace(/\\\\/g, '\\')
          else fontFamily = familyRaw.split(',')[0]?.trim().replace(/^"|"$/g, '') ?? null
        }
        setTb({ boldActive, italicActive, underlineActive, color, size, fontFamily, canApply, inTable, blockType })
      })
    })
  }, [editor])

  const dispatchFormat = useCallback((fmt: 'bold' | 'italic' | 'underline') => {
    editor.dispatchCommand(FORMAT_TEXT_COMMAND, fmt)
  }, [editor])

  const applyStyle = useCallback((prop: string, value: string | null) => {
    editor.update(() => {
      const sel = $getSelection()
      if (!$isRangeSelection(sel)) return
      $patchStyleText(sel, { [prop]: value })
    })
  }, [editor])

  const applyColor = useCallback((value: string | undefined) => {
    applyStyle('color', value ? value.toUpperCase() : null)
  }, [applyStyle])

  const applySize = useCallback((value: string | number | undefined) => {
    if (value == null || value === '') applyStyle('font-size', null)
    else applyStyle('font-size', `${Number(value)}pt`)
  }, [applyStyle])

  const applyFamily = useCallback((value: string | undefined) => {
    if (!value) applyStyle('font-family', null)
    else {
      // quote then let style pipeline append CJK fallback via docLexical buildStyle path is export-time; here set raw family and docLexical parseStyle will roundtrip it
      const quoted = '"' + value.replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"'
      applyStyle('font-family', quoted)
    }
  }, [applyStyle])

  // Table controls: @lexical/table@0.50.0 exposes row/column ops as $-functions taking no payload
  // (verified: dist/LexicalTableUtils.d.ts), so there is nothing to dispatchCommand — they must run
  // inside editor.update(). insertAfter=false → above/left, true → below/right.
  // Structural edits: a row/column insert or delete must undo as one step, not melt into the
  // surrounding typing burst. The flag is raised before editor.update() and consumed by the
  // resulting OnChangePlugin callback — there is no other channel from a toolbar click to it.
  const tableOp = useCallback((op: TableOp) => {
    nextStructuralRef.current = true
    editor.update(() => {
      // Aborted op (caret not in a table): drop the flag so it cannot leak onto the next keystroke.
      if (!$isCaretInTable()) { nextStructuralRef.current = false; return }
      switch (op) {
        case 'rowAbove':
          $insertTableRowAtSelection(false)
          break
        case 'rowBelow':
          $insertTableRowAtSelection(true)
          break
        case 'rowDelete':
          $deleteTableRowAtSelection()
          break
        case 'colLeft':
          $insertTableColumnAtSelection(false)
          break
        case 'colRight':
          $insertTableColumnAtSelection(true)
          break
        case 'colDelete':
          $deleteTableColumnAtSelection()
          break
      }
    })
  }, [editor])

  const applyBlockType = useCallback((value: string) => {
    if (value !== 'paragraph' && value !== 'h1' && value !== 'h2' && value !== 'h3' && value !== 'bullet' && value !== 'number') return
    // Same structural marking as the table ops: a block-type change is its own undo step.
    nextStructuralRef.current = true
    editor.update(() => {
      const sel = $getSelection()
      // Aborted op: drop the flag so it cannot leak onto the next keystroke.
      if (!$isRangeSelection(sel)) { nextStructuralRef.current = false; return }
      if (value === 'bullet' || value === 'number') {
        // $setBlocksType wraps each selected block in a ListNode, then appends it as a ListItemNode
        // child — the canonical Lexical pattern.
        const listType = value
        $setBlocksType(sel, () => $createListNode(listType), (prev, next) => {
          const item = $createListItemNode()
          item.setFormat(prev.getFormatType())
          item.setIndent(prev.getIndent())
          next.append(item)
        })
        return
      }
      $setBlocksType(sel, () => (value === 'paragraph' ? $createParagraphNode() : $createHeadingNode(value)))
    })
  }, [editor])

  const hasSel = tb.canApply

  return (
    <>
      <div className="bp-doc-toolbar" style={{ display: 'flex', gap: 6, padding: '6px 8px', borderBottom: '1px solid #e5e7eb', background: '#f9fafb', flexWrap: 'wrap', alignItems: 'center' }}>
        <button
          type="button"
          aria-label="Bold"
          aria-pressed={hasSel ? tb.boldActive : undefined}
          disabled={!hasSel}
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => dispatchFormat('bold')}
          style={{ fontWeight: 700, minWidth: 28, height: 28, border: '1px solid #d1d5db', borderRadius: 6, background: hasSel && tb.boldActive ? '#111827' : '#fff', color: hasSel && tb.boldActive ? '#fff' : '#111827', opacity: hasSel ? 1 : 0.5, cursor: hasSel ? 'pointer' : 'default' }}
        >
          B
        </button>
        <button
          type="button"
          aria-label="Italic"
          aria-pressed={hasSel ? tb.italicActive : undefined}
          disabled={!hasSel}
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => dispatchFormat('italic')}
          style={{ fontStyle: 'italic', minWidth: 28, height: 28, border: '1px solid #d1d5db', borderRadius: 6, background: hasSel && tb.italicActive ? '#111827' : '#fff', color: hasSel && tb.italicActive ? '#fff' : '#111827', opacity: hasSel ? 1 : 0.5, cursor: hasSel ? 'pointer' : 'default' }}
        >
          I
        </button>
        <button
          type="button"
          aria-label="Underline"
          aria-pressed={hasSel ? tb.underlineActive : undefined}
          disabled={!hasSel}
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => dispatchFormat('underline')}
          style={{ textDecoration: 'underline', minWidth: 28, height: 28, border: '1px solid #d1d5db', borderRadius: 6, background: hasSel && tb.underlineActive ? '#111827' : '#fff', color: hasSel && tb.underlineActive ? '#fff' : '#111827', opacity: hasSel ? 1 : 0.5, cursor: hasSel ? 'pointer' : 'default' }}
        >
          U
        </button>
        <span style={{ width: 1, height: 20, background: '#e5e7eb', margin: '0 2px' }} />
        {['#000000', '#FF0000', '#2563EB', '#16A34A', '#D97706', '#7C3AED', '#DB2777', '#6B7280'].map((c) => (
          <button
            key={c}
            type="button"
            aria-label={`Color ${c}`}
            aria-pressed={hasSel && tb.color === c ? true : undefined}
            disabled={!hasSel}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => applyColor(c)}
            style={{ width: 20, height: 20, borderRadius: 4, border: hasSel && tb.color === c ? '2px solid #111827' : '1px solid #d1d5db', background: c, opacity: hasSel ? 1 : 0.5, cursor: hasSel ? 'pointer' : 'default', padding: 0 }}
          />
        ))}
        <button
          type="button"
          aria-label="Clear colour"
          disabled={!hasSel}
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => applyColor(undefined)}
          style={{ minWidth: 28, height: 20, border: '1px solid #d1d5db', borderRadius: 4, background: hasSel && tb.color === null ? '#111827' : '#fff', color: hasSel && tb.color === null ? '#fff' : '#6b7280', opacity: hasSel ? 1 : 0.5, cursor: hasSel ? 'pointer' : 'default', fontSize: 10 }}
        >
          ✕
        </button>
        <span style={{ width: 1, height: 20, background: '#e5e7eb', margin: '0 2px' }} />
        <select
          aria-label="Font size"
          disabled={!hasSel}
          value={hasSel && tb.size != null ? String(tb.size) : ''}
          onChange={(e) => applySize(e.target.value ? Number(e.target.value) : undefined)}
          style={{ height: 28, border: '1px solid #d1d5db', borderRadius: 6, background: '#fff', color: '#1f2937', opacity: hasSel ? 1 : 0.5, cursor: hasSel ? 'pointer' : 'default', fontSize: 12 }}
        >
          <option value="">默认</option>
          {[9, 10, 11, 12, 14, 16, 18, 24, 32].map((n) => (<option key={n} value={String(n)}>{n} pt</option>))}
        </select>
        <span style={{ width: 1, height: 20, background: '#e5e7eb', margin: '0 2px' }} />
        <select
          aria-label="Block type"
          disabled={!hasSel}
          value={hasSel ? tb.blockType : 'paragraph'}
          onChange={(e) => applyBlockType(e.target.value)}
          style={{ height: 28, border: '1px solid #d1d5db', borderRadius: 6, background: '#fff', color: '#1f2937', opacity: hasSel ? 1 : 0.5, cursor: hasSel ? 'pointer' : 'default', fontSize: 12, maxWidth: 120 }}
        >
          {BLOCK_OPTIONS.map((o) => (<option key={o.value} value={o.value}>{o.label}</option>))}
        </select>
        <span style={{ width: 1, height: 20, background: '#e5e7eb', margin: '0 2px' }} />
        {TABLE_BUTTONS.map((b) => (
          <button
            key={b.op}
            type="button"
            aria-label={b.label}
            disabled={!hasSel || !tb.inTable}
            title={b.label}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => tableOp(b.op)}
            style={{ height: 28, minWidth: 28, border: '1px solid #d1d5db', borderRadius: 6, background: '#fff', color: '#111827', opacity: hasSel && tb.inTable ? 1 : 0.5, cursor: hasSel && tb.inTable ? 'pointer' : 'default', fontSize: 12 }}
          >
            {b.glyph}
          </button>
        ))}
        <select
          aria-label="Font family"
          disabled={!hasSel}
          value={hasSel && tb.fontFamily != null ? tb.fontFamily : ''}
          onChange={(e) => applyFamily(e.target.value || undefined)}
          style={{ height: 28, border: '1px solid #d1d5db', borderRadius: 6, background: '#fff', color: '#1f2937', opacity: hasSel ? 1 : 0.5, cursor: hasSel ? 'pointer' : 'default', fontSize: 12, maxWidth: 140 }}
        >
          <option value="">默认</option>
          <option value="SimSun">宋体</option>
          <option value="Microsoft YaHei">微软雅黑</option>
          <option value="Arial">Arial</option>
          <option value="Times New Roman">Times New Roman</option>
          <option value="Calibri">Calibri</option>
        </select>
      </div>
      <div style={{ flex: 1, overflow: 'auto', padding: 16, position: 'relative' }}>
        <ContentEditable
          className="bp-doc-contentEditable"
          aria-placeholder={locale === 'zh' ? '无文档内容' : 'No document content'}
          placeholder={<div className="bp-doc-placeholder" style={{ position: 'absolute', top: 16, left: 16, color: '#9ca3af', pointerEvents: 'none' }}>{locale === 'zh' ? '无文档内容' : 'No document content'}</div>}
          style={{ outline: 'none', minHeight: 'max(320px, 100%)', fontFamily: DOC_FONT_STACK }}
        />
      </div>
      <OnChangePlugin
        ignoreSelectionChange
        onChange={(editorState, ed) => {
          if (editorState.isEmpty()) return
          const model = lexicalStateToDocModel(editorState)
          const kind: DraftKind = nextStructuralRef.current ? 'structural' : 'text'
          nextStructuralRef.current = false
          commit(model, kind)
          void ed
        }}
      />
      <HistoryPlugin externalHistoryState={historyState} />
      <ListPlugin />
      <TablePlugin />
    </>
  )
}

export default function DocEditor({ draft, setDraft, locale, applyEpoch, onEngineHistory }: DocEditorProps): JSX.Element {
  const isDoc = isDocContent(draft)
  const doc = isDoc ? draft.doc : null

  const initialConfig = useMemo(() => ({
    namespace: 'DocEditor',
    nodes: DOC_LEXICAL_NODES,
    onError: (error: Error) => { console.error(error) },
    theme: {
      paragraph: 'bp-lex-para',
      heading: { h1: 'bp-lex-h1', h2: 'bp-lex-h2', h3: 'bp-lex-h3' },
      list: { ul: 'bp-lex-ul', ol: 'bp-lex-ol', listitem: 'bp-lex-li' },
      table: 'bp-lex-table',
      tableRow: 'bp-lex-tr',
      tableCell: 'bp-lex-td',
      text: { bold: 'bp-lex-bold', italic: 'bp-lex-italic', underline: 'bp-lex-underline' },
    },
  }), [])

  if (!isDoc || !doc) {
    return (
      <div className="ft-pres-empty">
        <span className="ft-pres-empty-text">{locale === 'zh' ? '无文档内容' : 'No document content'}</span>
      </div>
    )
  }

  return (
    <div className="bp-doc-editor" style={{ height: '100%', overflow: 'hidden', display: 'flex', flexDirection: 'column' }}>
      <LexicalComposer initialConfig={initialConfig}>
        <LexicalInner draft={draft} setDraft={setDraft} locale={locale} applyEpoch={applyEpoch} onEngineHistory={onEngineHistory} />
      </LexicalComposer>
    </div>
  )
}

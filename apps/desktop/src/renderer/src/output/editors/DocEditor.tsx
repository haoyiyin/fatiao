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
import { FORMAT_TEXT_COMMAND, $getSelection, $isRangeSelection } from 'lexical'
import { $getSelectionStyleValueForProperty, $patchStyleText } from '@lexical/selection'

type ArtifactContent = EditorContent

interface DocEditorProps {
  draft: ArtifactContent | null
  setDraft: (next: ArtifactContent) => void
  locale: string
  applyEpoch?: number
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
}

const EMPTY_TB: ToolbarState = { boldActive: false, italicActive: false, underlineActive: false, color: null, size: null, fontFamily: null, canApply: false }

// Undo routing: (a) Lexical HistoryPlugin owns Ctrl+Z inside the editor (fast, in-place, per-keystroke granularity); app-level undo/redo increments applyEpoch and re-seeds the editor. Both histories coexist without fighting.
const BURST_MS = 900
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
}: {
  draft: ArtifactContent | null
  setDraft: (next: ArtifactContent) => void
  locale: string
  applyEpoch?: number
}): JSX.Element {
  const [editor] = useLexicalComposerContext()
  const isDoc = isDocContent(draft)
  const doc = isDoc ? draft.doc : null

  // seed guard: JSON of last applied/exported
  const lastAppliedRef = useRef<string | null>(null)
  const lastExportedRef = useRef<string | null>(null)
  const flushTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const composeRetryRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const pendingSaveRef = useRef<DocModel | null>(null)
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

  const doFlush = useCallback(() => {
    if (flushTimerRef.current) { clearTimeout(flushTimerRef.current); flushTimerRef.current = null }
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
    setDraft({ type: 'doc', doc: pending })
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

  const scheduleSave = useCallback((model: DocModel) => {
    const json = JSON.stringify(model)
    if (json === lastExportedRef.current || json === lastAppliedRef.current) return
    pendingSaveRef.current = model
    if (flushTimerRef.current) clearTimeout(flushTimerRef.current)
    flushTimerRef.current = setTimeout(doFlush, BURST_MS)
  }, [doFlush])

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
      if (flushTimerRef.current) { clearTimeout(flushTimerRef.current); flushTimerRef.current = null }
      if (composeRetryRef.current) { clearTimeout(composeRetryRef.current); composeRetryRef.current = null }
      // Last-resort flush: unmount cannot defer, so persist even mid-composition — losing a
      // half-typed candidate entirely is worse than serializing it.
      const pending = pendingSaveRef.current
      if (pending) {
        const json = JSON.stringify(pending)
        if (json !== lastExportedRef.current && json !== lastAppliedRef.current) {
          lastExportedRef.current = json
          lastAppliedRef.current = json
          setDraft({ type: 'doc', doc: pending })
        }
        pendingSaveRef.current = null
      }
    }
  }, [setDraft])

  // toolbar active state from engine
  const [tb, setTb] = useState<ToolbarState>(EMPTY_TB)

  useEffect(() => {
    return editor.registerUpdateListener(({ editorState }) => {
      editorState.read(() => {
        const sel = $getSelection()
        if (!$isRangeSelection(sel)) { setTb(EMPTY_TB); return }
        // canApply when selection exists (collapsed caret inside doc counts)
        const canApply = true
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
        setTb({ boldActive, italicActive, underlineActive, color, size, fontFamily, canApply })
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
          style={{ height: 28, border: '1px solid #d1d5db', borderRadius: 6, background: '#fff', opacity: hasSel ? 1 : 0.5, cursor: hasSel ? 'pointer' : 'default', fontSize: 12 }}
        >
          <option value="">默认</option>
          {[9, 10, 11, 12, 14, 16, 18, 24, 32].map((n) => (<option key={n} value={String(n)}>{n} pt</option>))}
        </select>
        <select
          aria-label="Font family"
          disabled={!hasSel}
          value={hasSel && tb.fontFamily != null ? tb.fontFamily : ''}
          onChange={(e) => applyFamily(e.target.value || undefined)}
          style={{ height: 28, border: '1px solid #d1d5db', borderRadius: 6, background: '#fff', opacity: hasSel ? 1 : 0.5, cursor: hasSel ? 'pointer' : 'default', fontSize: 12, maxWidth: 140 }}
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
          scheduleSave(model)
          void ed
        }}
      />
      <HistoryPlugin externalHistoryState={historyState} />
      <ListPlugin />
      <TablePlugin />
    </>
  )
}

export default function DocEditor({ draft, setDraft, locale, applyEpoch }: DocEditorProps): JSX.Element {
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
        <LexicalInner draft={draft} setDraft={setDraft} locale={locale} applyEpoch={applyEpoch} />
      </LexicalComposer>
    </div>
  )
}

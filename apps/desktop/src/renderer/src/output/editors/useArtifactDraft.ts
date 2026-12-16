import { useCallback, useEffect, useRef, useState } from 'react'
import type { ArtifactFormat } from '../../types/session'
// #157: the ONE deleted-payload predicate — a delete must stop this hook from reloading a
// document main no longer has (the reload fetched nothing and left the stale draft alive).
import { isArtifactGone } from '../../state/SessionContext'
import { toEditorContent, toDiskContent, type EditorContent, type DocContent, type SheetContent, type AppContent } from '../artifactContent'
import { createDraftStore, type DraftKind, type DraftStore, type DraftStoreView } from './draftStore'
// #162: one per-window fan-out instead of a per-editor IPC listener.
import { subscribeArtifactChanged } from '../../state/artifactEvents'

// ── Renderer-local content type mirror (re-exported for editor compatibility) ──
export type { EditorContent as ArtifactContent, DocContent, WordContent, SheetContent, AppContent, ImageContent, HtmlContent, PdfContent } from '../artifactContent'
export type { DraftKind }

export interface ArtifactData {
  id: string
  title: string
  format: ArtifactFormat
  content?: EditorContent
  status?: 'draft' | 'final'
}

export interface DraftState {
  draft: EditorContent | null
  lastSaved: EditorContent | null
  title: string
  format: ArtifactFormat
  sourcePath?: string
  /** P1-D1: dataRoot-relative ref to the engine-rendered fidelity PREVIEW of the original, if any. */
  fidelityPdfRef?: string
  /** P1-D1②: dataRoot-relative ref to the PRESERVED ORIGINAL copy of an imported Office file. */
  originalRef?: string
  status: 'draft' | 'final' | undefined
  dirty: boolean
  saving: boolean
  saveError: string | null
  canUndo: boolean
  canRedo: boolean
  /** `kind` defaults to 'text'; pass 'structural' for one-undo-step-per-action edits. */
  setDraft: (next: EditorContent, kind?: DraftKind) => void
  /** Persist the pending debounced save now (export flush). */
  flush?: () => Promise<void>
  undo: () => void
  redo: () => void
  applyEpoch: number
}

type DraftContent = EditorContent | null
type View = DraftStoreView<DraftContent>

const EMPTY_VIEW: View = {
  content: null,
  lastSaved: null,
  dirty: false,
  canUndo: false,
  canRedo: false,
  saving: false,
  saveError: null,
}

export function useArtifactDraft(artifactId: string): DraftState {
  const [view, setView] = useState<View>(EMPTY_VIEW)
  const [title, setTitle] = useState('')
  const [format, setFormat] = useState<ArtifactFormat>('app')
  const [sourcePath, setSourcePath] = useState<string | undefined>(undefined)
  const [fidelityPdfRef, setFidelityPdfRef] = useState<string | undefined>(undefined)
  const [originalRef, setOriginalRef] = useState<string | undefined>(undefined)
  const [status, setStatus] = useState<'draft' | 'final' | undefined>(undefined)
  const [applyEpoch, setApplyEpoch] = useState(0)
  const mountedRef = useRef(true)
  const loadSeqRef = useRef(0)
  // Bumped whenever undo/redo actually moved the content, so controlled editors
  // (Lexical / iframe HTML) can re-sync their DOM from the new draft.
  const storeRef = useRef<DraftStore<DraftContent> | null>(null)
  const storeKeyRef = useRef<string | null>(null)

  // ── Create the store once per artifact (lazy, during render) ──
  if (storeRef.current === null || storeKeyRef.current !== artifactId) {
    storeRef.current?.dispose()
    storeKeyRef.current = artifactId
    storeRef.current = createDraftStore<DraftContent>({
      initial: null,
      // The pre-load `null` placeholder is never an undo target.
      shouldPush: (prev) => prev !== null,
      now: () => Date.now(),
      timers: { setTimer: (fn, ms) => setTimeout(fn, ms), clearTimer: (id) => clearTimeout(id as ReturnType<typeof setTimeout>) },
      persist: async (content) => {
        if (!content) return
        const res = (await window.api.artifactUpdate({
          id: artifactId,
          content: toDiskContent(content),
        })) as { ok?: boolean; error?: { message?: string } }
        if (!res?.ok) throw new Error(res?.error?.message ?? 'Save failed')
      },
      onState: (next) => {
        // Persist runs even after unmount (final autosave); only the setState is gated.
        if (mountedRef.current) setView(next)
      },
    })
  }
  const store = storeRef.current
  const draftRef = useRef<DraftContent>(view.content)
  draftRef.current = view.content

  // ── Load ──
  const load = useCallback(async () => {
    const seq = ++loadSeqRef.current
    try {
      const res = (await window.api.artifactGet({ id: artifactId })) as {
        ok?: boolean
        value?: {
          title?: string
          format?: ArtifactFormat
          sourcePath?: string
          fidelityPdfRef?: string
          originalRef?: string
          status?: 'draft' | 'final'
          content?: unknown
        }
      }
      // Stale/superseded response or unmounted hook: drop it before touching state/undo.
      if (!mountedRef.current || seq !== loadSeqRef.current || storeKeyRef.current !== artifactId) return
      if (res?.ok && res.value) {
        const v = res.value
        if (v.title != null) setTitle(String(v.title))
        if (v.format) setFormat(v.format)
        if (typeof v.sourcePath === 'string') setSourcePath(v.sourcePath)
        // P1-D1: the fidelity preview ref rides along with the doc (absent unless the bypass ran).
        setFidelityPdfRef(typeof v.fidelityPdfRef === 'string' && v.fidelityPdfRef ? v.fidelityPdfRef : undefined)
        // P1-D1②: the preserved-original ref rides along too (absent for non-Office / pre-existing cards).
        setOriginalRef(typeof v.originalRef === 'string' && v.originalRef ? v.originalRef : undefined)
        if (v.status) setStatus(v.status)
        if (v.content) {
          const c = toEditorContent(v.content) as DraftContent
          const state = storeRef.current?.getState()
          const current = state?.content ?? null
          // Own autosave echo: keep the undo stack + iframe, just re-mark as saved.
          // Otherwise it is a real load: replace content and drop history.
          if (JSON.stringify(c) === JSON.stringify(current)) {
            storeRef.current?.markSaved(c)
          } else {
            // Local edits ALWAYS win: an async artifactGet that resolves after the user
            // started typing must never wipe their input or undo history.
            if (state?.dirty) return
            storeRef.current?.reset(c)
          }
        }
      }
    } catch {
      // ignore
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [artifactId])

  const flush = useCallback(async () => { await storeRef.current?.flush() }, [])

  const setDraft = useCallback(
    (next: EditorContent, kind: DraftKind = 'text') => {
      storeRef.current?.setDraft(next, kind)
    },
    [],
  )

  const undo = useCallback(() => {
    // History is authoritative: only bump the epoch when the content moved, so
    // a Ctrl+Z with an empty stack does not re-sync (and re-select) the editor.
    if (storeRef.current?.undo()) setApplyEpoch((n) => n + 1)
  }, [])

  const redo = useCallback(() => {
    if (storeRef.current?.redo()) setApplyEpoch((n) => n + 1)
  }, [])

  // ── Mount: load + subscribe ──
  useEffect(() => {
    mountedRef.current = true
    void load()

    const unsub = subscribeArtifactChanged((payload) => {
      const p = payload as { artifactId?: string; id?: string; deleted?: boolean }
      if ((p.artifactId ?? p.id) !== artifactId) return
      // #157: the document is gone. Reloading here re-fetched nothing and kept the
      // stale draft alive; the store's `artifact/remove` closes the tab. Just stop.
      if (isArtifactGone(payload, artifactId)) return
      // If not dirty, reload from source; if dirty, local wins
      if (!storeRef.current?.getState().dirty) {
        void load()
      }
    })

    return () => {
      // flush() BEFORE unmounting so the final autosave still sends its IPC.
      storeRef.current?.flush()
      mountedRef.current = false
      unsub()
    }
    // Only re-subscribe when artifactId changes (deliberately ignore dirty staleness)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [artifactId])

  // ── D1: flush the debounced save when the window loses focus / is hidden ──
  useEffect(() => {
    const flushNow = () => storeRef.current?.flush()
    const onVisibility = () => {
      if (document.visibilityState === 'hidden') flushNow()
    }
    window.addEventListener('blur', flushNow)
    document.addEventListener('visibilitychange', onVisibility)
    return () => {
      window.removeEventListener('blur', flushNow)
      document.removeEventListener('visibilitychange', onVisibility)
    }
  }, [])

  return {
    draft: view.content,
    lastSaved: view.lastSaved,
    title,
    format,
    sourcePath,
    fidelityPdfRef,
    originalRef,
    status,
    dirty: view.dirty,
    saving: view.saving,
    saveError: view.saveError,
    canUndo: view.canUndo,
    canRedo: view.canRedo,
    setDraft,
    flush,
    undo,
    redo,
    applyEpoch,
  }
}

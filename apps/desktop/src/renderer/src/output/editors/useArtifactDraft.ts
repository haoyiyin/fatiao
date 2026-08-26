import { useCallback, useEffect, useRef, useState } from 'react'
import type { ArtifactFormat } from '../../types/session'
import { toEditorContent, toDiskContent, type EditorContent, type DocContent, type SheetContent, type AppContent } from '../artifactContent'

// ── Renderer-local content type mirror (re-exported for editor compatibility) ──
export type { EditorContent as ArtifactContent, DocContent, WordContent, SheetContent, AppContent, ImageContent, HtmlContent, PdfContent } from '../artifactContent'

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
  status: 'draft' | 'final' | undefined
  dirty: boolean
  saving: boolean
  saveError: string | null
  canUndo: boolean
  canRedo: boolean
  setDraft: (next: EditorContent) => void
  undo: () => void
  redo: () => void
  applyEpoch: number
}

function contentEqual(a: EditorContent | null, b: EditorContent | null): boolean {
  return JSON.stringify(a) === JSON.stringify(b)
}

export function useArtifactDraft(artifactId: string): DraftState {
  const [draft, setDraftState] = useState<EditorContent | null>(null)
  const [lastSaved, setLastSaved] = useState<EditorContent | null>(null)
  const [title, setTitle] = useState('')
  const [format, setFormat] = useState<ArtifactFormat>('app')
  const [sourcePath, setSourcePath] = useState<string | undefined>(undefined)
  const [status, setStatus] = useState<'draft' | 'final' | undefined>(undefined)
  const [saving, setSaving] = useState(false)
  const [saveError, setSaveError] = useState<string | null>(null)
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const mountedRef = useRef(true)
  const dirtyRef = useRef(false)
  // Mirror of `lastSaved` state so async flush/doSave read the freshest value
  // even after unmount (never the stale closure from the mount render).
  const lastSavedRef = useRef<EditorContent | null>(null)
  // ── Undo / redo stacks ──
  const historyRef = useRef<EditorContent[]>([]) // past
  const futureRef = useRef<EditorContent[]>([]) // redo
  const draftRef = useRef<EditorContent | null>(null)
  const lockRef = useRef(false) // suppress history push while undoing/redoing
  const [pastLen, setPastLen] = useState(0)
  const [futureLen, setFutureLen] = useState(0)
  const [applyEpoch, setApplyEpoch] = useState(0)

  const dirty = !contentEqual(draft, lastSaved)
  dirtyRef.current = dirty
  draftRef.current = draft

  // ── Load ──
  const load = useCallback(async () => {
    try {
      const res = (await window.api.artifactGet({ id: artifactId })) as {
        ok?: boolean
        value?: {
          title?: string
          format?: ArtifactFormat
          sourcePath?: string
          status?: 'draft' | 'final'
          content?: unknown
        }
      }
      if (!mountedRef.current) return
      if (res?.ok && res.value) {
        const v = res.value
        if (v.title != null) setTitle(String(v.title))
        if (v.format) setFormat(v.format)
        if (typeof v.sourcePath === 'string') setSourcePath(v.sourcePath)
        if (v.status) setStatus(v.status)
        if (v.content) {
          const c = toEditorContent(v.content)
          // Own autosave echo: skip setDraft so undo stack + iframe stay.
          if (contentEqual(c, draftRef.current)) {
            lastSavedRef.current = c
            setLastSaved(c)
          } else {
            historyRef.current = []
            futureRef.current = []
            setPastLen(0)
            setFutureLen(0)
            setDraftState(c)
            lastSavedRef.current = c
            setLastSaved(c)
          }
        }
      }
    } catch {
      // ignore
    }
  }, [artifactId])

  // ── Autosave ──
  const doSave = useCallback(
    async (content: EditorContent) => {
      // IPC send runs unconditionally so the final <500ms of edits survive
      // unmount. mountedRef gates ONLY the setState calls below.
      if (mountedRef.current) {
        setSaving(true)
        setSaveError(null)
      }
      try {
        const res = (await window.api.artifactUpdate({
          id: artifactId,
          content: toDiskContent(content),
        })) as { ok?: boolean; error?: { message?: string } }
        if (res?.ok) {
          lastSavedRef.current = content
          if (mountedRef.current) setLastSaved(content)
        } else {
          if (mountedRef.current) setSaveError(res?.error?.message ?? 'Save failed')
        }
      } catch (e) {
        if (mountedRef.current) setSaveError(String(e))
      } finally {
        if (mountedRef.current) setSaving(false)
      }
    },
    [artifactId],
  )

  const scheduleSave = useCallback(
    (content: EditorContent) => {
      if (timerRef.current) clearTimeout(timerRef.current)
      timerRef.current = setTimeout(() => {
        timerRef.current = null
        // No mountedRef gate: edits made in the final <500ms before unmount must
        // still be persisted. doSave skips setState when unmounted.
        void doSave(content)
      }, 500)
    },
    [doSave],
  )

  const flush = useCallback(() => {
    if (timerRef.current) {
      clearTimeout(timerRef.current)
      timerRef.current = null
      // Read the freshest values from refs (never the stale closure captured by
      // the mount render). Save regardless of mounted state.
      if (draftRef.current && !contentEqual(draftRef.current, lastSavedRef.current)) {
        void doSave(draftRef.current)
      }
    }
  }, [doSave])

  // ── Public setter ──
  const setDraft = useCallback(
    (next: EditorContent) => {
      if (!lockRef.current) {
        // Normal edit: snapshot current draft as undo point; new edit clears redo
        if (draftRef.current !== null) {
          historyRef.current.push(draftRef.current)
          if (historyRef.current.length > 50) historyRef.current.shift()
          setPastLen(historyRef.current.length)
        }
        futureRef.current = []
        setFutureLen(0)
      }
      setDraftState(next)
      draftRef.current = next
      scheduleSave(next)
    },
    [scheduleSave],
  )

  const undo = useCallback(() => {
    const past = historyRef.current
    if (past.length === 0) return
    const prev = past[past.length - 1]
    historyRef.current = past.slice(0, -1)
    if (draftRef.current !== null) futureRef.current.push(draftRef.current)
    setPastLen(historyRef.current.length)
    setFutureLen(futureRef.current.length)
    lockRef.current = true
    setDraftState(prev)
    draftRef.current = prev
    scheduleSave(prev)
    lockRef.current = false
    setApplyEpoch((n) => n + 1)
  }, [scheduleSave])

  const redo = useCallback(() => {
    const fut = futureRef.current
    if (fut.length === 0) return
    const next = fut[fut.length - 1]
    futureRef.current = fut.slice(0, -1)
    if (draftRef.current !== null) historyRef.current.push(draftRef.current)
    setFutureLen(futureRef.current.length)
    setPastLen(historyRef.current.length)
    lockRef.current = true
    setDraftState(next)
    draftRef.current = next
    scheduleSave(next)
    lockRef.current = false
    setApplyEpoch((n) => n + 1)
  }, [scheduleSave])

  // ── Mount: load + subscribe ──
  useEffect(() => {
    mountedRef.current = true
    void load()

    const unsub = window.api.onArtifactChanged((payload: unknown) => {
      const p = payload as { artifactId?: string }
      if (p.artifactId !== artifactId) return
      // If not dirty, reload from source; if dirty, local wins
      if (!dirtyRef.current) {
        void load()
      }
    })

    return () => {
      // flush() BEFORE unmounting so the final autosave reads live refs and
      // still sends its IPC (doSave gates only setState on unmount).
      flush()
      mountedRef.current = false
      unsub()
    }
    // Only re-subscribe when artifactId changes (deliberately ignore dirty staleness)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [artifactId])

  return {
    draft,
    lastSaved,
    title,
    format,
    sourcePath,
    status,
    dirty,
    saving,
    saveError,
    canUndo: pastLen > 0,
    canRedo: futureLen > 0,
    setDraft,
    undo,
    redo,
    applyEpoch,
  }
}
